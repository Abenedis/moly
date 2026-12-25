import { duplicateOf } from '../../../shared/orchestrator/goal-identity'
import {
  finishedQueuedGoals,
  leftoverCandidates,
  lookupKeysToRead,
  subjectNamesWork,
  ticketIdsToRead
} from '../../../shared/orchestrator/finished-goals'
import {
  linearTickets,
  takeLimit,
  takenTicketIds,
  type LinearIssue,
  type LinearState
} from '../../../shared/orchestrator/linear-work'
import { tasksToStart, roomOnThisMac } from '../../../shared/orchestrator/queue'
import { defaultBranchOf } from '../../finish/merge-policy'
import { limitLines, limitsReached, type LimitReached } from '../../../shared/orchestrator/spend'
import { dayOf } from '../../../shared/day'
import { git, gitFailureReason, repoBaseRef } from '../../git'
import { splitLines } from '../../../shared/lines'
import { messageOf } from '../../../shared/errors'
import { linearTrouble } from '../linear-source'
import type { GoalDropReason, TaskName } from '../../../shared/orchestrator/state'
import type { HeavyKind } from '../../../shared/core-budget'
import { t } from '../../../renderer/src/strings/t'
import { findTask } from '../views'
import { sayOnceInConversation, workConversationId } from './conversation'
import type { PlanningService } from './planning-service'
import type { GoalsLifecycle } from './goals-lifecycle'
import type { MergeCycle } from './merge-cycle'
import type { WorkRuntime } from './host'
import { stamp } from './time'

const MAIN_HISTORY = 1000

export class QueueCycle {
  constructor(
    private readonly w: WorkRuntime,
    private readonly planning: PlanningService,
    private readonly goals: GoalsLifecycle,
    private readonly merge: MergeCycle
  ) {}

  async startQueued(projectId: string): Promise<void> {
    const board = this.w.d.orchestrators.get(projectId)
    if (board.setAside || board.readOnly) return
    const issues = await this.readLinear(projectId)
    const states = await this.readTicketStates(projectId)
    const inMain = await this.readInMain(projectId)
    return this.w.inTurn(async () => {
      if (this.w.ctx.disposed) return
      try {
        await this.removeLeftovers(projectId, states, inMain)
        await this.dropFinished(projectId, states, inMain)
        const reached = this.announceLimits(projectId)
        if (!reached.some(({ limit }) => limit === 'day')) {
          this.takeFromLinear(projectId, issues)
        }
        let hold = await this.w.continueHeld(projectId, reached)
        await this.merge.mergeReadyTasks(projectId)
        await this.planning.planWaiting(projectId, (sessionId) => sessionId === null)
        await this.w.takeOverHeld(projectId, reached)
        const runHold = await this.w.mainRunIfDue(projectId).catch((error: unknown) => {
          this.w.d.report(t('orchestrator.fullRun.notRun', { message: messageOf(error) }))
          return null
        })
        const room = roomOnThisMac(this.w.macLimit(), this.w.d.orchestrators.all())
        const starting = hold
          ? []
          : tasksToStart(
              this.w.d.orchestrators.get(projectId),
              room,
              this.w.d.heavyWork.autoCeiling(),
              reached
            )
        for (const task of starting) {
          const entry = await this.w.d.heavyWork.enter('task')
          if (!entry.admitted) {
            hold = entry.hold
            break
          }
          await this.w.start(projectId, task)
        }
        if (hold) this.w.retryWhenRoom(projectId, 'task')
        else if (runHold) this.w.retryWhenRoom(projectId, 'batchRun')
        this.w.reportMachineHeld(projectId, hold)
      } catch (error) {
        this.w.d.report(messageOf(error))
      }
    })
  }

  retryWhenRoom(projectId: string, kind: HeavyKind): void {
    this.w.ctx.retryWhenRoom(projectId, kind, (id) => this.startQueued(id))
  }

  private announceLimits(projectId: string): LimitReached[] {
    this.announceAutoMigration(projectId)
    this.w.announceFastModeLapse(projectId)
    const state = this.w.d.orchestrators.get(projectId)
    const app = this.w.d.state()
    const reached = limitsReached(state, app.sessions, dayOf(new Date()))
    sayOnceInConversation(
      this.w.d,
      this.w.ctx.limitsSaid,
      projectId,
      limitLines(state, reached).map(({ text }) => text)
    )
    return reached
  }

  private announceAutoMigration(projectId: string): void {
    const state = this.w.d.orchestrators.get(projectId)
    if (state.tasksAtOnceMigrated !== 'pending') return
    const sessionId = workConversationId(this.w.d, projectId)
    if (!sessionId) return
    this.w.d.sessions.notice(sessionId, t('orchestrator.line.tasksAtOnceAuto'))
    this.w.d.orchestrators.dispatch(projectId, {
      type: 'tasks-at-once-auto-announced',
      at: stamp()
    })
  }

  private async readLinear(projectId: string): Promise<LinearIssue[] | null> {
    const { linear } = this.w.d
    if (!linear || this.w.ctx.disposed || !this.w.d.orchestrators.canAct(projectId)) return null
    const state = this.w.d.orchestrators.get(projectId)
    if (takeLimit(state, this.w.d.heavyWork.autoCeiling()) <= 0) return null
    try {
      const issues = await linear.readyIssues(projectId, state.settings.linearLabel)
      this.w.ctx.linearSaid.delete(projectId)
      return issues
    } catch (error) {
      this.sayLinear(projectId, linearTrouble(error))
      return null
    }
  }

  private async readTicketStates(projectId: string): Promise<Map<string, LinearState>> {
    const { linear } = this.w.d
    const ids = ticketIdsToRead(this.w.d.orchestrators.get(projectId))
    if (
      !linear ||
      this.w.ctx.disposed ||
      !this.w.d.orchestrators.canAct(projectId) ||
      ids.length === 0
    )
      return new Map()
    try {
      const states = await linear.ticketStates(projectId, ids)
      this.w.ctx.linearSaid.delete(`${projectId}:states`)
      return states ?? new Map()
    } catch (error) {
      this.sayLinear(projectId, linearTrouble(error), `${projectId}:states`)
      return new Map()
    }
  }

  private async readInMain(projectId: string): Promise<Map<string, string>> {
    const inMain = new Map<string, string>()
    if (this.w.ctx.disposed || !this.w.d.orchestrators.canAct(projectId)) return inMain
    const keys = lookupKeysToRead(this.w.d.orchestrators.get(projectId))
    if (keys.length === 0) return inMain
    const project = this.w.d.state().projects.find(({ id }) => id === projectId)
    if (!project) return inMain
    const { repoPath } = project
    try {
      const env = await this.w.d.gitEnv(projectId)
      const target = defaultBranchOf(await repoBaseRef(repoPath, env))
      const log = await git(
        repoPath,
        [
          'log',
          `refs/heads/${target}`,
          '--first-parent',
          `--max-count=${MAIN_HISTORY}`,
          '--fixed-strings',
          '--regexp-ignore-case',
          '--format=%h\t%s',
          ...keys.map((key) => `--grep=${key}`)
        ],
        env
      )
      for (const line of splitLines(log)) {
        const [commit, ...subject] = line.split('\t')
        for (const key of keys)
          if (!inMain.has(key) && subjectNamesWork(subject.join('\t'), key)) inMain.set(key, commit)
      }
      sayOnceInConversation(this.w.d, this.w.ctx.mainUnreadSaid, projectId, [])
    } catch (error) {
      const reason = gitFailureReason(error)
      sayOnceInConversation(this.w.d, this.w.ctx.mainUnreadSaid, projectId, [
        t('orchestrator.finished.unread', { reason })
      ])
    }
    return inMain
  }

  private async removeLeftovers(
    projectId: string,
    states: ReadonlyMap<string, LinearState>,
    inMain: ReadonlyMap<string, string>
  ): Promise<void> {
    const state = this.w.d.orchestrators.get(projectId)
    const removing = new Set(
      [...(this.w.ctx.leftoversRemoving.get(projectId) ?? [])].filter((id) =>
        state.tasks.some((task) => task.id === id)
      )
    )
    this.w.ctx.leftoversRemoving.set(projectId, removing)
    const removed = new Map<GoalDropReason, TaskName[]>()
    const failures: string[] = []
    for (const { taskId, reason } of leftoverCandidates(state, states, inMain)) {
      const task = findTask(state, taskId)
      const molyTask = this.w.d.state().tasks.find(({ id }) => id === task.molyTaskId)
      if (!molyTask) continue
      try {
        if (!(await this.w.isEmptyLeftover(projectId, molyTask, removing.has(taskId)))) continue
      } catch (error) {
        failures.push(
          t('orchestrator.leftoverUnread', { title: task.title, message: messageOf(error) })
        )
        continue
      }
      removing.add(taskId)
      try {
        await this.w.discardWork(projectId, task)
        removing.delete(taskId)
        removed.set(reason, [...(removed.get(reason) ?? []), { taskId, title: task.title }])
      } catch (error) {
        failures.push(messageOf(error))
      }
    }
    for (const [reason, tasks] of removed)
      this.w.d.orchestrators.dispatch(projectId, {
        type: 'leftovers-removed',
        reason,
        tasks,
        at: stamp()
      })
    sayOnceInConversation(this.w.d, this.w.ctx.leftoversSaid, projectId, failures)
    if (removed.size > 0) this.goals.finishGoals(projectId)
  }

  private async dropFinished(
    projectId: string,
    states: ReadonlyMap<string, LinearState>,
    inMain: ReadonlyMap<string, string>
  ): Promise<void> {
    const state = this.w.d.orchestrators.get(projectId)
    const drops = finishedQueuedGoals(state, states, inMain)
    for (const drop of drops) {
      const goal = state.goals.find(({ id }) => id === drop.goalId)
      this.w.d.orchestrators.dispatch(projectId, { type: 'goal-dropped', at: stamp(), ...drop })
      if (goal?.plan.state === 'checking')
        await this.planning.endPlanCheck(projectId, goal.id, goal.plan.plannerSessionId)
    }
    if (drops.length > 0) this.planning.removePlanners(projectId)
  }

  private takeFromLinear(projectId: string, issues: readonly LinearIssue[] | null): void {
    if (!issues) return
    const state = this.w.d.orchestrators.get(projectId)
    let room = takeLimit(state, this.w.d.heavyWork.autoCeiling())
    for (const ticket of linearTickets(issues, takenTicketIds(state))) {
      if (room <= 0) return
      const input = { text: ticket.title, source: { kind: 'ticket', ticket } } as const
      if (duplicateOf(this.w.d.orchestrators.get(projectId).goals, input)) continue
      this.goals.newGoal(projectId, input)
      room -= 1
    }
  }

  private sayLinear(projectId: string, line: string, channel = projectId): void {
    if (this.w.ctx.linearSaid.get(channel) === line) return
    const sessionId = workConversationId(this.w.d, projectId)
    if (!sessionId) return
    this.w.d.sessions.notice(sessionId, line)
    this.w.ctx.linearSaid.set(channel, line)
  }
}
