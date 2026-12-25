import { existsSync } from 'node:fs'
import { byId } from '../../../shared/by-id'
import { messageOf } from '../../../shared/errors'
import { unchangedMode } from '../../../shared/orchestrator/merging'
import { onPull, pullNext, waitsOnPull, type PullNext } from '../../../shared/orchestrator/pulls'
import { READY_BRANCH, taskLanding } from '../../../shared/orchestrator/landing'
import { sendRefusal } from '../../../shared/orchestrator/full-run'
import type {
  MergedBy,
  OrchestratorTask,
  PullStop,
  TaskMerge,
  TaskPull
} from '../../../shared/orchestrator/state'
import type { UnchangedMode } from '../../../shared/orchestrator/merging'
import { defaultBranchOf } from '../../finish/merge-policy'
import { branchTip, gitFailureReason } from '../../git'
import {
  deleteBranch,
  mergeIntoFolder,
  mergeIntoReady,
  readAcceptFacts,
  readUnchangedWork,
  readyStart,
  isAncestor,
  updateFrom,
  type FolderMerge,
  type ReadyStart,
  type TargetUpdate
} from '../local-merge'
import { catchUpTarget, fetchTarget, pushBranch, type PullRequestGh } from '../pull-request'
import { acceptRefusal, noChangeReason, nothingToMerge, pullFixPrompt } from '../flow'
import { conflictPrompt } from './merge-prompt'
import type { TaskLock } from '../../agents/session-manager'
import type { Task } from '../../../shared/types'
import { findTask } from '../views'
import { t, tEnglish } from '../../../renderer/src/strings/t'
import { lastAgentSaid, tellWork } from './conversation'
import { removeTask, removeUnchangedWorktree } from './worktree'
import { stamp } from './time'
import { checkRemarksFixed, moveTicket, recordedCost } from './ticket-move'
import type { MergeAcceptHost } from './pipeline-host'
import type { MergeOutcome, MergeTarget } from './pipeline-types'

export class MergeAccept {
  constructor(private readonly host: MergeAcceptHost) {}

  unchangedMode(projectId: string, task: OrchestratorTask): UnchangedMode {
    const goal = byId(this.host.d.orchestrators.get(projectId).goals, task.goalId, 'goal')
    const molyTask = this.host.d.state().tasks.find(({ id }) => id === task.molyTaskId)
    const worktreeGone = molyTask !== undefined && !existsSync(molyTask.worktreePath)
    return unchangedMode(goal.source, task, worktreeGone)
  }

  // A ready task whose branch has no commits beyond main and what its dependencies merged needed
  // no code change; closed, it is recorded done once its worktree is removed, and a refused removal
  // throws WorktreeKept with the task left in Ready. Gives back whether the task had nothing to merge.
  async settleUnchanged(projectId: string, taskId: string, mode: UnchangedMode): Promise<boolean> {
    const orchestrator = this.host.d.orchestrators.get(projectId)
    const task = findTask(orchestrator, taskId)
    const state = this.host.d.state()
    const molyTask = state.tasks.find(({ id }) => id === task.molyTaskId)
    if (!molyTask) return false
    const { repoPath } = byId(state.projects, projectId, 'project')
    const env = await this.host.d.gitEnv(projectId)
    const work = (): ReturnType<typeof readUnchangedWork> =>
      readUnchangedWork(repoPath, molyTask, task, orchestrator.tasks, env)
    // Read before locking, so a ready task with work to merge is never locked; again once locked,
    // so a commit that landed in between keeps the task.
    if (!nothingToMerge(await work())) return false
    if (mode === 'ask') {
      this.host.d.orchestrators.dispatch(projectId, {
        type: 'task-no-change-found',
        taskId,
        reason: noChangeReason(lastAgentSaid(this.host.d, molyTask.builderSessionId)),
        at: stamp()
      })
      return true
    }
    const lock = this.host.d.sessions.lockTask(molyTask.id, 'orchestrator.acceptLocked')
    try {
      const locked = await work()
      if (!nothingToMerge(locked)) return false
      await removeUnchangedWorktree(lock, { repoPath, molyTask, env, title: task.title })
      // Reads the task's sessions for its cost and remarks, so they are forgotten after. Its branch
      // has no new commits, so it is recorded before the branch goes: one left behind loses nothing.
      await this.merged(projectId, taskId, { noChange: true }, molyTask.builderSessionId)
      await deleteBranch(repoPath, molyTask.branch, locked.tip, env).catch((error: unknown) =>
        tellWork(
          this.host.d,
          projectId,
          t('orchestrator.noChangeBranchLeft', {
            title: task.title,
            branch: molyTask.branch,
            reason: messageOf(error)
          })
        )
      )
      await lock.forget()
      return true
    } finally {
      lock.unlock()
    }
  }

  // The author's Close as done on a task found with nothing to merge. A commit that landed since
  // sends it through its checks instead, as after its builder's fix.
  async closeFound(projectId: string, taskId: string): Promise<void> {
    if (await this.host.settleUnchanged(projectId, taskId, 'close')) return
    this.host.backToFixing(projectId, taskId)
    void this.host.advance(projectId, taskId, 'resume')
  }

  // One task where accepted work goes (see landingOf): main on this Mac without GitHub; with GitHub
  // the ready-to-send branch, or a pull request of its own. A merge on this Mac records the target's
  // commit before it so it can be undone; a conflict sends the task back to its builder to merge
  // the target in.
  async merge(
    projectId: string,
    taskId: string,
    by: MergedBy,
    setAside = false
  ): Promise<MergeOutcome> {
    const task = findTask(this.host.d.orchestrators.get(projectId), taskId)
    const state = this.host.d.state()
    const molyTask = state.tasks.find(({ id }) => id === task.molyTaskId)
    if (!molyTask) throw new Error(t('orchestrator.acceptRefused.notReady'))
    const { repoPath } = byId(state.projects, projectId, 'project')
    const env = await this.host.d.gitEnv(projectId)
    const main = defaultBranchOf(molyTask.baseRef)
    const gh = await this.host.d.pullRequests(projectId)
    const { sendEachTask } = this.host.d.orchestrators.get(projectId).settings
    const landing = taskLanding({ github: gh !== null, sendEachTask }, task)
    if (gh && landing === 'pull') {
      await this.openPull(projectId, task, molyTask, { repoPath, target: main, env, by, gh })
      return { kind: 'pull' }
    }
    const lock = this.host.d.sessions.lockTask(molyTask.id, 'orchestrator.acceptLocked')
    try {
      const start = landing === 'ready' ? await this.fetchReadyStart(repoPath, main, env) : null
      const target = start ? READY_BRANCH : main
      const facts = await readAcceptFacts(repoPath, molyTask, target, env, start?.commit)
      const refusal = acceptRefusal(facts, landing)
      if (refusal) throw new Error(refusal)
      const takeIn = async (commit: string): Promise<MergeOutcome> => {
        const into = { target: start?.name ?? main, commit }
        const kind = await this.takeIn(projectId, taskId, molyTask, lock, by, into)
        if (kind === 'conflict' && setAside)
          tellWork(
            this.host.d,
            projectId,
            t('orchestrator.copiesAside.conflict', { title: task.title, target: main })
          )
        return { kind }
      }
      // A green result counts only for the target it was tested on.
      if (!(await isAncestor(repoPath, facts.targetTip, facts.tip, env)))
        return takeIn(facts.targetTip)
      const readyCommit = start && (await mergeIntoReady(repoPath, molyTask.branch, start, env))
      const merged: FolderMerge = start
        ? readyCommit
          ? { kind: 'merged', commit: readyCommit, setAsideIn: null }
          : { kind: 'conflict' }
        : await mergeIntoFolder(
            repoPath,
            molyTask.branch,
            main,
            env,
            (message) => this.host.d.report(message),
            setAside ? new Date() : undefined
          )
      if (merged.kind === 'in-the-way') return merged
      // Main moved since it was read, so the task takes in where it is now.
      if (merged.kind === 'conflict')
        return takeIn(start?.commit ?? (await branchTip(repoPath, main, env)))
      await this.merged(
        projectId,
        taskId,
        {
          merge: {
            branch: molyTask.branch,
            target,
            before: facts.targetTip,
            commit: merged.commit,
            tip: facts.tip,
            by
          }
        },
        molyTask.builderSessionId
      )
      if (merged.setAsideIn)
        tellWork(
          this.host.d,
          projectId,
          t('orchestrator.copiesAside.done', { title: task.title, path: merged.setAsideIn })
        )
      await removeTask(lock, { repoPath, molyTask, tip: facts.tip, env }, (message) =>
        t('orchestrator.cleanupFailed', { target, message })
      )
      return { kind: 'merged' }
    } finally {
      lock.unlock()
    }
  }

  // Takes the target into the task's branch, under its lock. Clean, its tests run again before it
  // merges, holding no build slot, and an Accept by the author merges once they pass; a conflict
  // goes to its builder to resolve.
  async takeIn(
    projectId: string,
    taskId: string,
    molyTask: Task,
    lock: TaskLock,
    by: MergedBy,
    into: MergeTarget
  ): Promise<'updating' | 'conflict'> {
    const update = await updateFrom(
      molyTask.worktreePath,
      into.commit,
      await this.host.d.gitEnv(projectId)
    )
    if (update.kind === 'conflict') {
      // Unlocked first, so the builder can take the prompt.
      lock.unlock()
      await this.conflicted(projectId, taskId, into, update)
      return 'conflict'
    }
    const at = stamp()
    if (by === 'author')
      this.host.d.orchestrators.dispatch(projectId, { type: 'task-accept-asked', taskId, at })
    this.host.d.orchestrators.dispatch(projectId, {
      type: 'task-updated-for-merge',
      taskId,
      target: into.target,
      at
    })
    lock.unlock()
    this.host.test(projectId, taskId)
    return 'updating'
  }

  // A failed merge try; out of tries, the task waits for the author instead of its builder.
  async conflicted(
    projectId: string,
    taskId: string,
    into: MergeTarget,
    update: Extract<TargetUpdate, { kind: 'conflict' }>
  ): Promise<void> {
    this.host.d.orchestrators.dispatch(projectId, {
      type: 'task-merge-conflict',
      taskId,
      ...into,
      at: stamp()
    })
    const task = findTask(this.host.d.orchestrators.get(projectId), taskId)
    if (task.status === 'stuck') return
    await this.host.carryOn(projectId, task, conflictPrompt(into.target, update))
  }

  // Where the task joins the ready-to-send branch, read against GitHub's main as it is now.
  async fetchReadyStart(
    repoPath: string,
    main: string,
    env: NodeJS.ProcessEnv
  ): Promise<ReadyStart> {
    try {
      await fetchTarget(repoPath, main, env)
    } catch (error) {
      throw new Error(
        t('orchestrator.acceptRefused.githubUnread', { reason: gitFailureReason(error) }),
        { cause: error }
      )
    }
    return readyStart(repoPath, main, env)
  }

  // Pushes the task and opens its pull request, or takes the one already open for its branch; it
  // merges once GitHub's checks pass.
  async openPull(
    projectId: string,
    task: OrchestratorTask,
    molyTask: Task,
    o: {
      repoPath: string
      target: string
      env: NodeJS.ProcessEnv
      by: MergedBy
      gh: PullRequestGh
    }
  ): Promise<void> {
    const { repoPath, target, env, by, gh } = o
    const { branch } = molyTask
    const facts = await readAcceptFacts(repoPath, molyTask, target, env)
    const refusal =
      acceptRefusal(facts, 'pull') ??
      sendRefusal(
        this.host.d.orchestrators.get(projectId),
        task,
        (await this.host.mainTip(projectId)).commit
      )
    if (refusal) throw new Error(refusal)
    const head = await pushBranch(repoPath, branch, env)
    const repository = this.host.ctx.pulls.repositories[projectId]
    const open =
      (repository?.kind === 'read' &&
        repository.pulls.find((pull) => pull.branch === branch && pull.base === target)) ||
      (await gh.open({ branch, target, title: task.title, body: task.outcome }))
    const at = stamp()
    this.host.d.orchestrators.dispatch(projectId, {
      type: 'task-pull-opened',
      taskId: task.id,
      pull: { number: open.number, url: open.url, target, head, pushedAt: at, remarks: 0, by },
      at
    })
    this.host.d.readPulls(projectId)
  }

  // Runs inside a turn. Gives back whether the task moved on.
  async followPull(projectId: string, taskId: string): Promise<boolean> {
    const task = findTask(this.host.d.orchestrators.get(projectId), taskId)
    const { pull } = task
    const repository = this.host.ctx.pulls.repositories[projectId]
    if (!pull || !waitsOnPull(task) || repository?.kind !== 'read') return false
    const found = repository.pulls.find(({ number }) => number === pull.number)
    // Remarks handed over that were resolved since count no longer, so new ones send it back.
    const remarks = Math.min(pull.remarks, found?.unresolved ?? pull.remarks)
    if (remarks < pull.remarks)
      this.host.d.orchestrators.dispatch(projectId, {
        type: 'task-pull-remarks-resolved',
        taskId,
        remarks,
        at: stamp()
      })
    const next = pullNext({ ...pull, remarks }, found, new Date())
    const stopped = (reason: PullStop, detail?: string): void =>
      this.pullStopped(projectId, taskId, { number: pull.number, reason, detail })
    if (next.kind === 'wait') return false
    if (next.kind === 'fix') {
      await this.pullFailed(projectId, task, pull, next)
      return true
    }
    if (next.kind === 'review' || next.kind === 'pushed') {
      stopped(next.kind)
      return true
    }
    try {
      const gh = await this.host.d.pullRequests(projectId)
      if (!gh) throw new Error(t('orchestrator.pull.noGithub'))
      if (next.kind === 'merge') await gh.merge(pull.number, pull.head)
      else {
        // Gone from the open pull requests: merged or closed on GitHub, or not read yet.
        const state = await gh.state(pull.number)
        if (state === 'OPEN') return false
        if (state === 'CLOSED') {
          stopped('closed')
          return true
        }
      }
      await this.pullMerged(projectId, taskId, pull)
    } catch (error) {
      stopped('failed', messageOf(error))
    }
    return true
  }

  async pullFailed(
    projectId: string,
    task: OrchestratorTask,
    pull: TaskPull,
    next: Extract<PullNext, { kind: 'fix' }>
  ): Promise<void> {
    this.host.d.orchestrators.dispatch(projectId, {
      type: 'task-pull-failed',
      taskId: task.id,
      fixes: next.fixes,
      remarks: next.remarks,
      at: stamp()
    })
    const after = findTask(this.host.d.orchestrators.get(projectId), task.id)
    const prompt = pullFixPrompt(pull, next.fixes)
    if (after.status !== 'stuck') return this.host.carryOn(projectId, after, prompt)
    const builder = this.host.builderOf(after)
    if (builder)
      this.host.notice(
        builder.sessionId,
        t('orchestrator.pull.roundsFailed', {
          count: after.check?.failedRounds ?? 0,
          prompt
        })
      )
  }

  pullStopped(
    projectId: string,
    taskId: string,
    { number, reason, detail }: { number: number; reason: PullStop; detail?: string | undefined }
  ): void {
    this.host.d.orchestrators.dispatch(projectId, {
      type: 'task-pull-stopped',
      taskId,
      number,
      reason,
      ...(detail === undefined ? {} : { detail }),
      at: stamp()
    })
  }

  // Fixes that passed the tests wait to be pushed only while the author was asked about them.
  fixesToPush(projectId: string, taskId: string): TaskPull | undefined {
    const task = findTask(this.host.d.orchestrators.get(projectId), taskId)
    return onPull(task, 'tests') && !this.host.ctx.testing.has(taskId) ? task.pull : undefined
  }

  async pushFixes(projectId: string, taskId: string, number: number): Promise<void> {
    const task = findTask(this.host.d.orchestrators.get(projectId), taskId)
    const molyTask = this.host.d.state().tasks.find(({ id }) => id === task.molyTaskId)
    if (!molyTask) return
    try {
      const { repoPath } = byId(this.host.d.state().projects, projectId, 'project')
      const head = await pushBranch(repoPath, molyTask.branch, await this.host.d.gitEnv(projectId))
      this.host.d.orchestrators.dispatch(projectId, {
        type: 'task-pull-pushed',
        taskId,
        head,
        at: stamp()
      })
      this.host.d.readPulls(projectId)
    } catch (error) {
      this.pullStopped(projectId, taskId, { number, reason: 'failed', detail: messageOf(error) })
    }
  }

  // GitHub merged the pull request: the target here catches up with it, then the task is in main
  // and its worktree goes. Rejects only while the task is not recorded as merged yet.
  async pullMerged(projectId: string, taskId: string, pull: TaskPull): Promise<void> {
    const { title, molyTaskId } = findTask(this.host.d.orchestrators.get(projectId), taskId)
    const state = this.host.d.state()
    const molyTask = state.tasks.find(({ id }) => id === molyTaskId)
    const { repoPath } = byId(state.projects, projectId, 'project')
    const env = await this.host.d.gitEnv(projectId)
    const { behind } = await catchUpTarget(repoPath, pull.target, env)
    if (behind !== null)
      this.host.d.report(
        t('orchestrator.pull.behind', { title, target: pull.target, reason: behind })
      )
    await this.merged(projectId, taskId, { pull }, molyTask?.builderSessionId)
    if (!molyTask) return
    const lock = this.host.d.sessions.lockTask(molyTask.id, 'orchestrator.acceptLocked')
    try {
      await removeTask(lock, { repoPath, molyTask, tip: pull.head, env }, (message) =>
        t('orchestrator.cleanupFailed', { target: pull.target, message })
      )
    } catch (error) {
      this.host.d.report(messageOf(error))
    } finally {
      lock.unlock()
    }
  }

  // Records the merge, or a task done with nothing to merge, moves its ticket on, finishes goals
  // now all in main and updates the tasks built on it.
  async merged(
    projectId: string,
    taskId: string,
    record: { merge: TaskMerge } | { pull: TaskPull } | { noChange: true },
    builderId: string | undefined
  ): Promise<void> {
    const { molyTaskId, noChangeFound } = findTask(this.host.d.orchestrators.get(projectId), taskId)
    // Read before the step moves on, which drops what the author closed the task on.
    const closedUnchanged =
      'noChange' in record && noChangeFound
        ? tEnglish('orchestrator.linear.comment.closedUnchanged', { reason: noChangeFound.reason })
        : undefined
    this.host.d.orchestrators.dispatch(projectId, {
      type: 'task-step-reached',
      taskId,
      step: 'merged',
      ...record,
      checkRemarksFixed: checkRemarksFixed(this.host.d, builderId),
      ...recordedCost(this.host.d, molyTaskId),
      at: stamp()
    })
    moveTicket(this.host.d, this.host.ctx, projectId, taskId, 'merged', closedUnchanged)
    this.host.goals.finishGoals(projectId)
    await this.host.retestDependents(projectId, taskId)
  }

  // Runs inside a turn. The whole suite starts on main's tip when a run is due and the Mac has room
  // for it; before work goes to GitHub, it is due for the tip that work would be sent onto. Git is
  // read only once a run is wanted. Gives what on this Mac holds a due run back, if anything.
}
