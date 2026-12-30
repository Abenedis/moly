import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile,
  chmod,
  symlink,
  rename
} from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { crlfGitEnv, fixtureGitEnv, runGit } from '../fixtures/git'
import * as runner from '../../src/main/git'
import {
  snapshot,
  diffManifests,
  planRevert,
  pruneCheckpoints,
  readManifest,
  restore,
  type Manifest
} from '../../src/main/checkpoints/checkpoint'
import { stateInWorktree } from '../../src/main/worktree-fs'
import type { FileState } from '../../src/shared/checkpoint'
import { onMac } from '../fixtures/platform'

describe('checkpoint', () => {
  let root: string, tree: string, env: NodeJS.ProcessEnv, store: { dir: string }
  const git = (...args: string[]): Promise<string> => runGit(env, tree, ...args)
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'checkpoint-'))
    tree = join(root, 'tree')
    store = { dir: join(root, 'store') }
    env = fixtureGitEnv(root)
    await mkdir(tree)
    await git('init', '-q')
    await git('commit', '--allow-empty', '-qm', 'initial')
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    await rm(root, { recursive: true, force: true })
  })
  const put = (name: string, value: string | Buffer): Promise<void> =>
    writeFile(join(tree, name), value)
  const metadata = async (): Promise<unknown[]> => [
    await readFile(join(tree, '.git/index')),
    await git('rev-parse', 'HEAD'),
    await git('for-each-ref'),
    await git('stash', 'list')
  ]
  it('captures staged, unstaged and untracked raw bytes without changing Git metadata; reuses unchanged blobs', async () => {
    await put('staged', 'base')
    await put('unstaged', 'base')
    await git('add', '.')
    await git('commit', '-qm', 'files')
    await put('staged', 'stash content')
    await git('stash', 'push', '-m', 'existing stash')
    await put('staged', 'staged')
    await git('add', 'staged')
    await put('unstaged', Buffer.from([0, 255, 13, 10]))
    await put('untracked', 'new')
    const original = await metadata()
    const first = await snapshot(tree, store, null, env)
    expect(Object.keys(first.entries).sort()).toEqual(['staged', 'unstaged', 'untracked'])
    expect(await metadata()).toEqual(original)
    const spy = vi.spyOn(runner, 'gitBytes')
    await put('untracked', 'changed length')
    const second = await snapshot(tree, store, first, env)
    expect(spy.mock.calls.filter(([, args]) => args.includes('hash-object'))).toHaveLength(1)
    expect(second.entries.staged).toEqual(first.entries.staged)
    expect(await metadata()).toEqual(original)
    expect(JSON.parse(await readFile(join(store.dir, `${second.id}.json`), 'utf8'))).toEqual(second)
  })
  it('a capture stopped while hashing leaves no staging folder, temporary manifest or manifest', async () => {
    await put('one', 'one')
    const controller = new AbortController()
    vi.spyOn(runner, 'gitBytes').mockImplementation(async (_cwd, args, _env, _input, signal) => {
      if (!args.includes('hash-object')) return Buffer.from('')
      controller.abort()
      signal?.throwIfAborted()
      return Buffer.from('')
    })
    await expect(snapshot(tree, store, null, env, controller.signal)).rejects.toThrow()
    expect(await readdir(store.dir)).toEqual(['objects'])
  })
  it('maps each file to its blob id when git answers in CRLF', async () => {
    await put('one', 'one')
    await put('two', 'two')
    const lf = await snapshot(tree, store, null, env)
    const crlf = await snapshot(tree, store, null, await crlfGitEnv(env, root))
    expect(crlf.entries).toEqual(lf.entries)
  })
  it.runIf(onMac)(
    'diffs and restores raw CRLF, binary bytes, mode, both symlink transitions, unusual names, deletion and additions',
    async () => {
      await put('.gitattributes', '* text eol=crlf\n')
      await put('.gitignore', 'ignored\n')
      await put('ignored', 'ignore')
      const names = ['crlf', 'a\nb', 'a b', 'ünï', '-x', 'deleted', '__proto__']
      for (const name of names) await put(name, Buffer.from('original\r\n'))
      await put('binary', Buffer.from([0, 255, 13, 10]))
      await put('mode', 'same')
      await chmod(join(tree, 'mode'), 0o755)
      await put('to-link', 'file')
      await symlink('old-target', join(tree, 'to-file'))
      await git('add', '.')
      await git('commit', '-qm', 'files')
      const before = await snapshot(tree, store, null, env)
      for (const name of names) await put(name, 'changed\n')
      await put('binary', 'changed')
      await chmod(join(tree, 'mode'), 0o644)
      await rm(join(tree, 'deleted'))
      await rm(join(tree, 'to-link'))
      await symlink('new-target', join(tree, 'to-link'))
      await rm(join(tree, 'to-file'))
      await put('to-file', 'new file')
      await put('added', 'added')
      const after = await snapshot(tree, store, before, env)
      const changes = diffManifests(before, after)
      expect(changes.map((c) => c.path).sort()).toEqual(
        [...names, 'binary', 'mode', 'to-link', 'to-file', 'added'].sort()
      )
      expect(planRevert(changes, new Map(Object.entries(after.entries)))).toEqual({
        steps: changes
      })
      const original = await metadata()
      await restore(tree, store, changes, env)
      const restored = await snapshot(tree, store, null, env)
      expect(diffManifests(before, restored)).toEqual([])
      for (const name of names)
        expect(await readFile(join(tree, name))).toEqual(Buffer.from('original\r\n'))
      expect(await metadata()).toEqual(original)
      expect(await stateInWorktree(tree, 'added')).toBeNull()
    }
  )
  it('reports conflicts including type and mode differences', async () => {
    await put('a', 'before')
    const before = await snapshot(tree, store, null, env)
    await put('a', 'after')
    const after = await snapshot(tree, store, null, env)
    const changes = diffManifests(before, after)
    expect(planRevert(changes, new Map(Object.entries(before.entries)))).toEqual({
      conflicts: ['a']
    })
    const state = after.entries.a
    if (state.type !== 'file') throw new Error('Expected file')
    expect(planRevert(changes, new Map([['a', { ...state, mode: 0o755 }]]))).toEqual({
      conflicts: ['a']
    })
    expect(planRevert(changes, new Map([['a', { type: 'symlink', target: 'elsewhere' }]]))).toEqual(
      { conflicts: ['a'] }
    )
    await put('a', 'later')
    await expect(restore(tree, store, changes, env)).rejects.toThrow(
      'Files changed after this checkpoint: a. Resolve the conflicts before reverting'
    )
    expect(await readFile(join(tree, 'a'), 'utf8')).toBe('later')
  })
  it('a plan back to before reply 2 of 4 undoes the edits, creations and deletions of replies 2 to 4', () => {
    const file = (blob: string): FileState => ({ type: 'file', mode: 0o644, blob })
    const point = (entries: Manifest['entries']): Manifest => ({
      id: Object.keys(entries).join(),
      entries,
      notCovered: [],
      ignored: []
    })
    const beforeReply2 = point({ kept: file('k'), edited: file('e1'), removed: file('r') })
    const afterReply4 = point({ kept: file('k'), edited: file('e3'), created: file('c') })
    const current = new Map(Object.entries(afterReply4.entries))
    expect(planRevert(diffManifests(beforeReply2, afterReply4), current)).toEqual({
      steps: [
        { path: 'edited', before: file('e1'), after: file('e3') },
        { path: 'removed', before: file('r'), after: null },
        { path: 'created', before: null, after: file('c') }
      ]
    })
    current.set('created', file('user'))
    current.set('kept', file('user'))
    expect(planRevert(diffManifests(beforeReply2, afterReply4), current)).toEqual({
      conflicts: ['created']
    })
  })
  it('a missing object leaves every file unchanged', async () => {
    await put('a', 'before')
    const before = await snapshot(tree, store, null, env)
    await put('a', 'after')
    const after = await snapshot(tree, store, null, env)
    await rm(join(store.dir, 'objects'), { recursive: true })
    await expect(restore(tree, store, diffManifests(before, after), env)).rejects.toThrow(
      "This checkpoint's data is gone"
    )
    expect(await readFile(join(tree, 'a'), 'utf8')).toBe('after')
    expect((await readdir(tree)).sort()).toEqual(['.git', 'a'])
  })
  it('rolls back two installed files and removes all temporary files when a later rename fails', async () => {
    for (const name of ['a', 'b', 'c']) await put(name, 'before')
    const before = await snapshot(tree, store, null, env)
    for (const name of ['a', 'b', 'c']) await put(name, 'after')
    const after = await snapshot(tree, store, null, env)
    let calls = 0
    await expect(
      restore(tree, store, diffManifests(before, after), env, {
        rename: async (from, to) => {
          if (++calls === 5) throw new Error('rename failed')
          await rename(from, to)
        }
      })
    ).rejects.toThrow('rename failed')
    for (const name of ['a', 'b', 'c'])
      expect(await readFile(join(tree, name), 'utf8')).toBe('after')
    expect((await readdir(tree)).sort()).toEqual(['.git', 'a', 'b', 'c'])
  })
  it('reads fallback objects from the repository and its alternates in a linked worktree', async () => {
    await put('a', 'before')
    await git('add', 'a')
    await git('commit', '-qm', 'file')
    const repository = tree
    const alternate = join(root, 'alternate objects')
    await rename(join(repository, '.git/objects'), alternate)
    await mkdir(join(repository, '.git/objects/info'), { recursive: true })
    await writeFile(join(repository, '.git/objects/info/alternates'), `${alternate}\n`)
    const linked = join(root, 'linked')
    await git('worktree', 'add', '-b', 'linked', linked)
    tree = linked
    const before = await snapshot(tree, store, null, env)
    await put('a', 'after')
    const after = await snapshot(tree, store, null, env)
    const entry = before.entries.a
    if (entry.type !== 'file') throw new Error('Expected file')
    await rm(join(store.dir, 'objects', entry.blob.slice(0, 2), entry.blob.slice(2)), {
      force: true
    })
    await restore(tree, store, diffManifests(before, after), env)
    expect(await readFile(join(tree, 'a'), 'utf8')).toBe('before')
  })
  it('prune removes manifests outside the kept set and the private objects only they reference', async () => {
    await put('shared', 'in both')
    await put('gone', 'only in the first')
    const first = await snapshot(tree, store, null, env)
    await rm(join(tree, 'gone'))
    await put('kept', 'only in the second')
    const second = await snapshot(tree, store, first, env)
    const blobOf = (manifest: typeof first, path: string): string => {
      const entry = manifest.entries[path]
      if (entry.type !== 'file') throw new Error('Expected file')
      return entry.blob
    }
    await pruneCheckpoints(store, new Set([second.id]))
    expect((await readdir(store.dir)).filter((name) => name.endsWith('.json'))).toEqual([
      `${second.id}.json`
    ])
    const objects = join(store.dir, 'objects')
    const loose: string[] = []
    for (const fanout of await readdir(objects))
      for (const rest of await readdir(join(objects, fanout))) loose.push(fanout + rest)
    expect(loose.sort()).toEqual([blobOf(second, 'shared'), blobOf(second, 'kept')].sort())
    expect(blobOf(first, 'shared')).toBe(blobOf(second, 'shared'))
  })
  it('records ignored files, and an ignored folder only when the folder itself is ignored', async () => {
    await put('.gitignore', 'packages/\n*.o\n')
    for (const dir of ['packages', 'objects']) await mkdir(join(tree, dir))
    await put('packages/a', 'a')
    await put('objects/ü b.o', 'b')
    const original = await metadata()
    const before = await snapshot(tree, store, null, env)
    expect(before.ignored.sort()).toEqual(['objects/ü b.o', 'packages/'])
    expect(await metadata()).toEqual(original)
    await put('.gitignore', '')
    await put('objects/created.c', 'created')
    const after = await snapshot(tree, store, before, env)
    expect(
      diffManifests(before, after)
        .map(({ path }) => path)
        .sort()
    ).toEqual(['.gitignore', 'objects/created.c'])
  })
  it('reads a manifest saved without ignored files', async () => {
    await put('a', 'a')
    const { id, entries, notCovered } = await snapshot(tree, store, null, env)
    const saved = { id, entries, notCovered }
    await writeFile(join(store.dir, `${id}.json`), JSON.stringify(saved))
    expect(await readManifest(store, id)).toEqual({ ...saved, ignored: [] })
  })
  it('refuses 5001 untracked files before writing objects', async () => {
    for (let i = 0; i < 5001; i++) await put(`file-${i}`, '')
    await expect(snapshot(tree, store, null, env)).rejects.toThrow(
      'Too many untracked files to checkpoint (5001); add them to .gitignore'
    )
    await expect(readdir(store.dir)).rejects.toMatchObject({ code: 'ENOENT' })
  })
  it('refuses sparse and unmerged paths, and lists gitlinks as not covered', async () => {
    await put('a', 'base')
    await git('add', 'a')
    await git('commit', '-qm', 'file')
    await git('update-index', '--skip-worktree', 'a')
    await expect(snapshot(tree, store, null, env)).rejects.toThrow(
      'Checkpoints do not support sparse checkouts'
    )
    await git('update-index', '--no-skip-worktree', 'a')
    await git('checkout', '-qb', 'side')
    await put('a', 'side')
    await git('commit', '-am', 'side')
    await git('checkout', '-')
    await put('a', 'main')
    await git('commit', '-am', 'main')
    await expect(git('merge', 'side')).rejects.toThrow()
    await expect(snapshot(tree, store, null, env)).rejects.toThrow(
      'Resolve the merge before sending a batch'
    )
    await git('merge', '--abort')
    await git(
      'update-index',
      '--add',
      '--cacheinfo',
      `160000,${await git('rev-parse', 'HEAD')},sub`
    )
    const nested = join(tree, 'nested')
    await mkdir(nested)
    await runGit(env, nested, 'init', '-q')
    await writeFile(join(nested, 'file'), 'nested')
    await runGit(env, nested, 'add', 'file')
    await runGit(env, nested, 'commit', '-qm', 'file')
    expect((await snapshot(tree, store, null, env)).notCovered.sort()).toEqual(
      ['sub', 'nested'].sort()
    )
  })
})
