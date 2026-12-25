import { byId } from '../../../shared/by-id'
import { messageOf } from '../../../shared/errors'
import {
  checkingNext,
  checksProgress,
  nextRound,
  retestAfterMerge,
  type CheckingTrigger
} from '../../../shared/orchestrator/checking'
import type { OrchestratorTask } from '../../../shared/orchestrator/state'
import type { WorkRecheck } from '../../../shared/types'
import { workFlow } from '../../../shared/work-flow'
import { defaultBranchOf } from '../../finish/merge-policy'
import { git } from '../../git'
import { readResolution, undoStoppedMerge, updateFrom } from '../local-merge'
import { conflictPrompt } from './merge-prompt'
import { checksUnattended } from '../../work/fresh-checks'
import { onlyTests } from '../../work/test-files'
import { findTask } from '../views'
import { t, tEnglish } from '../../../renderer/src/strings/t'
import { stamp } from './time'
import type { TurnAdvanceHost } from './pipeline-host'
import type { MergeTarget } from './pipeline-types'
import type { TestingRunner } from './testing-runner'
import type { MergeAccept } from './merge-accept'

export class TurnAdvance {
  constructor(
    private readonly host: TurnAdvanceHost,
    private readonly testing: TestingRunner,
    private readonly mergeAccept: MergeAccept
  ) {}

  private builderHasFlow(builderId: string): boolean {
    const builder = this.host.d.state().sessions.find(({ id }) => id === builderId)
    return Boolean(builder && workFlow(builder))
  }

  async built(projectId: string, taskId: string, builderId: string): Promise<void> {
    const task = findTask(this.host.d.orchestrators.get(projectId), taskId)
    if (!this.builderHasFlow(builderId)) {
      this.host.test(projectId, taskId)
      return
    }
    if (task.handedOver) {
      // The author may stop the task while git is read.
      const holds = (): boolean => {
        const now = this.host.d.orchestrators.get(projectId).tasks.find(({ id }) => id === taskId)
        return now?.status === 'running' && now.step === 'building'
      }
      let changed: string[]
      try {
        const molyTask = byId(this.host.d.state().tasks, task.molyTaskId ?? '', 'task')
        changed = await this.testing.changedFiles(projectId, taskId, molyTask)
      } catch (error) {
        if (this.host.leaving() || !holds()) return
        this.host.stuckOn(projectId, taskId, error)
        this.host.notice(builderId, t('orchestrator.changesNotRead', { message: messageOf(error) }))
        return
      }
      if (!holds()) return
      if (changed.length === 0) {
        this.host.test(projectId, taskId)
        return
      }
    }
    this.host.d.orchestrators.dispatch(projectId, {
      type: 'task-checking',
      taskId,
      phase: 'checks',
      at: stamp()
    })
    // In the task's order, so a checker's turn end never finds a check that is still starting.
    await this.inOrder(taskId, async () => {
      await this.startChecks(
        projectId,
        findTask(this.host.d.orchestrators.get(projectId), taskId),
        builderId
      )
      // Its turn just ended, so what is left to wait for is its checkers.
      await this.advanceNow(projectId, taskId, 'checker')
    })
  }

  async startChecks(
    projectId: string,
    task: OrchestratorTask,
    builderId: string,
    recheck?: WorkRecheck | 'full'
  ): Promise<void> {
    const molyTask = byId(this.host.d.state().tasks, task.molyTaskId ?? '', 'task')
    await this.host.d.checks.built(
      builderId,
      {
        ...this.checkedWork(projectId, task),
        changesOnlyTests: async () =>
          onlyTests(await this.testing.changedFiles(projectId, task.id, molyTask))
      },
      recheck
    )
  }

  // The work item the task's checks are opened under.
  checkedWork(projectId: string, task: OrchestratorTask): { title: string; ticket?: string } {
    const goal = this.host.d.orchestrators.get(projectId).goals.find(({ id }) => id === task.goalId)
    return {
      title: task.title,
      ...(goal?.source.kind === 'ticket' ? { ticket: goal.source.ticket.id } : {})
    }
  }

  advance(projectId: string, taskId: string, trigger: CheckingTrigger): Promise<void> {
    return this.inOrder(taskId, () => this.advanceNow(projectId, taskId, trigger))
  }

  // Never rejects: what goes wrong is reported, and the task is stuck where it cannot go on.
  inOrder(taskId: string, work: () => Promise<void>): Promise<void> {
    const next = (this.host.ctx.advancing.get(taskId) ?? Promise.resolve())
      .then(work)
      .catch((error: unknown) => this.host.d.report(messageOf(error)))
    this.host.ctx.advancing.set(taskId, next)
    void next.finally(() => {
      if (this.host.ctx.advancing.get(taskId) === next) this.host.ctx.advancing.delete(taskId)
    })
    return next
  }

  async advanceNow(projectId: string, taskId: string, trigger: CheckingTrigger): Promise<void> {
    const checking = (): OrchestratorTask | undefined => {
      const task = this.host.d.orchestrators.get(projectId).tasks.find(({ id }) => id === taskId)
      return task?.step === 'checking' && task.status === 'running' && task.check ? task : undefined
    }
    const task = checking()
    const builder = task && this.host.builderOf(task)
    if (!task?.check || !builder) return
    const { resolving } = task.check
    if (resolving) {
      if (trigger !== 'checker' && !this.host.builderBusy(builder.sessionId, trigger))
        await this.afterConflict(projectId, task, builder.sessionId, resolving)
      return
    }
    const next = (on: CheckingTrigger): ReturnType<typeof checkingNext> | null => {
      const current = checking()?.check
      if (!current) return null
      const { sessions } = this.host.d.state()
      const session = sessions.find(({ id }) => id === builder.sessionId)
      return checkingNext({
        phase: current.phase,
        fixingTests: current.fixingTests === true,
        trigger: on,
        checks: checksProgress(session?.work?.items ?? []),
        unattended: session ? checksUnattended(session, this.host.d.state()) : false,
        builderBusy: this.host.builderBusy(builder.sessionId, on)
      })
    }
    let step = next(trigger)
    if (step === 'start-checks') {
      if (task.check.phase !== 'checks')
        this.host.d.orchestrators.dispatch(projectId, {
          type: 'task-checking',
          taskId,
          phase: 'checks',
          at: stamp()
        })
      await this.startChecks(projectId, task, builder.sessionId)
      // Checks that are all in already leave nothing to wait for.
      step = next('checker')
    }
    if (step === 'retest-fix') this.host.d.checks.testsFixed(builder.sessionId)
    if (step === 'run-tests') {
      const reopened =
        task.check.phase !== 'tests' && (await this.afterChecks(projectId, task, builder.sessionId))
      if (!reopened) this.host.test(projectId, taskId)
    }
    if (step === 'retest-fix') this.host.test(projectId, taskId)
    if (step === 'stuck') this.checksStuck(projectId, taskId, builder.sessionId)
  }

  // The builder sent to resolve a conflict stopped. Left unresolved, the task takes the target in
  // again, a failed try when it still conflicts; resolved, the checks look at the resolution alone,
  // not at the target's own work, then the tests run.
  async afterConflict(
    projectId: string,
    task: OrchestratorTask,
    builderId: string,
    into: MergeTarget
  ): Promise<void> {
    let merge: string | null
    try {
      const { worktreePath: cwd } = byId(this.host.d.state().tasks, task.molyTaskId ?? '', 'task')
      const env = await this.host.d.gitEnv(projectId)
      let resolution = await readResolution(cwd, into.commit, env)
      if (!resolution.resolved) {
        await undoStoppedMerge(cwd, env)
        const update = await updateFrom(cwd, into.commit, env)
        if (update.kind === 'conflict')
          return await this.mergeAccept.conflicted(projectId, task.id, into, update)
        resolution = await readResolution(cwd, into.commit, env)
      }
      merge = resolution.resolved ? resolution.merge : null
    } catch (error) {
      this.host.stuckOn(projectId, task.id, error)
      this.host.d.report(
        t('orchestrator.continueFailed', { title: task.title, message: messageOf(error) })
      )
      return
    }
    if (!this.builderHasFlow(builderId)) return this.host.test(projectId, task.id)
    this.host.d.orchestrators.dispatch(projectId, {
      type: 'task-checking',
      taskId: task.id,
      phase: 'checks',
      at: stamp()
    })
    await this.host.d.checks.resolved(
      builderId,
      this.checkedWork(projectId, task),
      merge ? { commit: merge, remarks: [], merge: true } : { commit: into.commit, remarks: [] }
    )
    await this.advanceNow(projectId, task.id, 'checker')
  }

  // The checks are in: records the commit they covered, then opens the round after the builder's
  // fixes, as the setting says, or leaves the tests to run. A round that ran no checks leaves the
  // recorded commit be.
  async afterChecks(
    projectId: string,
    task: OrchestratorTask,
    builderId: string
  ): Promise<boolean> {
    const last = await this.host.d.checks.round(builderId)
    if (last.commit && last.commit !== task.check?.covered)
      this.host.d.orchestrators.dispatch(projectId, {
        type: 'task-checks-covered',
        taskId: task.id,
        commit: last.commit,
        at: stamp()
      })
    const round = nextRound({
      setting: this.host.d.orchestrators.get(projectId).settings.recheckAfterFixes,
      covered: last.commit,
      canRecheck: last.canRecheck,
      fixed: last.remarks.length > 0,
      rechecked: !!task.check?.rechecked
    })
    if (round.kind === 'tests') return false
    this.host.d.orchestrators.dispatch(projectId, {
      type: 'task-checks-reopened',
      taskId: task.id,
      at: stamp()
    })
    await this.startChecks(
      projectId,
      task,
      builderId,
      round.kind === 'changes' ? { commit: round.commit, remarks: last.remarks } : 'full'
    )
    return true
  }

  // The builder's reminders ran out with no answer: its item is stuck, so the task is the author's.
  checksStuck(projectId: string, taskId: string, builderId: string): void {
    const item = this.host.d
      .state()
      .sessions.find(({ id }) => id === builderId)
      ?.work?.items.findLast(({ state }) => state === 'stuck')
    this.host.d.orchestrators.dispatch(projectId, {
      type: 'task-stuck',
      taskId,
      kind: item ? (item.stuckKind ?? 'other') : 'check-could-not-run',
      reason: item?.stuckReason,
      at: stamp()
    })
    this.host.notice(builderId, t('orchestrator.checksStuck'))
    void this.host.slotFreed(projectId)
  }

  // At its own turn end the builder is busy only when another prompt waits to start its next turn.
  async retestDependents(projectId: string, mergedId: string): Promise<void> {
    // Main moved, which may be what a stuck task waits for.
    this.host.retryStuckSoon(projectId)
    const { merge } = findTask(this.host.d.orchestrators.get(projectId), mergedId)
    for (const task of retestAfterMerge(this.host.d.orchestrators.get(projectId), mergedId)) {
      try {
        const molyTask = byId(this.host.d.state().tasks, task.molyTaskId ?? '', 'task')
        const target = merge?.target ?? defaultBranchOf(molyTask.baseRef)
        const env = await this.host.d.gitEnv(projectId)
        const commit = (
          await git(
            molyTask.worktreePath,
            ['rev-parse', '--verify', `refs/heads/${target}^{commit}`],
            env
          )
        ).trim()
        const update = await updateFrom(molyTask.worktreePath, commit, env)
        this.host.d.orchestrators.dispatch(projectId, {
          type: 'task-updated-from-main',
          taskId: task.id,
          dependencyId: mergedId,
          conflict: update.kind === 'conflict',
          ...(update.kind === 'conflict' ? { resolving: { target, commit } } : {}),
          at: stamp()
        })
        if (update.kind === 'updated') this.host.test(projectId, task.id)
        else await this.host.carryOn(projectId, task, conflictPrompt(target, update))
      } catch (error) {
        this.host.stuckOn(projectId, task.id, error)
        this.host.d.report(
          t('orchestrator.continueFailed', { title: task.title, message: messageOf(error) })
        )
      }
    }
  }

  // A freed slot may be the one a task of another project waits for under the Mac's ceiling.
  async carryOn(
    projectId: string,
    task: OrchestratorTask,
    text = tEnglish('orchestrator.agent.carryOn')
  ): Promise<void> {
    try {
      const builder = this.host.builderOf(task)
      if (!builder) throw new Error(t('orchestrator.builderGone'))
      if (this.host.d.state().sessions.find(({ id }) => id === builder.sessionId)?.quitWork)
        await this.host.d.sessions.resumeQuitWork(builder.sessionId)
      await this.host.d.sessions.sendPrompt(builder.sessionId, text)
    } catch (error) {
      if (this.host.leaving()) return
      this.host.stuckOn(projectId, task.id, error, task.builder.agent)
      this.host.d.report(
        t('orchestrator.continueFailed', { title: task.title, message: messageOf(error) })
      )
    }
  }

  // Moly Lab is quitting: the sessions' quitSignal has aborted or this was disposed, in either
  // order. The sessions refuse every prompt and removal from then on. What was refused stays as it
  // is and is done again when the project is reconciled after the restart, so a failure of its own
  // shows up then.
}
