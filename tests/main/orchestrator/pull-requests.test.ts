import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { FullRunResult } from '../../../src/main/orchestrator/full-run'
import type { RunAllTests } from '../../../src/shared/orchestrator/state'
import { t } from '../../../src/renderer/src/strings/t'
import { byId } from '../../../src/shared/by-id'
import { runGit } from '../../fixtures/git'
import { sessionOf } from '../../fixtures/session'
import { pullOf } from '../../fixtures/pull-request'
import { pullFixPrompt } from '../../../src/main/orchestrator/flow'
import type { PullRequestGh } from '../../../src/main/orchestrator/pull-request'
import type { PullRequest, PullRequestsView } from '../../../src/shared/pull-requests'
import {
  builderCommits,
  env,
  fullRuns,
  GIT_STEP,
  goal,
  newWork,
  notice,
  orchestrators,
  readyTask,
  repo,
  root,
  sendPrompt,
  setWork,
  state,
  task,
  turn,
  withWorkHarness,
  work,
  worktree
} from './work-harness'

withWorkHarness()

describe('pull requests where the project is on GitHub', () => {
  let origin: string
  let gh: { [K in keyof PullRequestGh]: ReturnType<typeof vi.fn<PullRequestGh[K]>> }
  const readPulls = vi.fn()
  const url = 'https://github.com/acme/shop/pull/7'
  const remoteTip = (branch: string): Promise<string> =>
    runGit(env, origin, 'rev-parse', `refs/heads/${branch}`)
  const view = (pulls: PullRequest[]): PullRequestsView => ({
    repositories: { p: { kind: 'read', viewer: 'pat', pulls } },
    openers: {}
  })
  // The pull request as GitHub shows it, on what was pushed last.
  const onGithub = async (patch: Partial<PullRequest> = {}): Promise<PullRequest> =>
    pullOf({ number: 7, url, branch: 'add-hello', head: await remoteTip('add-hello'), ...patch })

  const fixWith = async (file: string): Promise<string> => {
    await writeFile(join(worktree(), file), 'fixed\n')
    await runGit(env, worktree(), 'add', file)
    await runGit(env, worktree(), 'commit', '-m', `Fix with ${file}`)
    return runGit(env, worktree(), 'rev-parse', 'HEAD')
  }
  const checkFailed = async (): Promise<void> => {
    await readyTask()
    await work.accept('p', task().id)
    await work.pullsRead(view([await onGithub({ checks: { state: 'failing', failed: 1 } })]))
  }

  beforeEach(async () => {
    origin = join(root, 'origin.git')
    await runGit(env, root, 'init', '--bare', '-b', 'main', origin)
    await runGit(env, repo, 'remote', 'add', 'origin', origin)
    await runGit(env, repo, 'push', 'origin', 'main')
    gh = {
      open: vi.fn(async () => ({ number: 7, url })),
      // GitHub takes the pull request into main.
      merge: vi.fn(async (_number: number, head: string) => {
        await runGit(env, origin, 'update-ref', 'refs/heads/main', head)
      }),
      state: vi.fn(async () => 'OPEN' as const),
      failures: vi.fn(async () => '')
    }
    setWork(newWork({ pullRequests: async () => gh, readPulls }))
    runAllTests('off')
    orchestrators.dispatch('p', {
      type: 'settings-changed',
      at: new Date().toISOString(),
      settings: { sendEachTask: true }
    })
  })

  const runAllTests = (setting: RunAllTests): void => {
    orchestrators.dispatch('p', {
      type: 'settings-changed',
      at: new Date().toISOString(),
      settings: { runAllTests: setting }
    })
  }

  it('Accept pushes the task and opens its pull request instead of merging on this Mac', async () => {
    await readyTask()
    const main = await runGit(env, repo, 'rev-parse', 'HEAD')
    // The project folder has no say in a pull request.
    await writeFile(join(repo, 'README.md'), 'edited\n')
    await work.accept('p', task().id)
    const tip = await runGit(env, worktree(), 'rev-parse', 'HEAD')
    expect(await remoteTip('add-hello')).toBe(tip)
    expect(gh.open).toHaveBeenCalledWith({
      branch: 'add-hello',
      target: 'main',
      title: 'Add hello',
      body: task().outcome
    })
    expect(task()).toMatchObject({
      step: 'checking',
      status: 'running',
      check: { phase: 'pull' },
      pull: { number: 7, url, target: 'main', head: tip, remarks: 0, by: 'author' }
    })
    expect(readPulls).toHaveBeenCalledWith('p')
    expect(await runGit(env, repo, 'rev-parse', 'HEAD')).toBe(main)
    expect(gh.merge).not.toHaveBeenCalled()
  })

  it('an accept that waited for an agent opens the pull request once it stops, without saying it went back', async () => {
    await readyTask()
    const { sessionId } = await work.openSession('p')
    state.sessions.push(sessionOf('helper', { taskId: 'moly-task', status: 'running' }))
    await work.acceptOrWait('p', task().id)
    expect(gh.open).not.toHaveBeenCalled()

    byId(state.sessions, 'helper', 'session').status = 'idle'
    work.sessionSettled('helper')
    await vi.waitFor(() => expect(task().pull).toMatchObject({ number: 7, by: 'author' }), GIT_STEP)
    expect(task().acceptAskedAt).toBeUndefined()
    expect(notice).not.toHaveBeenCalledWith(
      sessionId,
      expect.stringContaining(t('orchestrator.acceptAskedBackToChecks'))
    )
  })

  it('sends nothing to GitHub until all tests pass on the tip of main', async () => {
    runAllTests('stops-and-every-10')
    let finish: (result: FullRunResult) => void = () => {}
    fullRuns.next = () => new Promise((resolve) => (finish = resolve))
    await readyTask()
    await vi.waitFor(() => expect(fullRuns.commits).toHaveLength(1), GIT_STEP)
    await expect(work.accept('p', task().id)).rejects.toThrow(t('orchestrator.fullRun.sendWaits'))
    expect(gh.open).not.toHaveBeenCalled()

    finish({ kind: 'passed' })
    await vi.waitFor(
      () => expect(orchestrators.get('p').fullRun.last?.result).toBe('green'),
      GIT_STEP
    )
    await work.accept('p', task().id)
    expect(gh.open).toHaveBeenCalled()
  })

  it('finishes a ready task with no new commits without a pull request', async () => {
    await goal()
    await work.onTurnEnd(turn())
    await vi.waitFor(() => expect(['ready', 'merged']).toContain(task().step), GIT_STEP)
    await work.checkSources(['p'])
    expect(task()).toMatchObject({ step: 'merged', noChange: true })
    expect(gh.open).not.toHaveBeenCalled()
    expect(existsSync(worktree())).toBe(false)
  })

  it('takes the pull request already open for the branch rather than opening another', async () => {
    await readyTask()
    await work.pullsRead(view([pullOf({ number: 7, url, branch: 'add-hello' })]))
    await work.accept('p', task().id)
    expect(gh.open).not.toHaveBeenCalled()
    expect(task().pull).toMatchObject({ number: 7, url })
  })

  it('sends failed checks to the builder, pushes its fixes once the tests pass, then merges through gh and catches main up', async () => {
    await readyTask()
    await work.accept('p', task().id)
    await work.pullsRead(view([await onGithub({ head: 'f'.repeat(40) })]))
    expect(task().check?.phase).toBe('pull')

    await work.pullsRead(view([await onGithub({ checks: { state: 'failing', failed: 1 } })]))
    expect(task()).toMatchObject({ check: { phase: 'fixing', failedRounds: 1 } })
    expect(sendPrompt).toHaveBeenLastCalledWith(
      'builder',
      pullFixPrompt({ number: 7, url, target: 'main' }, ['checks'])
    )

    await writeFile(join(worktree(), 'fix.txt'), 'fixed\n')
    await runGit(env, worktree(), 'add', 'fix.txt')
    await runGit(env, worktree(), 'commit', '-m', 'Fix the check')
    const fixed = await runGit(env, worktree(), 'rev-parse', 'HEAD')
    await work.onTurnEnd(turn())
    await vi.waitFor(() => expect(task().check?.phase).toBe('pull'), GIT_STEP)
    expect(task().pull?.head).toBe(fixed)
    expect(await remoteTip('add-hello')).toBe(fixed)

    await work.pullsRead(view([await onGithub()]))
    expect(gh.merge).toHaveBeenCalledWith(7, fixed)
    expect(task()).toMatchObject({ step: 'merged', pull: { number: 7, by: 'author' } })
    expect(task().merge).toBeUndefined()
    expect(await runGit(env, repo, 'rev-parse', 'main')).toBe(fixed)
    expect(await readFile(join(repo, 'fix.txt'), 'utf8')).toBe('fixed\n')
    expect(existsSync(worktree())).toBe(false)
    await expect(work.undoMerge('p', task().id, true)).rejects.toThrow(
      t('orchestrator.undo.refused.pullRequest', { title: 'Add hello', number: 7 })
    )
  })

  it("keeps the pull request's branch on GitHub when the builder renamed its own", async () => {
    await checkFailed()
    const sent = await remoteTip('add-hello')
    await fixWith('fix.txt')
    await runGit(env, worktree(), 'branch', '-m', 'better-name')
    await work.onTurnEnd(turn())
    await vi.waitFor(() => expect(task().status).toBe('stuck'), GIT_STEP)
    expect(orchestrators.get('p').log.at(-1)).toMatchObject({
      type: 'task-pull-stopped',
      reason: 'failed',
      detail: t('cleanup.branchMissing', { branch: 'add-hello' })
    })
    expect(await remoteTip('add-hello')).toBe(sent)
    expect(task().pull?.head).toBe(sent)
  })

  it('merges on its own through a pull request too', async () => {
    orchestrators.dispatch('p', {
      type: 'settings-changed',
      at: new Date().toISOString(),
      settings: { autopilot: 'full', mergeOnItsOwn: true }
    })
    await goal()
    await writeFile(join(worktree(), 'package.json'), JSON.stringify({ scripts: { test: 'x' } }))
    await runGit(env, worktree(), 'add', 'package.json')
    await builderCommits()
    await work.onTurnEnd(turn())
    await vi.waitFor(() => expect(task().check?.phase).toBe('pull'), GIT_STEP)
    expect(task().pull?.by).toBe('autopilot')
    await work.pullsRead(view([await onGithub()]))
    expect(task()).toMatchObject({ step: 'merged', pull: { by: 'autopilot' } })
  })

  it('stops for a review only a person can give, and for a pull request closed on GitHub', async () => {
    await readyTask()
    await work.accept('p', task().id)
    await work.pullsRead(view([await onGithub({ review: 'required' })]))
    expect(task().status).toBe('stuck')
    expect(orchestrators.get('p').log.at(-1)).toMatchObject({
      type: 'task-pull-stopped',
      reason: 'review',
      number: 7
    })

    readPulls.mockClear()
    await work.retry('p', task().id)
    expect(task().status).toBe('running')
    expect(readPulls).toHaveBeenCalledWith('p')
    gh.state.mockResolvedValue('CLOSED')
    await work.pullsRead(view([]))
    expect(gh.state).toHaveBeenCalledWith(7)
    expect(orchestrators.get('p').log.at(-1)).toMatchObject({ reason: 'closed' })
    expect(gh.merge).not.toHaveBeenCalled()
  })

  it('takes a pull request merged on GitHub as in main', async () => {
    await readyTask()
    await work.accept('p', task().id)
    const tip = await remoteTip('add-hello')
    await runGit(env, origin, 'update-ref', 'refs/heads/main', tip)
    gh.state.mockResolvedValue('MERGED')
    await work.pullsRead(view([]))
    expect(task().step).toBe('merged')
    expect(await runGit(env, repo, 'rev-parse', 'main')).toBe(tip)
  })

  it('asks the author before it pushes fixes that touch what they ask about, and pushes them once approved', async () => {
    await checkFailed()
    const pushed = await remoteTip('add-hello')
    const fixed = await fixWith('.env')
    await work.onTurnEnd(turn())
    await vi.waitFor(() => expect(task().status).toBe('needs-you'), GIT_STEP)
    expect(orchestrators.get('p').stops).toMatchObject([{ about: 'changes', reason: 'secrets' }])
    expect(await remoteTip('add-hello')).toBe(pushed)

    await work.resolveStop('p', orchestrators.get('p').stops[0].id, true)
    expect(task()).toMatchObject({ status: 'running', check: { phase: 'pull' } })
    expect(await remoteTip('add-hello')).toBe(fixed)
  })

  it('keeps fixes the author keeps off GitHub, and the task put aside', async () => {
    await checkFailed()
    const pushed = await remoteTip('add-hello')
    await fixWith('.env')
    await work.onTurnEnd(turn())
    await vi.waitFor(() => expect(task().status).toBe('needs-you'), GIT_STEP)
    await work.resolveStop('p', orchestrators.get('p').stops[0].id, false)
    expect(task().status).toBe('put-aside')
    expect(await remoteTip('add-hello')).toBe(pushed)
  })

  it('asks nothing about what others merged into main on GitHub that the builder merges in', async () => {
    await checkFailed()
    await runGit(env, repo, 'checkout', '-q', '-b', 'upstream')
    await writeFile(join(repo, '.env'), 'TOKEN=x\n')
    await runGit(env, repo, 'add', '.env')
    await runGit(env, repo, 'commit', '-m', 'Merged by someone else')
    await runGit(env, repo, 'push', 'origin', 'upstream:main')
    await runGit(env, repo, 'checkout', '-q', 'main')
    await runGit(env, worktree(), 'merge', '--no-edit', 'upstream')
    const fixed = await fixWith('fix.txt')
    await work.onTurnEnd(turn())
    await vi.waitFor(() => expect(task().check?.phase).toBe('pull'), GIT_STEP)
    expect(orchestrators.get('p').stops).toEqual([])
    expect(await remoteTip('add-hello')).toBe(fixed)
  })

  it('sends a new remark back once the ones handed over were resolved', async () => {
    await readyTask()
    await work.accept('p', task().id)
    await work.pullsRead(view([await onGithub({ unresolved: 2 })]))
    expect(task()).toMatchObject({ check: { phase: 'fixing' }, pull: { remarks: 2 } })
    await fixWith('fix.txt')
    await work.onTurnEnd(turn())
    await vi.waitFor(() => expect(task().check?.phase).toBe('pull'), GIT_STEP)

    await work.pullsRead(
      view([await onGithub({ unresolved: 0, checks: { state: 'running', failed: 0 } })])
    )
    expect(task().pull?.remarks).toBe(0)
    await work.pullsRead(view([await onGithub({ unresolved: 1 })]))
    expect(task()).toMatchObject({ check: { phase: 'fixing', failedRounds: 2 } })
    expect(gh.merge).not.toHaveBeenCalled()
  })

  it('never merges a pull request while its task waits for the author', async () => {
    await readyTask()
    await work.accept('p', task().id)
    orchestrators.dispatch('p', {
      type: 'stop-raised',
      at: new Date().toISOString(),
      stop: {
        id: 'stop',
        taskId: task().id,
        reason: 'secrets',
        about: 'changes',
        text: 'It touches a secret'
      }
    })
    await work.pullsRead(view([await onGithub()]))
    expect(task().status).toBe('needs-you')
    expect(gh.merge).not.toHaveBeenCalled()
  })
})
