import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as checkpoint from '../../src/main/checkpoints/checkpoint'
import { AgentTurns } from '../../src/main/checkpoints/agent-turns'
import { hasFrontendWork } from '../../src/shared/frontend-mode'
import { byId } from '../../src/shared/by-id'
import { StateStore } from '../../src/main/store'
import {
  MAX_RECORDS_PER_SESSION,
  MAX_TURN_FILES,
  type AgentTurn
} from '../../src/shared/checkpoint'
import { CAPTURE_TIMEOUT_MS, PAUSE_MS } from '../../src/main/checkpoints/capture-budget'
import type {
  BeforeDispatchHandler,
  BeforeTurnHandler,
  TurnEnd,
  WriteOverlap
} from '../../src/shared/types'
import { t, tEnglish } from '../../src/renderer/src/strings/t'
import { fixtureGitEnv, runGit } from '../fixtures/git'
import { sessionOf, taskOf } from '../fixtures/session'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

interface Setup {
  turns: AgentTurns
  store: StateStore
  tree: string
  checkpointsDir: string
  working: Set<string>
  busy: { label: string | null }
  startBatch(sessionId?: string, turnId?: string): Promise<void>
  endBatch(finalMessage?: string, sessionId?: string, error?: Error): Promise<void>
  overlap(overlap: WriteOverlap): void
  remove(...sessionIds: string[]): void
  put(path: string, text: string): Promise<void>
  read(path: string): Promise<string | null>
  git(...args: string[]): Promise<string>
  context(sessionId: string): Promise<string[]>
}

async function setup(): Promise<Setup> {
  const root = await mkdtemp(join(tmpdir(), 'moly-turns-'))
  const tree = join(root, 'tree')
  const env = fixtureGitEnv(root)
  await mkdir(tree)
  await runGit(env, tree, 'init', '-q')
  await writeFile(join(tree, 'README.md'), 'readme\n')
  await writeFile(join(tree, 'a.txt'), 'a\n')
  await runGit(env, tree, 'add', '.')
  await runGit(env, tree, 'commit', '-qm', 'initial')
  const store = new StateStore(join(root, 'state.json'))
  store.update((draft) => {
    draft.projects.push({
      id: 'project',
      spaceId: draft.spaces[0].id,
      name: 'repo',
      slug: 'repo',
      repoPath: tree,
      secrets: [],
      overrides: {}
    })
    draft.tasks.push(taskOf('task', { worktreePath: tree }))
    draft.sessions.push(
      sessionOf('front', { taskId: 'task', frontend: true }),
      sessionOf('main', { taskId: 'task' })
    )
  })
  cleanups.push(async () => {
    await store.flush()
    await rm(root, { recursive: true, force: true })
  })
  const handlers: {
    before: BeforeDispatchHandler[]
    end: ((event: TurnEnd) => void | Promise<void>)[]
    turn: BeforeTurnHandler[]
    overlap: ((overlap: WriteOverlap) => void)[]
    removed: ((ids: ReadonlySet<string>) => void)[]
  } = { before: [], end: [], turn: [], overlap: [], removed: [] }
  const working = new Set<string>()
  const busy: { label: string | null } = { label: null }
  const checkpointsDir = join(root, 'checkpoints')
  const turns = new AgentTurns({
    store,
    checkpointsDir,
    gitEnv: async () => env,
    sessions: {
      beforeTurn: (cb) => {
        handlers.turn.push(cb)
        return () => {}
      },
      beforeDispatch: (cb) => {
        handlers.before.push(cb)
        return () => {}
      },
      onTurnEnd: (cb) => {
        handlers.end.push(cb)
        return () => {}
      },
      onOverlap: (cb) => {
        handlers.overlap.push(cb)
        return () => {}
      },
      onRemoved: (cb) => {
        handlers.removed.push(cb)
        return () => {}
      },
      isWorking: (sessionId) => working.has(sessionId),
      withTaskWrite: async (_taskId, fn) => {
        if (busy.label) throw new Error(t('writes.busy', { label: busy.label }))
        return fn()
      }
    }
  })
  return {
    turns,
    store,
    tree,
    checkpointsDir,
    working,
    busy,
    startBatch: async (sessionId = 'front', turnId = randomUUID()) => {
      for (const handler of handlers.before) await handler(sessionId, [], turnId)
    },
    endBatch: async (finalMessage = 'Done.\nMore.', sessionId = 'front', error) => {
      for (const handler of handlers.end)
        await handler({
          started: true,
          sessionId,
          origins: ['user'],
          stopReason: 'end_turn',
          error: error ?? null,
          finalMessage
        })
    },
    overlap: (overlap) => handlers.overlap.forEach((handler) => handler(overlap)),
    remove: (...sessionIds) => handlers.removed.forEach((handler) => handler(new Set(sessionIds))),
    put: (path, text) => writeFile(join(tree, path), text),
    read: async (path) => readFile(join(tree, path), 'utf8').catch(() => null),
    git: (...args) => runGit(env, tree, ...args),
    context: async (sessionId) =>
      (
        await Promise.all(handlers.turn.map((handler) => handler(sessionId, ['user'], false)))
      ).flat()
  }
}

const turnsOf = (s: Setup): AgentTurn[] => s.store.get().agentTurns

const manifestsOf = async (s: Setup): Promise<string[]> =>
  (await readdir(join(s.checkpointsDir, 'task'))).filter((name) => name.endsWith('.json')).sort()

// Fills the task's history up to the cap with copies of its one sealed turn.
const fillHistory = (s: Setup): void => {
  const [first] = turnsOf(s)
  const { after } = first
  if (after === null) throw new Error('Expected a sealed turn')
  s.store.update((draft) => {
    for (let i = 1; i < MAX_RECORDS_PER_SESSION; i++)
      draft.agentTurns.push({ ...first, id: `copy-${i}`, before: after })
  })
}

describe('agent turns', () => {
  it('a frontend turn that writes a.txt, adds b.txt and removes README.md is recorded under its chat turn id', async () => {
    const s = await setup()
    await s.startBatch('front', 'chat-turn')
    await s.put('a.txt', 'changed\n')
    await s.put('b.txt', 'b\n')
    await rm(join(s.tree, 'README.md'))
    await s.endBatch('Moved the button.\nSecond line.')
    const [turn] = turnsOf(s)
    expect(turn).toMatchObject({
      id: 'chat-turn',
      taskId: 'task',
      sessionId: 'front',
      frontend: true,
      reply: 'Moved the button.',
      stopReason: 'end_turn',
      error: null,
      tooMany: null,
      revertedAt: null
    })
    expect(turn.endedAt).not.toBeNull()
    expect(turn.files.map((file) => file.path).sort()).toEqual(['README.md', 'a.txt', 'b.txt'])
  })

  it('a reply of a normal chat gets a restore point that does not count as frontend work', async () => {
    const s = await setup()
    await s.startBatch('main', 'main-turn')
    expect(hasFrontendWork(s.store.get(), 'main')).toBe(false)
    await s.put('a.txt', 'main\n')
    await s.endBatch('Edited a.', 'main')
    expect(turnsOf(s)).toEqual([
      expect.objectContaining({ id: 'main-turn', sessionId: 'main', frontend: false })
    ])
    expect(turnsOf(s)[0].files.map((file) => file.path)).toEqual(['a.txt'])
  })

  it("the orchestrator's home task and planner chats get no restore points", async () => {
    const s = await setup()
    s.store.update((draft) => {
      draft.tasks.push(taskOf('home', { worktreePath: s.tree, orchestratorHome: true }))
      draft.sessions.push(
        sessionOf('orchestrator', { taskId: 'home' }),
        sessionOf('planner', { taskId: 'task', planner: true })
      )
    })
    await s.startBatch('orchestrator')
    await s.startBatch('planner')
    expect(turnsOf(s)).toEqual([])
  })

  it('a frontend batch sent while an ordinary record is open closes it and gets a record of its own', async () => {
    const s = await setup()
    await s.startBatch('main', 'ordinary')
    await s.put('a.txt', 'ordinary\n')
    s.store.update((draft) => {
      byId(draft.sessions, 'main', 'session').frontend = true
    })
    await s.startBatch('main', 'batch')
    await s.put('b.txt', 'batch\n')
    await s.endBatch('Batch done.', 'main')
    const [ordinary, batch] = turnsOf(s)
    expect(ordinary).toMatchObject({ id: 'ordinary', frontend: false, error: null })
    expect(ordinary.endedAt).not.toBeNull()
    expect(ordinary.files.map(({ path }) => path)).toEqual(['a.txt'])
    expect(batch).toMatchObject({ id: 'batch', frontend: true, reply: 'Batch done.' })
    expect(batch.files.map(({ path }) => path)).toEqual(['b.txt'])
  })

  it.each([
    ['the turn end runs first', 'Real reply.'],
    ['the batch runs first', '']
  ])(
    'a turn end and a frontend batch racing for an open ordinary record seal it once (%s)',
    async (_order, reply) => {
      const s = await setup()
      await s.startBatch('main', 'ordinary')
      await s.put('a.txt', 'ordinary\n')
      s.store.update((draft) => {
        byId(draft.sessions, 'main', 'session').frontend = true
      })
      const end = (): Promise<void> => s.endBatch('Real reply.', 'main')
      const batch = (): Promise<void> => s.startBatch('main', 'batch')
      await Promise.all(reply ? [end(), batch()] : [batch(), end()])
      await s.put('b.txt', 'batch\n')
      await s.endBatch('Batch done.', 'main')
      const [ordinary, frontend] = turnsOf(s)
      expect(ordinary).toMatchObject({ id: 'ordinary', reply })
      expect(ordinary.files.map(({ path }) => path)).toEqual(['a.txt'])
      expect(frontend.files.map(({ path }) => path)).toEqual(['b.txt'])
      expect(await manifestsOf(s)).toHaveLength(4)
    }
  )

  it('ordinary replies past the cap leave the frontend records of the chat in place', async () => {
    const s = await setup()
    await s.startBatch('front', 'batch')
    await s.endBatch()
    const [batch] = turnsOf(s)
    s.store.update((draft) => {
      for (let i = 0; i < MAX_RECORDS_PER_SESSION; i++)
        draft.agentTurns.push({ ...batch, id: `ordinary-${i}`, frontend: false })
      byId(draft.sessions, 'front', 'session').frontend = false
    })
    await s.startBatch('front', 'one-more')
    const kept = turnsOf(s)
    expect(kept.map(({ id }) => id)).toContain('batch')
    expect(kept.filter((turn) => !turn.frontend)).toHaveLength(MAX_RECORDS_PER_SESSION)
    expect(kept.map(({ id }) => id)).not.toContain('ordinary-0')
  })

  it("a removed chat's records and their checkpoints go; other chats keep theirs", async () => {
    const s = await setup()
    await s.startBatch('main', 'main-turn')
    await s.put('a.txt', 'main\n')
    await s.endBatch('Done.', 'main')
    await s.startBatch('front', 'front-turn')
    await s.endBatch()
    const front = turnsOf(s)[1]
    s.store.update((draft) => {
      draft.sessions = draft.sessions.filter(({ id }) => id !== 'main')
    })
    s.remove('main')
    expect(turnsOf(s).map(({ id }) => id)).toEqual(['front-turn'])
    await vi.waitFor(async () =>
      expect(await manifestsOf(s)).toEqual([`${front.before}.json`, `${front.after}.json`].sort())
    )
  })

  it('chats of the task working at the same time label each other', async () => {
    const s = await setup()
    s.store.update((draft) => {
      byId(draft.sessions, 'front', 'session').name = 'Front'
      byId(draft.sessions, 'main', 'session').name = 'Main'
    })
    s.working.add('front')
    await s.startBatch('front')
    s.working.add('main')
    await s.startBatch('main')
    const [front, main] = turnsOf(s)
    expect(front).toMatchObject({ alongside: ['Main'], overlap: [] })
    expect(main).toMatchObject({ alongside: ['Front'], overlap: [] })
  })

  it('a session still working after the turn ends keeps the record open; the next turn end closes it with the tail writes', async () => {
    const s = await setup()
    await s.startBatch()
    await s.put('a.txt', 'first\n')
    s.working.add('front')
    await s.endBatch()
    expect(turnsOf(s)[0]).toMatchObject({ after: null, endedAt: null })
    await s.put('b.txt', 'tail\n')
    s.working.delete('front')
    await s.endBatch('Tail done.')
    const [turn] = turnsOf(s)
    expect(turnsOf(s)).toHaveLength(1)
    expect(turn.after).not.toBeNull()
    expect(turn.files.map((file) => file.path).sort()).toEqual(['a.txt', 'b.txt'])
  })

  it('a second batch sent during the autonomous tail joins the open record', async () => {
    const s = await setup()
    await s.startBatch()
    s.working.add('front')
    await s.endBatch()
    await s.startBatch()
    expect(turnsOf(s)).toHaveLength(1)
  })

  it('a batch cancelled while its checkpoint is being saved leaves no open record', async () => {
    const s = await setup()
    const real = checkpoint.snapshot
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    vi.spyOn(checkpoint, 'snapshot').mockImplementationOnce(async (...args) => {
      await gate
      return real(...args)
    })
    const starting = s.startBatch()
    await s.endBatch('Cancelled.')
    release()
    await starting
    expect(turnsOf(s)).toEqual([])
    await s.startBatch()
    expect(turnsOf(s)).toHaveLength(1)
    expect(await manifestsOf(s)).toEqual([`${turnsOf(s)[0].before}.json`])
  })

  it('a failing snapshot keeps the batch going; the record names the reason and cannot be reverted', async () => {
    const s = await setup()
    vi.spyOn(checkpoint, 'snapshot').mockRejectedValueOnce(new Error('disk full'))
    await s.startBatch()
    const reason = 'Could not save a checkpoint before the batch: disk full'
    expect(turnsOf(s)).toMatchObject([{ before: null, endedAt: null, error: reason }])
    await s.put('a.txt', 'edited\n')
    await s.endBatch('Edited.')
    expect(turnsOf(s)).toMatchObject([
      { before: null, after: null, files: [], error: reason, reply: 'Edited.' }
    ])
    await expect(s.turns.revert('task', turnsOf(s)[0].id)).rejects.toThrow(
      t('frontend.turnNotRevertable')
    )
    await s.startBatch()
    expect(turnsOf(s)[1]).toMatchObject({ error: null })
    expect(turnsOf(s)[1].before).not.toBeNull()
  })

  it('a turn that fails too keeps the reason the checkpoint was not saved', async () => {
    const s = await setup()
    vi.spyOn(checkpoint, 'snapshot').mockRejectedValueOnce(new Error('disk full'))
    await s.startBatch()
    await s.endBatch('Broke.', 'front', new Error('agent crashed'))
    expect(turnsOf(s)[0].error).toBe('Could not save a checkpoint before the batch: disk full')
  })

  it('a stopped snapshot has its leftover objects pruned', async () => {
    const s = await setup()
    vi.spyOn(checkpoint, 'snapshot').mockRejectedValueOnce(new Error('stopped'))
    const prune = vi.spyOn(checkpoint, 'pruneCheckpoints')
    await s.startBatch()
    await vi.waitFor(() => expect(prune).toHaveBeenCalled())
  })

  it('records of one session past 30 are dropped without touching another session', async () => {
    const s = await setup()
    await s.startBatch()
    await s.endBatch('first')
    const [first] = turnsOf(s)
    s.store.update((draft) => {
      for (let i = 1; i < MAX_RECORDS_PER_SESSION; i++)
        draft.agentTurns.push({ ...first, id: `front-${i}` })
      for (let i = 0; i < 5; i++)
        draft.agentTurns.push({ ...first, id: `main-${i}`, sessionId: 'main' })
    })
    await s.startBatch()
    const kept = turnsOf(s)
    expect(kept.filter((turn) => turn.sessionId === 'front')).toHaveLength(MAX_RECORDS_PER_SESSION)
    expect(kept.filter((turn) => turn.sessionId === 'main')).toHaveLength(5)
    expect(kept.map(({ id }) => id)).not.toContain(first.id)
  })

  describe('with a stalled snapshot', () => {
    const stall = (): void => {
      vi.spyOn(checkpoint, 'snapshot').mockImplementation(
        (_worktree, _store, _previous, _env, signal) =>
          new Promise((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(signal.reason as Error))
          })
      )
    }

    afterEach(() => {
      vi.useRealTimers()
    })

    it('a snapshot stopped after 5 s becomes the record error and the batch goes ahead', async () => {
      const s = await setup()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      stall()
      const starting = s.startBatch()
      await vi.advanceTimersByTimeAsync(CAPTURE_TIMEOUT_MS)
      await starting
      expect(turnsOf(s)).toMatchObject([
        {
          before: null,
          endedAt: null,
          error: t('frontend.checkpointFailed', {
            message: t('checkpoint.timedOut', { seconds: 5 })
          })
        }
      ])
    })

    it('an after-snapshot stopped after 5 s closes the record with the reason; nothing can be reverted', async () => {
      const s = await setup()
      await s.startBatch()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      stall()
      const ending = s.endBatch()
      while (vi.mocked(checkpoint.snapshot).mock.calls.length === 0)
        await new Promise<void>((resolve) => setImmediate(resolve))
      await vi.advanceTimersByTimeAsync(CAPTURE_TIMEOUT_MS)
      await ending
      expect(turnsOf(s)).toMatchObject([
        { after: null, error: t('checkpoint.timedOut', { seconds: 5 }) }
      ])
      expect(turnsOf(s)[0].endedAt).not.toBeNull()
    })

    it('after two slow saves in a row no snapshot is tried until the pause ends', async () => {
      const s = await setup()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      stall()
      for (let i = 0; i < 2; i++) {
        const starting = s.startBatch()
        await vi.advanceTimersByTimeAsync(CAPTURE_TIMEOUT_MS)
        await starting
        await s.endBatch()
      }
      const paused = vi.mocked(checkpoint.snapshot).mock.calls.length
      await s.startBatch()
      expect(checkpoint.snapshot).toHaveBeenCalledTimes(paused)
      expect(turnsOf(s)[2].error).toContain(t('checkpoint.paused', { count: 2, minutes: 5 }))
      await s.endBatch()
      vi.mocked(checkpoint.snapshot).mockRestore()
      await vi.advanceTimersByTimeAsync(PAUSE_MS)
      await s.startBatch()
      expect(turnsOf(s)[3]).toMatchObject({ error: null })
    })
  })

  it('revert restores a modified, added and removed file; a file dirty before the batch keeps its bytes', async () => {
    const s = await setup()
    await s.put('a.txt', 'dirty before\n')
    await s.startBatch()
    await s.put('a.txt', 'changed\n')
    await s.put('b.txt', 'b\n')
    await rm(join(s.tree, 'README.md'))
    await s.endBatch()
    await s.turns.revert('task', turnsOf(s)[0].id)
    expect(await s.read('a.txt')).toBe('dirty before\n')
    expect(await s.read('b.txt')).toBeNull()
    expect(await s.read('README.md')).toBe('readme\n')
    expect(turnsOf(s)[0].revertedAt).not.toBeNull()
    await expect(s.turns.revert('task', turnsOf(s)[0].id)).rejects.toThrow(
      'This batch cannot be reverted'
    )
  })

  it("revert during another session's turn rejects with the busy message; afterwards it restores", async () => {
    const s = await setup()
    await s.startBatch()
    await s.put('b.txt', 'b\n')
    await s.endBatch()
    s.busy.label = 'Claude'
    await expect(s.turns.revert('task', turnsOf(s)[0].id)).rejects.toThrow(
      t('writes.busy', { label: 'Claude' })
    )
    expect(await s.read('b.txt')).toBe('b\n')
    s.busy.label = null
    await s.turns.revert('task', turnsOf(s)[0].id)
    expect(await s.read('b.txt')).toBeNull()
  })

  it('a file edited after the batch refuses the revert, names the file and writes nothing', async () => {
    const s = await setup()
    await s.startBatch()
    await s.put('a.txt', 'changed\n')
    await s.put('b.txt', 'b\n')
    await s.endBatch()
    await s.put('b.txt', 'edited later\n')
    await expect(s.turns.revert('task', turnsOf(s)[0].id)).rejects.toThrow(
      'These files changed after the batch, so nothing was reverted: b.txt'
    )
    expect(await s.read('a.txt')).toBe('changed\n')
    expect(await s.read('b.txt')).toBe('edited later\n')
    expect(turnsOf(s)[0].revertedAt).toBeNull()
  })

  it('an overlap during the record adds the label once', async () => {
    const s = await setup()
    s.overlap({ holderId: 'front', sessionId: 'main' })
    expect(turnsOf(s)).toEqual([])
    await s.startBatch()
    s.overlap({ holderId: 'front', sessionId: 'main' })
    s.overlap({ holderId: 'front', sessionId: 'main' })
    expect(turnsOf(s)[0].overlap).toEqual(['New session'])
  })

  it('closeInterrupted closes an open record as interrupted and leaves closed ones', async () => {
    const s = await setup()
    await s.startBatch()
    await s.endBatch()
    await s.startBatch()
    s.turns.closeInterrupted()
    const [done, open] = turnsOf(s)
    expect(done.error).toBeNull()
    expect(open).toMatchObject({ after: null, error: 'The app closed during this batch' })
    expect(open.endedAt).not.toBeNull()
  })

  it('31 turns keep the newest 30', async () => {
    const s = await setup()
    for (let i = 0; i < 31; i++) {
      await s.startBatch()
      await s.endBatch(`turn ${i}`)
    }
    const kept = turnsOf(s)
    expect(kept).toHaveLength(MAX_RECORDS_PER_SESSION)
    expect(kept.map(({ reply }) => reply)[0]).toBe('turn 1')
  })

  it('turns dropped past the newest 30 take their manifests and private objects; objects a kept turn shares stay', async () => {
    const s = await setup()
    await s.put('a.txt', 'start\n')
    await s.startBatch()
    await s.put('a.txt', 'turn 0\n')
    await s.endBatch('turn 0')
    const [first] = turnsOf(s)
    fillHistory(s)
    await s.startBatch()
    await s.put('a.txt', 'turn 30\n')
    await s.endBatch('turn 30')
    const kept = turnsOf(s)
    expect(kept).toHaveLength(MAX_RECORDS_PER_SESSION)
    expect(kept.map(({ id }) => id)).not.toContain(first.id)
    await s.turns.revert('task', kept[kept.length - 1].id)
    expect(await s.read('a.txt')).toBe('turn 0\n')
    expect(await manifestsOf(s)).toEqual(
      [
        ...new Set(
          turnsOf(s).flatMap((turn) =>
            [turn.before, turn.after, turn.revertedTo]
              .filter((id) => id !== null)
              .map((id) => `${id}.json`)
          )
        )
      ].sort()
    )
    const object = (text: string): string => {
      const blob = createHash('sha1').update(`blob ${text.length}\0${text}`).digest('hex')
      return join(s.checkpointsDir, 'task', 'objects', blob.slice(0, 2), blob.slice(2))
    }
    await expect(stat(object('start\n'))).rejects.toThrow()
    await stat(object('turn 0\n'))
  })

  it('checkpoint work of a task waits for its running prune', async () => {
    const s = await setup()
    await s.startBatch()
    await s.endBatch()
    fillHistory(s)
    const real = checkpoint.pruneCheckpoints
    let entered: () => void = () => {}
    let release: () => void = () => {}
    const pruning = new Promise<void>((resolve) => {
      entered = resolve
    })
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    vi.spyOn(checkpoint, 'pruneCheckpoints').mockImplementationOnce(async (...args) => {
      entered()
      await gate
      return real(...args)
    })
    await s.startBatch()
    await pruning
    const reads = vi.spyOn(checkpoint, 'readManifest')
    const ending = s.endBatch()
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(reads).not.toHaveBeenCalled()
    release()
    await ending
    expect(reads).toHaveBeenCalled()
    expect(turnsOf(s)[turnsOf(s).length - 1].after).not.toBeNull()
  })

  it('more than 200 changed files record tooMany and no files, and cannot be reverted', async () => {
    const s = await setup()
    await s.startBatch()
    await Promise.all(
      Array.from({ length: MAX_TURN_FILES + 1 }, (_, i) => s.put(`f${i}.txt`, `${i}\n`))
    )
    await s.endBatch()
    expect(turnsOf(s)[0]).toMatchObject({ tooMany: MAX_TURN_FILES + 1, files: [] })
    await expect(s.turns.revert('task', turnsOf(s)[0].id)).rejects.toThrow(
      'This batch cannot be reverted'
    )
  })

  it('forget drops the task records and its checkpoint directory', async () => {
    const s = await setup()
    await s.startBatch()
    await s.endBatch()
    await s.turns.forget('task')
    expect(turnsOf(s)).toEqual([])
    await expect(stat(join(s.checkpointsDir, 'task'))).rejects.toThrow()
  })

  describe('when a reply changes which files Git ignores', () => {
    const stopIgnoring = (s: Setup): Promise<void> => s.put('.gitignore', '*.log\n')
    const forceAdd = async (s: Setup): Promise<void> => {
      await s.git('add', '-f', '.env')
    }

    async function withIgnoredEnv(): Promise<Setup> {
      const s = await setup()
      await s.put('.gitignore', '.env\n*.log\n')
      await s.git('add', '.gitignore')
      await s.git('commit', '-qm', 'ignore')
      await s.put('.env', 'SAMPLE=1\n')
      return s
    }

    it.each([
      ['.gitignore stops ignoring it', stopIgnoring],
      ['it is force-added', forceAdd]
    ])('revert keeps an ignored file from before the reply when %s', async (_how, expose) => {
      const s = await withIgnoredEnv()
      await s.startBatch()
      await expose(s)
      await s.put('a.txt', 'changed\n')
      await s.put('created.txt', 'created\n')
      await s.endBatch()
      const [turn] = turnsOf(s)
      expect(turn.files.map(({ path }) => path)).not.toContain('.env')
      await s.turns.revert('task', turn.id)
      expect(await s.read('.env')).toBe('SAMPLE=1\n')
      expect(await s.read('.gitignore')).toBe('.env\n*.log\n')
      expect(await s.read('a.txt')).toBe('a\n')
      expect(await s.read('created.txt')).toBeNull()
    })

    it.each([
      ['.gitignore stops ignoring it', stopIgnoring],
      ['it is force-added', forceAdd]
    ])(
      'restoring files keeps an ignored file from before the reply when %s',
      async (_how, expose) => {
        const s = await withIgnoredEnv()
        await s.startBatch('main', 'first')
        await expose(s)
        await s.endBatch('Done.', 'main')
        await s.startBatch('main', 'second')
        await s.put('a.txt', 'changed\n')
        await s.endBatch('Done.', 'main')
        const preview = await s.turns.previewRestore('task', 'first', 'before')
        expect(preview.files.map(({ path }) => path)).not.toContain('.env')
        await s.turns.restoreFiles('task', 'first', 'before')
        expect(await s.read('.env')).toBe('SAMPLE=1\n')
        expect(await s.read('.gitignore')).toBe('.env\n*.log\n')
        expect(await s.read('a.txt')).toBe('a\n')
      }
    )

    it('a file the reply starts ignoring stays, and the other changes are undone', async () => {
      const s = await setup()
      await s.put('notes.log', 'mine\n')
      await s.startBatch('main', 'first')
      await s.put('.gitignore', '*.log\n')
      await s.put('a.txt', 'changed\n')
      await s.endBatch('Done.', 'main')
      const [turn] = turnsOf(s)
      expect(turn.files.map(({ path }) => path).sort()).toEqual(['.gitignore', 'a.txt'])
      await s.turns.revert('task', turn.id)
      expect(await s.read('notes.log')).toBe('mine\n')
      expect(await s.read('.gitignore')).toBeNull()
      expect(await s.read('a.txt')).toBe('a\n')
    })

    it('restoring past a reply that started ignoring a file keeps it, and the restore can be undone', async () => {
      const s = await setup()
      await s.put('notes.log', 'mine\n')
      await s.startBatch('main', 'first')
      await s.put('.gitignore', '*.log\n')
      await s.endBatch('Done.', 'main')
      await s.startBatch('main', 'second')
      await s.put('a.txt', 'changed\n')
      await s.endBatch('Done.', 'main')
      expect(await s.turns.previewRestore('task', 'first', 'before')).toMatchObject({
        conflicts: []
      })
      await s.turns.restoreFiles('task', 'first', 'before')
      expect(await s.read('notes.log')).toBe('mine\n')
      expect(await s.read('.gitignore')).toBeNull()
      expect(await s.read('a.txt')).toBe('a\n')
      const restored = turnsOf(s).find((turn) => turn.restore)
      if (!restored) throw new Error('Expected a restore record')
      await s.turns.undoRestore('task', restored.id)
      expect(await s.read('notes.log')).toBe('mine\n')
      expect(await s.read('.gitignore')).toBe('*.log\n')
      expect(await s.read('a.txt')).toBe('changed\n')
    })

    it('a file deleted from a folder the reply starts ignoring comes back', async () => {
      const s = await setup()
      await mkdir(join(s.tree, 'logs'))
      await s.put('logs/deleted', 'deleted\n')
      await s.put('logs/kept', 'kept\n')
      await s.startBatch()
      await s.put('.gitignore', 'logs/\n')
      await rm(join(s.tree, 'logs/deleted'))
      await s.endBatch()
      await s.turns.revert('task', turnsOf(s)[0].id)
      expect(await s.read('logs/deleted')).toBe('deleted\n')
      expect(await s.read('logs/kept')).toBe('kept\n')
    })
  })

  describe('restoring files to a reply', () => {
    // Four replies of the main chat: 1 edits a.txt, 2 edits it again and adds b.txt, 3 removes
    // README.md, 4 adds c.txt.
    const fourReplies = async (s: Setup): Promise<AgentTurn[]> => {
      const replies: [string, () => Promise<void>][] = [
        ['one', () => s.put('a.txt', 'one\n')],
        [
          'two',
          async () => {
            await s.put('a.txt', 'two\n')
            await s.put('b.txt', 'b\n')
          }
        ],
        ['three', () => rm(join(s.tree, 'README.md'))],
        ['four', () => s.put('c.txt', 'c\n')]
      ]
      for (const [id, write] of replies) {
        await s.startBatch('main', id)
        await write()
        await s.endBatch(`Reply ${id}.`, 'main')
      }
      return turnsOf(s)
    }
    const gitState = (s: Setup): Promise<string[]> =>
      Promise.all([
        s.git('rev-parse', 'HEAD'),
        s.git('diff', '--cached'),
        s.git('for-each-ref'),
        s.git('stash', 'list'),
        readFile(join(s.tree, '.git', 'index'), 'latin1')
      ])

    it('restoring to before reply 2 of 4 undoes replies 2 to 4 and leaves HEAD, the index, refs and the stash byte-identical', async () => {
      const s = await setup()
      await s.put('a.txt', 'stashed\n')
      await s.git('stash', 'push', '-q', '-m', 'kept')
      await s.git('branch', 'side')
      await s.put('staged.txt', 'staged\n')
      await s.git('add', 'staged.txt')
      await fourReplies(s)
      await s.git('add', 'a.txt')
      const git = await gitState(s)
      await s.turns.restoreFiles('task', 'two', 'before')
      expect(await s.read('a.txt')).toBe('one\n')
      expect(await s.read('b.txt')).toBeNull()
      expect(await s.read('README.md')).toBe('readme\n')
      expect(await s.read('c.txt')).toBeNull()
      expect(await s.read('staged.txt')).toBe('staged\n')
      expect(await gitState(s)).toEqual(git)
      const records = turnsOf(s)
      expect(records.map(({ id, revertedAt }) => [id, revertedAt !== null])).toEqual([
        ['one', false],
        ['two', true],
        ['three', true],
        ['four', true],
        [expect.any(String), false]
      ])
      expect(records[4]).toMatchObject({
        sessionId: 'main',
        frontend: false,
        restore: { covered: ['two', 'three', 'four'] }
      })
      expect(records[4].files.map(({ path }) => path).sort()).toEqual(
        ['README.md', 'a.txt', 'b.txt', 'c.txt'].sort()
      )
      await s.turns.undoRestore('task', records[4].id)
      expect(await s.read('a.txt')).toBe('two\n')
      expect(await gitState(s)).toEqual(git)
    })

    it('restoring to right after reply 2 keeps its changes and undoes replies 3 and 4', async () => {
      const s = await setup()
      await fourReplies(s)
      await s.turns.restoreFiles('task', 'two', 'after')
      expect(await s.read('a.txt')).toBe('two\n')
      expect(await s.read('b.txt')).toBe('b\n')
      expect(await s.read('README.md')).toBe('readme\n')
      expect(await s.read('c.txt')).toBeNull()
    })

    it('undoing a restore puts the files back and hands the covered replies their changes back', async () => {
      const s = await setup()
      await fourReplies(s)
      await s.turns.restoreFiles('task', 'two', 'before')
      const restoreId = turnsOf(s)[4].id
      await expect(s.turns.undoRestore('task', 'two')).rejects.toThrow(t('frontend.notARestore'))
      await s.turns.undoRestore('task', restoreId)
      expect(await s.read('a.txt')).toBe('two\n')
      expect(await s.read('b.txt')).toBe('b\n')
      expect(await s.read('README.md')).toBeNull()
      expect(await s.read('c.txt')).toBe('c\n')
      expect(turnsOf(s).map(({ revertedAt }) => revertedAt !== null)).toEqual([
        false,
        false,
        false,
        false,
        true
      ])
    })

    it('a file changed by hand after the restore stops its undo, is named, and nothing changes', async () => {
      const s = await setup()
      await fourReplies(s)
      await s.turns.restoreFiles('task', 'two', 'before')
      await s.put('a.txt', 'mine\n')
      await expect(s.turns.undoRestore('task', turnsOf(s)[4].id)).rejects.toThrow(
        t('frontend.undoRestoreConflict', { files: 'a.txt' })
      )
      expect(await s.read('a.txt')).toBe('mine\n')
      expect(await s.read('c.txt')).toBeNull()
      expect(turnsOf(s)[4].revertedAt).toBeNull()
    })

    it('after a restore is undone, or a reply reverted, the next restore plans from the files as they are', async () => {
      const s = await setup()
      await fourReplies(s)
      await s.turns.restoreFiles('task', 'two', 'before')
      await s.turns.undoRestore('task', turnsOf(s)[4].id)
      await s.turns.restoreFiles('task', 'two', 'before')
      expect(await s.read('a.txt')).toBe('one\n')
      await s.turns.undoRestore('task', turnsOf(s)[5].id)
      await s.turns.revert('task', 'four')
      await s.turns.restoreFiles('task', 'three', 'before')
      expect(await s.read('README.md')).toBe('readme\n')
      expect(await s.read('a.txt')).toBe('two\n')
      expect(await s.read('c.txt')).toBeNull()
    })

    it('a reply reverted before a restore stays reverted when the restore is undone', async () => {
      const s = await setup()
      await fourReplies(s)
      await s.turns.revert('task', 'four')
      await s.turns.restoreFiles('task', 'two', 'before')
      expect(turnsOf(s)[4].restore?.covered).toEqual(['two', 'three'])
      await s.turns.undoRestore('task', turnsOf(s)[4].id)
      expect(turnsOf(s).find(({ id }) => id === 'four')?.revertedAt).not.toBeNull()
      expect(await s.read('c.txt')).toBeNull()
      expect(await s.read('b.txt')).toBe('b\n')
    })

    it('a reply of another chat that ran past the point is covered and named', async () => {
      const s = await setup()
      s.store.update((draft) => {
        byId(draft.sessions, 'front', 'session').name = 'Front'
        byId(draft.sessions, 'main', 'session').name = 'Main'
      })
      await s.startBatch('front', 'front-turn')
      await s.startBatch('main', 'main-turn')
      await s.put('a.txt', 'main\n')
      await s.endBatch('Main.', 'main')
      await s.put('b.txt', 'front\n')
      await s.endBatch('Front.', 'front')
      expect((await s.turns.previewRestore('task', 'main-turn', 'after')).chats).toEqual(['Front'])
      await s.turns.restoreFiles('task', 'main-turn', 'before')
      expect(await s.read('b.txt')).toBeNull()
      expect(turnsOf(s)[2].restore?.covered).toEqual(['front-turn', 'main-turn'])
    })

    it('a file changed by hand after the last reply stops the restore, is named, and nothing changes', async () => {
      const s = await setup()
      await fourReplies(s)
      await s.put('c.txt', 'mine\n')
      const before = turnsOf(s)
      await expect(s.turns.restoreFiles('task', 'two', 'before')).rejects.toThrow(
        t('frontend.restoreConflict', { files: 'c.txt' })
      )
      expect(await s.read('a.txt')).toBe('two\n')
      expect(await s.read('b.txt')).toBe('b\n')
      expect(await s.read('c.txt')).toBe('mine\n')
      expect(turnsOf(s)).toEqual(before)
    })

    it('the preview lists the files and names another chat that worked in the span', async () => {
      const s = await setup()
      s.store.update((draft) => {
        byId(draft.sessions, 'front', 'session').name = 'Front'
        byId(draft.sessions, 'main', 'session').name = 'Main'
      })
      await s.startBatch('main', 'main-turn')
      await s.put('a.txt', 'main\n')
      await s.endBatch('Main.', 'main')
      await s.startBatch('front', 'front-turn')
      await s.put('b.txt', 'front\n')
      await s.endBatch('Front.', 'front')
      await s.put('b.txt', 'mine\n')
      const preview = await s.turns.previewRestore('task', 'main-turn', 'before')
      expect(preview.files.map(({ path }) => path).sort()).toEqual(['a.txt', 'b.txt'])
      expect(preview).toMatchObject({ conflicts: ['b.txt'], chats: ['Front'] })
    })

    it("every chat of the task is told once which files a restore and its undo changed; the covered replies' own revert notices stay silent", async () => {
      const s = await setup()
      await fourReplies(s)
      await s.turns.restoreFiles('task', 'four', 'before')
      const restored = [tEnglish('prompts.filesRestored', { files: 'c.txt' })]
      expect(await s.context('main')).toEqual(restored)
      expect(await s.context('main')).toEqual([])
      expect(await s.context('front')).toEqual(restored)
      await s.turns.undoRestore('task', turnsOf(s)[4].id)
      const undone = [tEnglish('prompts.restoreUndone', { files: 'c.txt' })]
      expect(await s.context('main')).toEqual(undone)
      expect(await s.context('front')).toEqual(undone)
      expect(turnsOf(s)[4].restore?.untold).toEqual([])
    })

    it('a chat that never heard of a restore is not told of its undo, and a chat opened later hears of neither', async () => {
      const s = await setup()
      await fourReplies(s)
      await s.turns.restoreFiles('task', 'four', 'before')
      s.store.update((draft) => {
        draft.sessions.push(sessionOf('later', { taskId: 'task' }))
      })
      await s.turns.undoRestore('task', turnsOf(s)[4].id)
      expect(await s.context('front')).toEqual([])
      expect(await s.context('later')).toEqual([])
    })
  })
})
