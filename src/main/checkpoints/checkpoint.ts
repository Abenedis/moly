import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import type { FileChange, FileState } from '../../shared/checkpoint'
import { splitLines, withoutLineEnd } from '../../shared/lines'
import { t } from '../../renderer/src/strings/t'
import { renameHeld } from '../busy-file'
import { hasCode, NO_FOLDER, unlessCode } from '../errno'
import { git, gitBytes, gitToFile } from '../git'
import {
  listIgnored,
  listWorktreeFiles,
  readInWorktree,
  stateInWorktree,
  stageInWorktree,
  renameInWorktree,
  removeInWorktree,
  type WorktreeState
} from '../worktree-fs'

export const MAX_CHECKPOINT_UNTRACKED = 5_000
export interface Manifest {
  id: string
  entries: Record<string, FileState & { size?: number; mtimeMs?: number; ino?: number }>
  notCovered: string[]
  // Ignored paths that existed; one ending in "/" stands for everything in that folder.
  ignored: string[]
}
export interface CheckpointStore {
  dir: string
}
export interface RestoreFs {
  rename(from: string, to: string): Promise<void>
}

async function objectEnv(
  worktree: string,
  store: CheckpointStore,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal
): Promise<NodeJS.ProcessEnv> {
  const objects = resolve(
    worktree,
    withoutLineEnd(await git(worktree, ['rev-parse', '--git-path', 'objects'], env, signal))
  )
  return {
    ...env,
    GIT_OBJECT_DIRECTORY: resolve(store.dir, 'objects'),
    GIT_ALTERNATE_OBJECT_DIRECTORIES: quotePath(objects)
  }
}

// Git's stdin-paths and alternate directories accept C-quoted paths, including embedded newlines.
function quotePath(path: string): string {
  return (
    '"' +
    [...Buffer.from(path)]
      .map((byte) => {
        if (byte === 34 || byte === 92) return '\\' + String.fromCharCode(byte)
        return byte < 32 || byte >= 127
          ? '\\' + byte.toString(8).padStart(3, '0')
          : String.fromCharCode(byte)
      })
      .join('') +
    '"'
  )
}

function sameMetadata(
  a: WorktreeState,
  b: Manifest['entries'][string] | WorktreeState | undefined
): boolean {
  return (
    a.type === 'file' &&
    b?.type === 'file' &&
    a.mode === b.mode &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ino === b.ino
  )
}

export async function readManifest(store: CheckpointStore, id: string): Promise<Manifest | null> {
  try {
    const saved = JSON.parse(await readFile(join(store.dir, `${id}.json`), 'utf8')) as Omit<
      Manifest,
      'ignored'
    > &
      Partial<Pick<Manifest, 'ignored'>>
    // Manifests saved by versions up to 0.1.7 have no `ignored`.
    return { ...saved, ignored: saved.ignored ?? [] }
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return null
    throw error
  }
}

export async function snapshot(
  worktree: string,
  store: CheckpointStore,
  previous: Manifest | null,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal
): Promise<Manifest> {
  const tagged = (
    await git(worktree, ['ls-files', '-t', '-z', '-c', '-o', '--exclude-standard'], env, signal)
  ).split('\0')
  if (tagged.some((entry) => entry.startsWith('S '))) throw new Error(t('checkpoint.sparse'))
  if (tagged.some((entry) => entry.startsWith('M '))) throw new Error(t('checkpoint.unmerged'))
  const untracked = tagged.filter((entry) => entry.startsWith('? ')).length
  if (untracked > MAX_CHECKPOINT_UNTRACKED)
    throw new Error(t('checkpoint.untracked', { count: untracked }))
  const indexed = (await git(worktree, ['ls-files', '-s', '-z'], env, signal)).split('\0')
  const notCovered = indexed
    .filter((entry) => entry.startsWith('160000 '))
    .map((entry) => entry.slice(entry.indexOf('\t') + 1))
  const excluded = new Set(notCovered)
  const files = await listWorktreeFiles(worktree, env, signal)
  const ignored = await listIgnored(worktree, env, signal)
  await mkdir(join(store.dir, 'objects'), { recursive: true })
  const objectsEnv = await objectEnv(worktree, store, env, signal)
  const entries: Manifest['entries'] = Object.create(null)
  const staging = await mkdtemp(join(store.dir, '.hash-'))
  const pending: {
    path: string
    state: Extract<WorktreeState, { type: 'file' }>
    temporary: string
  }[] = []
  try {
    for (const path of files) {
      signal?.throwIfAborted()
      if (path.endsWith('/')) {
        notCovered.push(path.slice(0, -1))
        continue
      }
      if (excluded.has(path)) continue
      const state = await stateInWorktree(worktree, path)
      if (!state) continue
      if (state.type === 'symlink') {
        entries[path] = state
        continue
      }
      const old = previous?.entries[path]
      if (old?.type === 'file' && sameMetadata(state, old)) {
        entries[path] = old
        continue
      }
      const bytes = await readInWorktree(worktree, path, signal)
      const checked = await stateInWorktree(worktree, path)
      if (!bytes || !checked || !sameMetadata(state, checked))
        throw new Error(t('checkpoint.changed'))
      const temporary = join(staging, String(pending.length))
      await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600, signal })
      pending.push({ path, state, temporary })
    }
    if (pending.length) {
      const ids = splitLines(
        (
          await gitBytes(
            worktree,
            ['hash-object', '-w', '--no-filters', '--stdin-paths'],
            objectsEnv,
            pending.map((p) => `${quotePath(p.temporary)}\n`).join(''),
            signal
          )
        )
          .toString()
          .trim()
      )
      pending.forEach((p, i) => {
        entries[p.path] = { ...p.state, blob: ids[i] }
      })
    }
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
  signal?.throwIfAborted()
  return saveManifest(store, { entries, notCovered, ignored })
}

export async function saveManifest(
  store: CheckpointStore,
  contents: Omit<Manifest, 'id'>
): Promise<Manifest> {
  const manifest = { ...contents, id: randomUUID() }
  const temporary = join(store.dir, `.${manifest.id}.tmp`)
  try {
    await writeFile(temporary, JSON.stringify(manifest), { flag: 'wx', mode: 0o600 })
    await renameHeld(temporary, join(store.dir, `${manifest.id}.json`))
  } finally {
    await rm(temporary, { force: true })
  }
  return manifest
}

async function namesIn(dir: string): Promise<string[]> {
  return unlessCode('ENOENT', [], readdir(dir))
}

// Callers serialize this with snapshot and restore of the same store: a manifest being written is
// in no kept set yet, and its objects would look unreferenced.
export async function pruneCheckpoints(
  store: CheckpointStore,
  keep: ReadonlySet<string>
): Promise<void> {
  const blobs = new Set<string>()
  for (const id of keep) {
    const manifest = await readManifest(store, id)
    for (const entry of Object.values(manifest?.entries ?? {}))
      if (entry.type === 'file') blobs.add(entry.blob)
  }
  for (const name of await namesIn(store.dir))
    if (/^[^.].*\.json$/.test(name) && !keep.has(name.slice(0, -'.json'.length)))
      await rm(join(store.dir, name), { force: true })
  const objects = join(store.dir, 'objects')
  for (const fanout of await namesIn(objects)) {
    if (!/^[a-f0-9]{2}$/.test(fanout)) continue
    for (const rest of await namesIn(join(objects, fanout)))
      if (!blobs.has(fanout + rest)) await rm(join(objects, fanout, rest), { force: true })
  }
}

function sameState(a: FileState | null, b: FileState | null): boolean {
  if (a === null || b === null) return a === b
  if (a.type === 'symlink') return b.type === 'symlink' && a.target === b.target
  return b.type === 'file' && a.mode === b.mode && a.blob === b.blob
}

function ignoredIn(manifest: Manifest): (path: string) => boolean {
  const ignored = new Set(manifest.ignored)
  return (path) => {
    for (let slash = path.indexOf('/'); slash !== -1; slash = path.indexOf('/', slash + 1))
      if (ignored.has(path.slice(0, slash + 1))) return true
    return ignored.has(path)
  }
}

// A file that was ignored before was not created in between, even if it is only visible after.
export function diffManifests(before: Manifest, after: Manifest): FileChange[] {
  const wasIgnored = ignoredIn(before)
  const changes: FileChange[] = []
  for (const path of new Set([...Object.keys(before.entries), ...Object.keys(after.entries)])) {
    const old = Object.hasOwn(before.entries, path) ? before.entries[path] : null
    const next = Object.hasOwn(after.entries, path) ? after.entries[path] : null
    if (old === null && wasIgnored(path)) continue
    if (!sameState(old, next)) changes.push({ path, before: old, after: next })
  }
  return changes
}

// The changes from one point to a later one. A file missing from the later manifest because it became
// ignored is still on disk, so it was not deleted.
export async function changesBetween(
  worktree: string,
  before: Manifest,
  after: Manifest
): Promise<FileChange[]> {
  const nowIgnored = ignoredIn(after)
  const changes: FileChange[] = []
  for (const change of diffManifests(before, after)) {
    const stillThere =
      change.after === null &&
      nowIgnored(change.path) &&
      (await unlessCode(NO_FOLDER, null, lstat(join(worktree, change.path)))) !== null
    if (!stillThere) changes.push(change)
  }
  return changes
}

export function planRevert(
  changes: FileChange[],
  current: ReadonlyMap<string, FileState | null>
): { conflicts: string[] } | { steps: FileChange[] } {
  const conflicts = changes
    .filter((change) => !sameState(current.get(change.path) ?? null, change.after))
    .map((change) => change.path)
  return conflicts.length ? { conflicts } : { steps: changes }
}

// The entries of a manifest once the steps put each of their files back to its before state.
export function applySteps(entries: Manifest['entries'], steps: FileChange[]): Manifest['entries'] {
  const moved = new Set(steps.map(({ path }) => path))
  return Object.fromEntries([
    ...Object.entries(entries).filter(([path]) => !moved.has(path)),
    ...steps.flatMap(({ path, before }) => (before ? [[path, before] as const] : []))
  ])
}

export async function currentStates(
  worktree: string,
  steps: FileChange[]
): Promise<Map<string, FileState | null>> {
  const current = new Map<string, FileState | null>()
  for (const step of steps) {
    const state = await stateInWorktree(worktree, step.path)
    if (state?.type !== 'file') {
      current.set(step.path, state)
      continue
    }
    const bytes = await readInWorktree(worktree, step.path)
    if (!bytes) {
      current.set(step.path, null)
      continue
    }
    const algorithm =
      step.after?.type === 'file' && step.after.blob.length === 64 ? 'sha256' : 'sha1'
    const blob = createHash(algorithm).update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
    current.set(step.path, { type: 'file', mode: state.mode, blob })
  }
  return current
}

async function assertCurrent(worktree: string, steps: FileChange[]): Promise<void> {
  const plan = planRevert(steps, await currentStates(worktree, steps))
  if ('conflicts' in plan)
    throw new Error(t('checkpoint.conflict', { paths: plan.conflicts.join(', ') }))
}

export async function restore(
  worktree: string,
  store: CheckpointStore,
  steps: FileChange[],
  env: NodeJS.ProcessEnv,
  fs: RestoreFs = { rename }
): Promise<void> {
  const objectsEnv = await objectEnv(worktree, store, env)
  const blobs = new Set<string>()
  for (const step of steps) {
    if (step.before?.type !== 'file' || blobs.has(step.before.blob)) continue
    const blob = step.before.blob
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(blob)) throw new Error(t('checkpoint.missing'))
    try {
      await gitBytes(worktree, ['cat-file', '-e', `${blob}^{blob}`], objectsEnv)
      blobs.add(blob)
    } catch (error) {
      throw new Error(t('checkpoint.missing'), { cause: error })
    }
  }
  const paths = steps.map((step) => step.path)
  const duplicates = [...new Set(paths.filter((path, i) => paths.indexOf(path) !== i))]
  if (duplicates.length) throw new Error(t('checkpoint.conflict', { paths: duplicates.join(', ') }))
  await assertCurrent(worktree, steps)
  const staged: { step: FileChange; temporary?: string; backup?: string; installed: boolean }[] = []
  try {
    for (const step of steps) {
      const entry: (typeof staged)[number] = { step, installed: false }
      staged.push(entry)
      if (step.before?.type === 'symlink')
        entry.temporary = await stageInWorktree(worktree, step.path, { target: step.before.target })
      else if (step.before?.type === 'file') {
        const before = step.before
        entry.temporary = await stageInWorktree(worktree, step.path, {
          write: (file) => gitToFile(worktree, ['cat-file', 'blob', before.blob], objectsEnv, file),
          mode: before.mode
        })
      }
    }
    await assertCurrent(worktree, steps)
    for (const entry of staged) {
      if (entry.step.after) {
        const backup = join(dirname(entry.step.path), `.moly-${randomUUID()}`)
        await renameInWorktree(worktree, entry.step.path, backup, fs.rename)
        entry.backup = backup
      }
      if (entry.temporary) {
        await renameInWorktree(worktree, entry.temporary, entry.step.path, fs.rename)
        entry.installed = true
        entry.temporary = undefined
      }
    }
  } catch (error) {
    const failures: unknown[] = []
    for (const entry of staged.reverse()) {
      try {
        if (entry.installed) await removeInWorktree(worktree, entry.step.path)
        if (entry.backup) await renameInWorktree(worktree, entry.backup, entry.step.path, fs.rename)
        if (entry.temporary) await removeInWorktree(worktree, entry.temporary)
      } catch (failure) {
        failures.push(failure)
      }
    }
    if (failures.length)
      throw new AggregateError(failures, t('checkpoint.rollback'), { cause: error })
    throw error
  }
  for (const entry of staged) {
    if (entry.backup) await removeInWorktree(worktree, entry.backup)
  }
}
