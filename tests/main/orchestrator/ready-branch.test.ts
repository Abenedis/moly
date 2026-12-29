import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { OrchestratorTask, SentGroup } from '../../../src/shared/orchestrator/state'
import type { SentPull } from '../../../src/shared/orchestrator/sending'
import { byId } from '../../../src/shared/by-id'
import { t } from '../../../src/renderer/src/strings/t'
import { runGit } from '../../fixtures/git'
import { TASK_PLAN } from '../../fixtures/orchestrator'
import { pullOf } from '../../fixtures/pull-request'
import { PROCESS_STATE_TIMEOUT_MS } from '../../fixtures/timeouts.mts'
import { sentFixPrompt } from '../../../src/main/orchestrator/flow'
import type { PullRequestGh } from '../../../src/main/orchestrator/pull-request'
import type { PullRequest } from '../../../src/shared/pull-requests'
import { READY_BRANCH } from '../../../src/shared/orchestrator/landing'
import {
  builderCommits,
  created,
  deps,
  draft,
  env,
  fullRuns,
  GIT_STEP,
  goals,
  machineHolds,
  newWork,
  orchestrators,
  plannerOf,
  promptsTo,
  readyTask,
  repo,
  reported,
  root,
  setWork,
  summary,
  task,
  turn,
  withWorkHarness,
  withHome,
  withProjectQ,
  work
} from './work-harness'

withWorkHarness()

describe('the ready-to-send branch where the project is on GitHub', () => {
  let origin: string
  const pull = { number: 7, url: 'https://github.com/acme/shop/pull/7' }
  const gh: PullRequestGh = {
    open: vi.fn(async () => pull),
    merge: vi.fn(async () => {}),
    state: vi.fn(async () => 'OPEN' as const),
    failures: vi.fn(async () => '')
  }
  const ready = (): Promise<string> => runGit(env, repo, 'rev-parse', READY_BRANCH)

  beforeEach(async () => {
    origin = join(root, 'origin.git')
    await runGit(env, root, 'init', '--bare', '-b', 'main', origin)
    await runGit(env, repo, 'remote', 'add', 'origin', origin)
    await runGit(env, repo, 'push', 'origin', 'main')
    setWork(newWork({ pullRequests: async () => gh }))
  })

  // GitHub's main moves on with a commit this Mac does not have.
  async function githubMoves(): Promise<string> {
    const commit = await runGit(
      env,
      repo,
      'commit-tree',
      'HEAD^{tree}',
      '-p',
      'HEAD',
      '-m',
      'On GitHub'
    )
    await runGit(env, repo, 'push', 'origin', `${commit}:refs/heads/main`)
    return commit
  }

  it('Accept takes GitHub main into the task and tests it again, then merges it into a ready-to-send branch made from GitHub main; main stays as it was', async () => {
    await readyTask()
    const main = await runGit(env, repo, 'rev-parse', 'HEAD')
    const onGithub = await githubMoves()
    // The project folder has no say in the ready-to-send branch.
    await writeFile(join(repo, 'README.md'), 'edited\n')

    await work.accept('p', task().id)
    expect(task().check?.mergeRetest).toEqual({ target: 'origin/main' })
    await vi.waitFor(() => expect(task().step).toBe('merged'), GIT_STEP)
    const tip = task().merge?.tip ?? ''
    expect(await runGit(env, repo, 'rev-parse', `${tip}^2`)).toBe(onGithub)
    expect(task().merge).toEqual({
      branch: 'add-hello',
      target: READY_BRANCH,
      before: onGithub,
      commit: await ready(),
      tip,
      by: 'author'
    })
    expect(await runGit(env, repo, 'rev-parse', `${READY_BRANCH}^2`)).toBe(tip)
    expect(await runGit(env, repo, 'rev-parse', 'HEAD')).toBe(main)
    expect(await runGit(env, repo, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main')
    expect(gh.open).not.toHaveBeenCalled()
  })

  it('finishes a dependent with no commits of its own once it took in the ready-to-send branch', async () => {
    await readyTask()
    const a = task()
    await work.addGoal('p', { text: 'Check bye' })
    orchestrators.dispatch('p', {
      type: 'tasks-planned',
      at: new Date().toISOString(),
      goalId: goals()[1].id,
      tasks: [{ id: 'b', title: 'Check bye', dependsOn: [a.id], ...TASK_PLAN }]
    })
    const { task: molyTask } = await deps().sessions.createTask(
      { projectId: 'p', title: 'Check bye', agent: 'claude', orchestrated: true },
      {}
    )
    for (const event of [
      { type: 'task-started' as const, taskId: 'b', molyTaskId: molyTask.id },
      { type: 'task-step-reached' as const, taskId: 'b', step: 'ready' as const }
    ])
      orchestrators.dispatch('p', { ...event, at: new Date().toISOString() })
    const b = (): OrchestratorTask => byId(orchestrators.get('p').tasks, 'b', 'orchestratorTask')
    // Finishing removes the worktree, so what it took in is read as its lock is taken.
    let tookIn = false
    const { sessions } = deps()
    setWork(
      newWork({
        pullRequests: async () => gh,
        sessions: {
          ...sessions,
          lockTask: (taskId, reason) => {
            if (taskId === molyTask.id)
              tookIn = existsSync(join(molyTask.worktreePath, 'hello.txt'))
            return sessions.lockTask(taskId, reason)
          }
        }
      })
    )

    await work.accept('p', a.id)
    expect(task().merge?.target).toBe(READY_BRANCH)
    await vi.waitFor(() => expect(b()).toMatchObject({ step: 'merged', noChange: true }), GIT_STEP)
    expect(tookIn).toBe(true)
    expect(gh.open).not.toHaveBeenCalled()
  })

  it('runs the whole suite on the ready-to-send branch, which has the accepted work main lacks', async () => {
    await readyTask()
    await work.accept('p', task().id)
    const tip = await ready()
    await vi.waitFor(() => expect(fullRuns.commits).toEqual([tip]), {
      timeout: PROCESS_STATE_TIMEOUT_MS
    })
  })

  it("gives the whole suite the project's setup command from its settings", async () => {
    orchestrators.dispatch('p', {
      type: 'settings-changed',
      at: new Date().toISOString(),
      settings: { setupCommand: 'pnpm install --frozen-lockfile' }
    })
    await readyTask()
    await work.accept('p', task().id)
    await vi.waitFor(() => expect(fullRuns.setups).toEqual(['pnpm install --frozen-lockfile']))
  })

  it("gives the whole suite the author's full-run command from the settings", async () => {
    orchestrators.dispatch('p', {
      type: 'settings-changed',
      at: new Date().toISOString(),
      settings: { fullRunCommand: 'pytest' }
    })
    await readyTask()
    await work.accept('p', task().id)
    await vi.waitFor(() => expect(fullRuns.commands).toEqual(['pytest']))
  })

  it('Undo takes the task out of the ready-to-send branch without checking it out', async () => {
    await readyTask()
    await work.accept('p', task().id)
    const { before } = task().merge ?? { before: '' }

    expect(await work.undoMerge('p', task().id, false)).toBe('undone')
    expect(await ready()).toBe(before)
    expect(await runGit(env, repo, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main')
  })

  it('starts a task built on an accepted one from the ready-to-send branch', async () => {
    withHome()
    await work.addGoal('p', { text: 'Add hello' })
    await work.submitPlan(
      'p',
      plannerOf(),
      [draft('Add hello'), draft('Add bye', { after: ['Add hello'] })],
      summary()
    )
    await builderCommits()
    work.onTurnEnd(turn())
    await vi.waitFor(() => expect(task().step).toBe('ready'), { timeout: PROCESS_STATE_TIMEOUT_MS })

    await work.accept('p', task().id)
    await vi.waitFor(() =>
      expect(created.at(-1)?.input).toMatchObject({
        title: 'Add bye',
        startAt: `refs/heads/${READY_BRANCH}`
      })
    )
  })

  // Accepted into the ready-to-send branch, with the whole suite green on it.
  async function acceptedAndTested(): Promise<void> {
    await readyTask()
    await work.accept('p', task().id)
    const tip = await ready()
    await vi.waitFor(() =>
      expect(orchestrators.get('p').fullRun.last).toMatchObject({ result: 'green', commit: tip })
    )
  }
  const sentBranches = (): Promise<string> =>
    runGit(env, origin, 'for-each-ref', '--format=%(refname:short)', `refs/heads/${READY_BRANCH}-*`)

  it('sends accepted tasks as a pull request built from GitHub main and records it', async () => {
    await acceptedAndTested()
    const onGithub = await githubMoves()
    const { tip } = task().merge ?? { tip: '' }

    const sent = await work.sendPulls('p', [[task().id]])
    const branch = await sentBranches()
    expect(branch).toMatch(new RegExp(`^${READY_BRANCH}-[0-9a-f]{12}$`))
    expect(await runGit(env, origin, 'rev-parse', `${branch}^1`)).toBe(onGithub)
    expect(await runGit(env, origin, 'rev-parse', `${branch}^2`)).toBe(tip)
    expect(gh.open).toHaveBeenCalledWith({
      branch,
      target: 'main',
      title: 'Add hello',
      body: '- Add hello: You see Add hello'
    })
    expect(sent).toEqual([
      { title: 'Add hello', url: 'https://github.com/acme/shop/pull/7', taskIds: [task().id] }
    ])
    expect(orchestrators.get('p').sent).toEqual([
      {
        number: 7,
        url: 'https://github.com/acme/shop/pull/7',
        branch,
        target: 'main',
        head: await runGit(env, origin, 'rev-parse', branch),
        pushedAt: expect.any(String),
        taskIds: [task().id],
        remarks: 0,
        failedRounds: 0
      }
    ])
    expect(await runGit(env, repo, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main')
  })

  async function pendingPull(): Promise<{
    reply: PromiseWithResolvers<typeof pull>
    sending: Promise<SentPull[]>
  }> {
    const opened = Promise.withResolvers<void>()
    const reply = Promise.withResolvers<typeof pull>()
    vi.mocked(gh.open).mockImplementationOnce(() => {
      opened.resolve()
      return reply.promise
    })
    const sending = work.sendPulls('p', [[task().id]])
    await Promise.race([opened.promise, sending])
    return { reply, sending }
  }

  async function beforeReply(...actions: Promise<void>[]): Promise<void> {
    const done = vi.fn()
    const result = Promise.all(actions)
    void result.then(done, done)
    await vi.waitFor(() => expect(done).toHaveBeenCalled(), GIT_STEP)
    await result
  }

  it('moves and holds goals in another repository while GitHub opens a pull request', async () => {
    setWork(
      newWork({
        pullRequests: async () => gh,
        gitEnv: async (id) => {
          if (id === 'q') throw new Error('Signed out')
          return env
        }
      })
    )
    await acceptedAndTested()
    const other = join(root, 'other')
    await runGit(env, root, 'clone', origin, other)
    withProjectQ(other)
    const first = await work.addGoal('q', { text: 'Add search' })
    const second = await work.addGoal('q', { text: 'Add filters' })
    const { reply, sending } = await pendingPull()
    try {
      await beforeReply(work.moveGoal('q', second, 'next'), work.holdGoal('q', second))
      expect(orchestrators.get('q').goals).toMatchObject([
        { id: second, heldAt: expect.any(String) },
        { id: first }
      ])
      expect(orchestrators.get('p').sent).toEqual([])
    } finally {
      reply.resolve(pull)
      await sending
    }
    expect(orchestrators.get('p').sent).toHaveLength(1)
  })

  it('checks a linked worktree once after a failed send', async () => {
    await acceptedAndTested()
    const linked = join(root, 'linked')
    await runGit(env, repo, 'worktree', 'add', '--detach', linked, 'main')
    const { reply, sending } = await pendingPull()
    withProjectQ(linked)
    machineHolds.length = 0
    try {
      await beforeReply(work.checkSources(['q']), work.checkSources(['q']))
      expect(machineHolds).toEqual([])
    } finally {
      reply.reject(new Error('GitHub unavailable'))
      await expect(sending).rejects.toThrow('GitHub unavailable')
    }
    await vi.waitFor(() => expect(machineHolds).toEqual([{ projectId: 'q', hold: null }]), GIT_STEP)
  })

  it('waits for a send at quit without restarting deferred work', async () => {
    await acceptedAndTested()
    const { reply, sending } = await pendingPull()
    machineHolds.length = 0
    try {
      await beforeReply(work.checkSources(['p']))
      const quitting = work.dispose()
      reply.resolve(pull)
      await quitting
      expect(orchestrators.get('p').sent).toHaveLength(1)
      expect(machineHolds).toEqual([])
    } finally {
      reply.resolve(pull)
      await sending
    }
  })

  it('opens no pull request when a task conflicts with GitHub main', async () => {
    await acceptedAndTested()
    await runGit(env, repo, 'checkout', '-b', 'elsewhere')
    await writeFile(join(repo, 'hello.txt'), 'other\n')
    await runGit(env, repo, 'add', 'hello.txt')
    await runGit(env, repo, 'commit', '-m', 'Other hello')
    await runGit(env, repo, 'push', 'origin', 'elsewhere:main')
    await runGit(env, repo, 'checkout', 'main')

    await expect(work.sendPulls('p', [[task().id]])).rejects.toThrow(
      t('orchestrator.send.conflict', { title: 'Add hello', group: 'Add hello', target: 'main' })
    )
    expect(gh.open).not.toHaveBeenCalled()
    expect(await sentBranches()).toBe('')
    expect(orchestrators.get('p').sent).toEqual([])
  })

  it('opens no pull request until the whole suite passed on the ready-to-send branch', async () => {
    await acceptedAndTested()
    const at = new Date().toISOString()
    orchestrators.dispatch('p', { type: 'full-run-started', commit: await ready(), at })
    orchestrators.dispatch('p', { type: 'full-run-failed', failed: ['a test'], at })

    await expect(work.sendPulls('p', [[task().id]])).rejects.toThrow(
      t('orchestrator.fullRun.sendWaits')
    )
    expect(gh.open).not.toHaveBeenCalled()
  })

  it('tells which ready tasks hold the work of another', async () => {
    await readyTask()
    await work.accept('p', task().id)
    expect(await work.sendingCarries('p')).toEqual(new Map([[task().id, []]]))
  })

  describe('a pull request sent from the chat', () => {
    async function sent(): Promise<SentGroup> {
      await acceptedAndTested()
      await work.sendPulls('p', [[task().id]])
      return orchestrators.get('p').sent[0]
    }
    const read = (group: SentGroup, patch: Partial<PullRequest> = {}): Promise<void> =>
      work.pullsRead({
        repositories: {
          p: {
            kind: 'read',
            viewer: 'pat',
            pulls: [
              pullOf({ number: group.number, branch: group.branch, head: group.head, ...patch })
            ]
          }
        },
        openers: {}
      })
    const logged = (): string[] => orchestrators.get('p').log.map(({ type }) => type)
    const githubMerges = (): void => {
      vi.mocked(gh.merge).mockImplementationOnce(async (_number, head) => {
        await runGit(env, origin, 'update-ref', 'refs/heads/main', head)
      })
    }

    it('follows GitHub checks and merges only when the author asks', async () => {
      const group = await sent()
      await read(group)
      expect(logged()).toContain('group-checks-passed')
      expect(gh.merge).not.toHaveBeenCalled()

      githubMerges()
      await work.mergeSent('p', group.number)
      expect(gh.merge).toHaveBeenCalledWith(group.number, group.head)
      expect(await runGit(env, repo, 'rev-parse', 'main')).toBe(group.head)
      expect(await runGit(env, repo, 'branch', '--list', READY_BRANCH)).toBe('')
      expect(task().onGithub).toBe(true)
      expect(orchestrators.get('p').sent[0].merged).toBe(true)
    })

    it('refuses to merge while GitHub checks still run', async () => {
      const group = await sent()
      await read(group, { checks: { state: 'running', failed: 0 } })
      await expect(work.mergeSent('p', group.number)).rejects.toThrow(
        t('orchestrator.sentPull.refused.wait', { number: group.number })
      )
      expect(gh.merge).not.toHaveBeenCalled()
    })

    it('says so and forces nothing when the project folder cannot follow GitHub', async () => {
      const group = await sent()
      await read(group)
      const main = await runGit(env, repo, 'rev-parse', 'main')
      await writeFile(join(repo, 'hello.txt'), 'mine\n')

      githubMerges()
      await work.mergeSent('p', group.number)
      expect(await runGit(env, repo, 'rev-parse', 'main')).toBe(main)
      expect(await readFile(join(repo, 'hello.txt'), 'utf8')).toBe('mine\n')
      expect(reported).toEqual([
        expect.stringContaining(
          t('orchestrator.sentPull.behind', {
            number: group.number,
            target: 'main',
            reason: ''
          }).split(':')[0]
        )
      ])
      expect(task().onGithub).toBe(true)
      expect(orchestrators.get('p').log).toContainEqual(
        expect.objectContaining({ type: 'group-merged', inProject: false })
      )
    })

    it('moves nothing on a read of GitHub that failed', async () => {
      const group = await sent()
      await work.pullsRead({
        repositories: { p: { kind: 'failed', problem: 'failed', detail: 'offline' } },
        openers: {}
      })
      expect(gh.state).not.toHaveBeenCalled()
      expect(orchestrators.get('p').sent[0]).toEqual(group)
    })

    it('after a restart, leaves the pull request with the author when its fix has no builder at work', async () => {
      await sent()
      await read(orchestrators.get('p').sent[0], { checks: { state: 'failing', failed: 1 } })
      await work.reconcile('p')
      expect(orchestrators.get('p').sent[0]).toMatchObject({
        stop: { reason: 'failed', detail: t('orchestrator.sentPull.fixStuck') }
      })
      expect(orchestrators.get('p').sent[0].fix).toBeUndefined()
    })

    it("sends failed checks to a builder of the task's work and pushes its fix to the pull request", async () => {
      const group = await sent()
      await read(group, { checks: { state: 'failing', failed: 1 } })
      expect(created.at(-1)?.input).toMatchObject({ orchestrated: true, startAt: group.head })
      expect(promptsTo('builder-2')).toEqual([
        ['builder-2', sentFixPrompt(group, task(), ['checks'])]
      ])
      expect(orchestrators.get('p').sent[0].fix).toMatchObject({ taskId: task().id })

      const fixer = join(root, 'worktrees', 'add-hello-2')
      await writeFile(join(fixer, 'hello.txt'), 'fixed\n')
      await runGit(env, fixer, 'commit', '-am', 'Fix hello')
      const fix = await runGit(env, fixer, 'rev-parse', 'HEAD')
      await work.onTurnEnd(turn({ sessionId: 'builder-2' }))

      expect(await runGit(env, origin, 'rev-parse', group.branch)).toBe(fix)
      expect(orchestrators.get('p').sent[0]).toMatchObject({ head: fix, failedRounds: 1 })
      expect(orchestrators.get('p').sent[0].fix).toBeUndefined()
      expect(existsSync(fixer)).toBe(false)
    })

    it("removes a fix's worktree when the pull request is closed on GitHub while it is made", async () => {
      const group = await sent()
      await read(group, { checks: { state: 'failing', failed: 1 } })
      vi.mocked(gh.state).mockResolvedValueOnce('CLOSED')
      await work.pullsRead({
        repositories: { p: { kind: 'read', viewer: 'pat', pulls: [] } },
        openers: {}
      })
      expect(orchestrators.get('p').sent).toEqual([])
      expect(existsSync(join(root, 'worktrees', 'add-hello-2'))).toBe(false)
    })

    it("leaves the pull request with the author, saying why, when the fix's builder cannot start", async () => {
      const group = await sent()
      await read(group, { checks: { state: 'failing', failed: 1 } })
      await work.onTurnEnd(
        turn({
          sessionId: 'builder-2',
          started: false,
          error: new Error('codex not found on PATH')
        })
      )
      expect(orchestrators.get('p').sent[0].stop).toEqual({
        reason: 'failed',
        detail: 'Codex could not start: codex not found on PATH'
      })
    })

    it('counts resolved remarks no longer, so a new remark sends it back', async () => {
      const group = await sent()
      await read(group, { unresolved: 2 })
      expect(orchestrators.get('p').sent[0].remarks).toBe(2)
      await work.onTurnEnd(turn({ sessionId: 'builder-2' }))
      await read(orchestrators.get('p').sent[0], { unresolved: 0 })
      expect(orchestrators.get('p').sent[0].remarks).toBe(0)
    })

    it("keeps the pull request's branch on GitHub when the fix's builder renamed its own", async () => {
      const group = await sent()
      await read(group, { checks: { state: 'failing', failed: 1 } })
      await runGit(env, join(root, 'worktrees', 'add-hello-2'), 'branch', '-m', 'better-name')
      await work.onTurnEnd(turn({ sessionId: 'builder-2' }))
      expect(await runGit(env, origin, 'rev-parse', group.branch)).toBe(group.head)
      expect(orchestrators.get('p').sent[0]).toMatchObject({
        head: group.head,
        stop: {
          reason: 'failed',
          detail: t('cleanup.branchMissing', { branch: 'add-hello-2' })
        }
      })
    })

    it('leaves the pull request with the author when the fix has no commit', async () => {
      const group = await sent()
      await read(group, { checks: { state: 'failing', failed: 1 } })
      await work.onTurnEnd(turn({ sessionId: 'builder-2' }))
      expect(orchestrators.get('p').sent[0].stop).toEqual({
        reason: 'failed',
        detail: t('orchestrator.sentPull.noFix')
      })
      expect(await runGit(env, origin, 'rev-parse', group.branch)).toBe(group.head)
    })
  })

  it('Accept says so and changes nothing when GitHub cannot be read', async () => {
    await readyTask()
    await runGit(env, repo, 'remote', 'set-url', 'origin', join(root, 'gone.git'))
    await expect(work.accept('p', task().id)).rejects.toThrow(
      "GitHub's latest version could not be read"
    )
    expect(task().step).toBe('ready')
    expect(await runGit(env, repo, 'branch', '--list', READY_BRANCH)).toBe('')
  })
})
