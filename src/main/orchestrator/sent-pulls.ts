import { CommandRefusal } from '../../shared/localized-error'
import { byId } from '../../shared/by-id'
import { MAX_FAILED_ROUNDS } from '../../shared/orchestrator/checking'
import { pullNext } from '../../shared/orchestrator/pulls'
import { builderIsAlive } from '../../shared/orchestrator/reconcile'
import { onReadyBranch } from '../../shared/orchestrator/sending'
import {
  blamedTask,
  followed,
  mergeRefusal,
  sentGroupOf,
  sentNext,
  type SentNext
} from '../../shared/orchestrator/sent-pulls'
import type { PullFix, SentEnd, SentGroup } from '../../shared/orchestrator/state'
import { messageOf } from '../../shared/errors'
import type { PullRequest } from '../../shared/pull-requests'
import type { AgentKind, AppState, CreateSessionOptions } from '../../shared/types'
import { t, tEnglish } from '../../renderer/src/strings/t'
import type { SessionManager } from '../agents/session-manager'
import { branchTip, gitFailureReason } from '../git'
import { sentFixPrompt } from './flow'
import { mergeFiles, rebuildReady, removeWorktreeAndBranch } from './local-merge'
import type { Orchestrators } from './orchestrators'
import {
  catchUpTarget,
  fetchTarget,
  pushCommit,
  tipToPush,
  type PullRequestGh
} from './pull-request'
import { findTask } from './views'

export interface SentPullsDeps {
  orchestrators: Pick<Orchestrators, 'get' | 'dispatch'>
  state: () => AppState
  sessions: Pick<SessionManager, 'createTask' | 'sendPrompt' | 'lockTask' | 'resumeQuitWork'>
  gitEnv: (projectId: string) => Promise<NodeJS.ProcessEnv>
  pullRequests: (projectId: string) => Promise<PullRequestGh | null>
  readPulls: (projectId: string) => void
  report: (message: string) => void
  fixBuilder: (
    projectId: string,
    taskId: string
  ) => { agent: AgentKind; options: CreateSessionOptions }
}

// Follows the pull requests sent with ready-to-send tasks. Every method runs inside the
// orchestrator's turn.
export class SentPulls {
  constructor(private readonly d: SentPullsDeps) {}

  // The branches of the pull requests followed, so the watcher keeps reading them.
  branches(projectId: string): string[] {
    return this.d.orchestrators
      .get(projectId)
      .sent.filter(followed)
      .map(({ branch }) => branch)
  }

  // The pull request whose fix this Moly task's builder makes.
  fixedBy(projectId: string, molyTaskId: string): number | null {
    const group = this.d.orchestrators
      .get(projectId)
      .sent.find(({ fix }) => fix?.molyTaskId === molyTaskId)
    return group?.number ?? null
  }

  // After a restart a fix's builder cut short by the quit carries on; one that is gone or no longer
  // at work leaves the pull request with the author, so it never waits for a fix nobody makes.
  async recover(projectId: string): Promise<void> {
    const state = this.d.state()
    for (const { number, fix } of this.d.orchestrators.get(projectId).sent) {
      if (!fix) continue
      const builderId = state.tasks.find(({ id }) => id === fix.molyTaskId)?.builderSessionId
      const builder = state.sessions.find(({ id }) => id === builderId)
      try {
        if (builder?.quitWork) await this.d.sessions.resumeQuitWork(builder.id)
        else if (!builderIsAlive(state, builderId))
          this.stopped(projectId, number, 'failed', t('orchestrator.sentPull.fixStuck'))
      } catch (error) {
        this.stopped(projectId, number, 'failed', messageOf(error))
      }
    }
  }

  // Moves each followed pull request on from the last read of the open ones. Gives back whether
  // any moved.
  async follow(projectId: string, open: readonly PullRequest[]): Promise<boolean> {
    let moved = false
    for (const group of this.d.orchestrators.get(projectId).sent.filter(followed)) {
      const found = open.find(({ number }) => number === group.number)
      // Remarks handed over that were resolved since count no longer, so new ones send it back.
      if (found && found.unresolved < group.remarks)
        this.d.orchestrators.dispatch(projectId, {
          type: 'group-remarks-resolved',
          number: group.number,
          remarks: found.unresolved,
          at: new Date().toISOString()
        })
      const next = sentNext(
        sentGroupOf(this.d.orchestrators.get(projectId), group.number),
        found,
        new Date()
      )
      if (next.kind === 'wait') continue
      try {
        if (await this.step(projectId, group, next)) moved = true
      } catch (error) {
        this.stopped(projectId, group.number, 'failed', messageOf(error))
        moved = true
      }
    }
    return moved
  }

  // Merges on GitHub, on the author's word, once its checks passed on the commit Moly follows.
  async merge(projectId: string, number: number, open: readonly PullRequest[]): Promise<void> {
    const group = sentGroupOf(this.d.orchestrators.get(projectId), number)
    const refusal = mergeRefusal(
      group,
      open.find((pull) => pull.number === number),
      new Date()
    )
    if (refusal) throw new Error(refusal)
    await (await this.gh(projectId)).merge(number, group.head)
    await this.merged(projectId, group)
  }

  // The author says which task's builder fixes what the pull request needs.
  async assignFix(
    projectId: string,
    number: number,
    taskId: string,
    open: readonly PullRequest[]
  ): Promise<void> {
    const group = sentGroupOf(this.d.orchestrators.get(projectId), number)
    if (!followed(group))
      throw new CommandRefusal(tEnglish('orchestrator.sentPull.refused.notFollowed', { number }))
    if (group.fix)
      throw new CommandRefusal(tEnglish('orchestrator.sentPull.refused.fixing', { number }))
    if (!group.taskIds.includes(taskId))
      throw new Error(tEnglish('errors.orchestrator.notSent', { id: taskId, number }))
    const found = open.find((pull) => pull.number === number)
    // Every remark still open goes to the builder the author named.
    const next = found ? pullNext({ ...group, remarks: 0 }, found, new Date()) : null
    if (next?.kind !== 'fix')
      throw new CommandRefusal(tEnglish('orchestrator.sentPull.refused.nothingToFix', { number }))
    await this.startFix(projectId, group, taskId, next.fixes)
  }

  // The fix's builder ended its turn: its commits go onto the pull request's branch on GitHub, and
  // its worktree goes; a builder that stopped, or made no commit, leaves it with the author.
  // failure says why the fix's builder stopped; null when its turn ended well.
  async fixTurnEnded(projectId: string, number: number, failure: string | null): Promise<void> {
    const group = sentGroupOf(this.d.orchestrators.get(projectId), number)
    const { fix } = group
    if (!fix) return
    if (failure !== null) return this.stopped(projectId, number, 'failed', failure)
    const state = this.d.state()
    const molyTask = state.tasks.find(({ id }) => id === fix.molyTaskId)
    if (!molyTask)
      return this.stopped(projectId, number, 'failed', t('orchestrator.sentPull.fixGone'))
    try {
      const { repoPath } = byId(state.projects, projectId, 'project')
      const env = await this.d.gitEnv(projectId)
      const tip = await tipToPush(repoPath, molyTask.branch, env)
      if (tip === fix.from)
        return this.stopped(projectId, number, 'failed', t('orchestrator.sentPull.noFix'))
      // Only forward: a branch someone else pushed to meanwhile refuses it.
      await pushCommit(repoPath, tip, group.branch, env)
      this.d.orchestrators.dispatch(projectId, {
        type: 'group-pushed',
        number,
        head: tip,
        at: new Date().toISOString()
      })
      this.d.readPulls(projectId)
      await this.removeFixer(projectId, fix.molyTaskId)
    } catch (error) {
      this.stopped(projectId, number, 'failed', messageOf(error))
    }
  }

  // Runs one step; gives back whether the pull request moved.
  private async step(
    projectId: string,
    group: SentGroup,
    next: Exclude<SentNext, { kind: 'wait' }>
  ): Promise<boolean> {
    const { number } = group
    switch (next.kind) {
      case 'passed':
        this.d.orchestrators.dispatch(projectId, {
          type: 'group-checks-passed',
          number,
          at: new Date().toISOString()
        })
        return true
      case 'pushed':
        this.d.orchestrators.dispatch(projectId, {
          type: 'group-pushed',
          number,
          head: next.head,
          at: new Date().toISOString()
        })
        return true
      case 'fix':
        await this.failed(projectId, group, next.fixes, next.remarks)
        return true
      case 'gone': {
        const state = await (await this.gh(projectId)).state(number)
        if (state === 'OPEN') return false
        if (state === 'MERGED') await this.merged(projectId, group)
        else {
          if (group.fix) await this.removeFixer(projectId, group.fix.molyTaskId)
          this.stopped(projectId, number, 'closed')
        }
        return true
      }
    }
  }

  private async failed(
    projectId: string,
    group: SentGroup,
    fixes: PullFix[],
    remarks: number
  ): Promise<void> {
    const { number } = group
    if (group.failedRounds >= MAX_FAILED_ROUNDS) return this.stopped(projectId, number, 'rounds')
    const state = this.d.orchestrators.get(projectId)
    const { repoPath } = byId(this.d.state().projects, projectId, 'project')
    const env = await this.d.gitEnv(projectId)
    const tasks = []
    for (const id of group.taskIds) {
      const { merge } = findTask(state, id)
      tasks.push({ id, files: merge ? await mergeFiles(repoPath, merge, env) : [] })
    }
    // GitHub's logs are read only where they can tell one task from another.
    const failure =
      tasks.length > 1 && fixes.every((fix) => fix === 'checks')
        ? await (await this.gh(projectId)).failures(group.head)
        : ''
    const taskId = blamedTask(tasks, fixes, failure)
    this.d.orchestrators.dispatch(projectId, {
      type: 'group-failed',
      number,
      fixes,
      remarks,
      forTask: taskId,
      at: new Date().toISOString()
    })
    if (taskId !== null) await this.startFix(projectId, group, taskId, fixes)
  }

  // A builder for the task's work, in a worktree of the pull request as it is on GitHub.
  private async startFix(
    projectId: string,
    group: SentGroup,
    taskId: string,
    fixes: readonly PullFix[]
  ): Promise<void> {
    const { repoPath } = byId(this.d.state().projects, projectId, 'project')
    // Its head may be a commit someone else pushed, which this Mac does not have yet.
    await fetchTarget(repoPath, group.branch, await this.d.gitEnv(projectId))
    const task = findTask(this.d.orchestrators.get(projectId), taskId)
    const { agent, options } = this.d.fixBuilder(projectId, taskId)
    const created = await this.d.sessions.createTask(
      { projectId, title: task.title, agent, orchestrated: true, startAt: group.head },
      options
    )
    this.d.orchestrators.dispatch(projectId, {
      type: 'group-fix-started',
      number: group.number,
      forTask: taskId,
      molyTaskId: created.task.id,
      from: group.head,
      at: new Date().toISOString()
    })
    try {
      await this.d.sessions.sendPrompt(created.session.id, sentFixPrompt(group, task, fixes))
    } catch (error) {
      // No builder at work, so the pull request waits for the author, not for a fix.
      this.stopped(projectId, group.number, 'failed', messageOf(error))
      await this.removeFixer(projectId, created.task.id)
      throw error
    }
  }

  // GitHub merged it: main on this Mac follows GitHub's, never forced, and the ready-to-send branch
  // keeps only the tasks GitHub's main does not have yet, sent in another pull request or not.
  private async merged(projectId: string, group: SentGroup): Promise<void> {
    const { repoPath } = byId(this.d.state().projects, projectId, 'project')
    const env = await this.d.gitEnv(projectId)
    const { number, target, fix } = group
    // A fix still being made when GitHub merged is of no use any more.
    if (fix) await this.removeFixer(projectId, fix.molyTaskId)
    const { fetched, behind } = await catchUpTarget(repoPath, target, env)
    this.d.orchestrators.dispatch(projectId, {
      type: 'group-merged',
      number,
      inProject: behind === null,
      at: new Date().toISOString()
    })
    if (behind !== null)
      this.d.report(t('orchestrator.sentPull.behind', { number, target, reason: behind }))
    if (fetched === null) return
    const state = this.d.orchestrators.get(projectId)
    const waiting = onReadyBranch(state).map(({ id, merge }) => ({
      id,
      branch: merge.branch,
      tip: merge.tip
    }))
    try {
      const rebuilt = await rebuildReady(repoPath, fetched, waiting, env)
      if ('conflict' in rebuilt) {
        const { title } = findTask(state, rebuilt.conflict)
        this.d.report(t('orchestrator.sentPull.readyKept', { title, target }))
      } else if (rebuilt.merges.length > 0)
        this.d.orchestrators.dispatch(projectId, {
          type: 'ready-rebuilt',
          merges: rebuilt.merges,
          at: new Date().toISOString()
        })
    } catch (error) {
      this.d.report(t('orchestrator.sentPull.readyFailed', { reason: gitFailureReason(error) }))
    }
  }

  // Removes a fix's worktree and branch; a builder still at work keeps them, and that is said.
  private async removeFixer(projectId: string, molyTaskId: string): Promise<void> {
    const state = this.d.state()
    const molyTask = state.tasks.find(({ id }) => id === molyTaskId)
    if (!molyTask) return
    const { repoPath } = byId(state.projects, projectId, 'project')
    let lock: ReturnType<SentPullsDeps['sessions']['lockTask']> | null = null
    try {
      lock = this.d.sessions.lockTask(molyTask.id, 'orchestrator.acceptLocked')
      const env = await this.d.gitEnv(projectId)
      await lock.stopAdapters()
      await removeWorktreeAndBranch(
        repoPath,
        molyTask,
        await branchTip(repoPath, molyTask.branch, env),
        env
      )
      await lock.forget()
    } catch (error) {
      this.d.report(t('orchestrator.sentPull.cleanupFailed', { message: messageOf(error) }))
    } finally {
      lock?.unlock()
    }
  }

  private stopped(projectId: string, number: number, reason: SentEnd, detail?: string): void {
    this.d.orchestrators.dispatch(projectId, {
      type: 'group-stopped',
      number,
      reason,
      ...(detail === undefined ? {} : { detail }),
      at: new Date().toISOString()
    })
  }

  private async gh(projectId: string): Promise<PullRequestGh> {
    const gh = await this.d.pullRequests(projectId)
    if (!gh) throw new Error(tEnglish('orchestrator.pull.noGithub'))
    return gh
  }
}
