import { CommandRefusal } from '../../../shared/localized-error'
import { randomUUID } from 'node:crypto'
import { byId } from '../../../shared/by-id'
import { stopKindOf } from '../../limits/live-event'
import { messageOf } from '../../../shared/errors'
import type { Run } from '../../../shared/orchestrator/builders'
import { forgottenAside, isAuthorAside } from '../../../shared/orchestrator/put-aside'
import { startedTasks } from '../../../shared/orchestrator/reducer'
import {
  approveEvent,
  checkPlan,
  planEditEvent,
  planEvents,
  plannedTasks,
  releasedPlans,
  type DraftTask,
  type PlanEdit
} from '../../../shared/orchestrator/plan'
import { type CheckingTrigger } from '../../../shared/orchestrator/checking'
import { type UnchangedMode } from '../../../shared/orchestrator/merging'
import { READY_BRANCH } from '../../../shared/orchestrator/landing'
import { fullRunDue, fullRunWanted, waitsToSend } from '../../../shared/orchestrator/full-run'
import type { HeavyKind, MachineHold } from '../../../shared/core-budget'
import { resolveMacLimit, type TaskLimit } from '../../../shared/task-limit'
import {
  heldToContinue,
  needsSlot,
  roomOnThisMac,
  roomToResume
} from '../../../shared/orchestrator/queue'
import { heldGoalIds } from '../../../shared/orchestrator/hold'
import { builderIsAlive } from '../../../shared/orchestrator/reconcile'
import type {
  FastModeChoice,
  MergedBy,
  OrchestratorGoal,
  OrchestratorLimits,
  OrchestratorQuestion,
  OrchestratorSettings,
  OrchestratorSettingsChange,
  OrchestratorState,
  OrchestratorTask,
  PlanSummary,
  WorkSource
} from '../../../shared/orchestrator/state'
import { type Carries, type SentPull } from '../../../shared/orchestrator/sending'
import type { PullRequestsView } from '../../../shared/pull-requests'
import { type LimitReached } from '../../../shared/orchestrator/spend'
import { givesWorkToOrchestrator, projectOfSession } from '../../../shared/sessions'
import { goalText, MAX_GOAL_CHARS } from '../../../shared/orchestrator/goal-text'
import { duplicateOf, goalTitle } from '../../../shared/orchestrator/goal-identity'
import type {
  AgentKind,
  AppState,
  CreateSessionOptions,
  FreshChecks,
  Session,
  SkillFlow,
  SkillFlowKind,
  Task,
  TurnEnd,
  FilesInTheWay,
  UndoMergeOutcome
} from '../../../shared/types'
import { findFlow } from '../../../shared/skill-flows'
import { clockTime } from '../../../renderer/src/format'
import { t, tEnglish } from '../../../renderer/src/strings/t'
import { LocalizedError } from '../../../shared/localized-error'
import type { TaskLock } from '../../agents/session-manager'
import { accountLimits } from '../../limits/switch-policy'
import { branchTip } from '../../git'
import type { GoalMove } from '../../../shared/orchestrator/goal-move'
import type { HandOverWay } from '../../../shared/orchestrator/hand-over'
import { chainOf } from '../../work/chain'
import {
  deleteRefusal,
  holdGoalRefusal,
  goalMoveEvents,
  putAsideRefusal,
  resumeGoalRefusal,
  resumeRefusal,
  retryRefusal
} from '../commands'
import {
  builderAgent,
  builderNow,
  homeConversation,
  orchestratorConversation,
  orchestratorHome,
  orchestratorModel,
  plannedBy,
  type GoalInput
} from '../flow'
import { errorLine } from '../../diagnostics/error-line'
import { discardWorktreeAndBranch } from '../local-merge'
import { MergeBatchRuns } from '../merge-batch-run'
import { SentPulls } from '../sent-pulls'
import { StallWatch } from '../stall-watch'
import { TestProgressBoard } from '../test-progress-board'
import { type TestProgress } from '../../../shared/orchestrator/test-progress'
import { readWorktreeDependencies } from '../project-setup'
import {
  NoFastModeReset,
  fastModeOver,
  nearestWeeklyReset,
  workSessions
} from '../../../shared/orchestrator/fast-mode'
import { findTask } from '../views'
import { FAST_OPTION } from '../../../shared/config-options'
import type { WorkDeps } from './deps'
export type { WorkDeps } from './deps'
import { stamp } from './time'
import { FLOW_ERRORS } from './flow-errors'
import { tellWork, workConversationId } from './conversation'
import { builderBinding, builderTaskForSession } from './builder-lookup'
import { QuestionClock } from './question-clock'
import { WorkContext } from './context'
import { GoalsLifecycle } from './goals-lifecycle'
import { PlanningService } from './planning-service'
import { QueueCycle } from './queue-cycle'
import { MergeCycle } from './merge-cycle'
import { TestingRunner } from './testing-runner'
import { TurnAdvance } from './turn-advance'
import { MergeAccept } from './merge-accept'
import { TaskLifecycle } from './task-lifecycle'
import { AcceptSend } from './accept-send'
import { TurnEndHandler } from './turn-end'
import { HomeRepo } from './home-repo'
import type { TurnAdvanceHost, TestingHost, MergeAcceptHost } from './pipeline-host'
import type { TaskLifecycleHost } from './task-lifecycle-host'
import type { AcceptSendHost } from './accept-send-host'
import type { WorkRuntime } from './host'

import type { MainTip, TestRoom } from './pipeline-types'

// Carries a goal through its planner to tasks, and each task through its worktree and builder,
// tests, ready, and Accept into main.
export class OrchestratorWork {
  readonly ctx: WorkContext

  readonly goals: GoalsLifecycle
  private readonly planning: PlanningService
  private readonly mergeCycle: MergeCycle
  private readonly queue: QueueCycle
  private readonly testing: TestingRunner
  private readonly turnAdvance: TurnAdvance
  private readonly mergeAccept: MergeAccept
  private readonly lifecycle: TaskLifecycle
  private readonly acceptSend: AcceptSend
  private readonly turnEnd: TurnEndHandler
  private readonly homeRepo: HomeRepo

  private readonly sentPulls: SentPulls
  readonly batches: MergeBatchRuns
  private readonly stalls: StallWatch
  readonly liveTests: TestProgressBoard
  private readonly questionClock: QuestionClock

  constructor(readonly d: WorkDeps) {
    this.ctx = new WorkContext(d)
    this.liveTests = new TestProgressBoard({
      history: (projectId) => d.orchestrators.get(projectId).testHistory,
      measured: (projectId, step) => {
        if (!d.orchestrators.canAct(projectId)) return
        try {
          d.orchestrators.dispatch(projectId, { type: 'test-step-measured', ...step, at: stamp() })
        } catch (error) {
          d.report(messageOf(error))
        }
      },
      publish: d.publishTestProgress
    })
    this.questionClock = new QuestionClock(d, {
      isDisposed: () => this.ctx.disposed,
      endFastMode: (projectId) => this.endFastMode(projectId),
      notice: (sessionId, text) => this.notice(sessionId, text)
    })
    this.goals = new GoalsLifecycle(d)
    const runtime = this as unknown as WorkRuntime
    this.planning = new PlanningService(runtime)
    this.mergeCycle = new MergeCycle(runtime)
    this.queue = new QueueCycle(runtime, this.planning, this.goals, this.mergeCycle)
    const pipeline = this as unknown as TurnAdvanceHost & TestingHost & MergeAcceptHost
    this.mergeAccept = new MergeAccept(pipeline)
    this.testing = new TestingRunner(pipeline, this.mergeAccept)
    this.turnAdvance = new TurnAdvance(pipeline, this.testing, this.mergeAccept)
    const lifecycleHost = this as unknown as TaskLifecycleHost
    this.lifecycle = new TaskLifecycle(lifecycleHost, this.testing, () => this.macLimit())
    this.homeRepo = new HomeRepo(d, (projectId, cwd, env) => this.readyTip(projectId, cwd, env))
    this.stalls = new StallWatch({
      ...d,
      autoCeiling: () => d.heavyWork.autoCeiling(),
      busy: () => new Set([...this.ctx.testing.keys(), ...this.ctx.advancing.keys()]),
      inTurn: (work) => this.inTurn(work),
      follow: (projectId, taskId, remedy) => this.lifecycle.follow(projectId, taskId, remedy),
      carryOn: (projectId, task, text) => this.carryOn(projectId, task, text),
      slotFreed: (projectId) => this.slotFreed(projectId),
      stopBuilder: (task) => this.stopWork(task),
      mainTip: async (projectId) => (await this.mainTip(projectId)).commit,
      limitLifted: (projectId, task) => this.lifecycle.limitLifted(projectId, task),
      autoRetry: (projectId, taskId, cause, main) =>
        this.lifecycle.autoRetry(projectId, taskId, cause, main)
    })
    this.sentPulls = new SentPulls({
      ...d,
      fixBuilder: (projectId, taskId) => {
        const task = findTask(d.orchestrators.get(projectId), taskId)
        const state = d.state()
        const { spaceId } = byId(state.projects, projectId, 'project')
        const limits = accountLimits(state, d.limits, Date.now, spaceId)
        const orchestrator = d.orchestrators.get(projectId)
        const goal = byId(orchestrator.goals, task.goalId, 'goal')
        const { agent, model, effort } = builderNow(
          state,
          projectId,
          orchestrator.settings.whoBuilds,
          task,
          goal,
          limits
        )
        return { agent, options: { ...d.startOptions(projectId, agent), model, effort } }
      }
    })
    this.batches = new MergeBatchRuns({
      ...d,
      fetchReadyStart: (repoPath, main, env) =>
        this.mergeAccept.fetchReadyStart(repoPath, main, env),
      testRoom: (projectId, key) => this.testing.testRoom(projectId, key),
      testRun: (key, command, cwd, room) => this.testing.testRun(key, command, cwd, room),
      runPlan: (projectId, key, plan, cwd, room, holds) =>
        this.testing.runPlan(projectId, key, plan, null, cwd, room, holds),
      stopTests: (key) => this.ctx.testRuns.get(key)?.abort(),
      testPlanIn: (projectId, cwd, changedFiles) =>
        this.testing.testPlanIn(projectId, cwd, changedFiles),
      merged: (projectId, taskId, record, builderId) =>
        this.mergeAccept.merged(projectId, taskId, record, builderId),
      inTurn: (work) => this.inTurn(work),
      tell: (projectId, line) => tellWork(d, projectId, line),
      ended: (projectId) => void this.checkSources([projectId])
    })
    this.acceptSend = new AcceptSend(this as unknown as AcceptSendHost, this.sentPulls)
    this.turnEnd = new TurnEndHandler({
      d: this.d,
      ctx: this.ctx,
      leaving: () => this.leaving(),
      inTurn: (work) => this.inTurn(work),
      planChecked: (sessionId) => this.planChecked(sessionId),
      plannerTurnEnded: (projectId, turn, agent) =>
        this.planning.plannerTurnEnded(projectId, turn, agent),
      sentPulls: this.sentPulls,
      advance: (projectId, taskId, trigger) => this.advance(projectId, taskId, trigger),
      built: (projectId, taskId, builderId) => this.built(projectId, taskId, builderId),
      builderOf: (task) => this.builderOf(task),
      builderBusy: (builderId, trigger) => this.builderBusy(builderId, trigger),
      retryNow: (projectId, taskId) => this.retryNow(projectId, taskId),
      slotFreed: (projectId) => this.slotFreed(projectId),
      resumeTask: (projectId, taskId) => this.resumeTask(projectId, taskId),
      stalls: this.stalls,
      startQueued: (projectId) => this.startQueued(projectId)
    })
    void {
      test: this.test.bind(this),
      retestDependents: this.retestDependents.bind(this),
      closeFound: this.closeFound.bind(this),
      followPull: this.followPull.bind(this)
    }
  }

  setUp(
    projectId: string,
    task: OrchestratorTask,
    molyTask: Task,
    builderId: string,
    cause: 'new' | 'missingCommand' | null,
    room: TestRoom
  ): Promise<string | null> {
    return this.lifecycle.setUp(projectId, task, molyTask, builderId, cause, room)
  }

  dependencies(
    projectId: string,
    molyTask: Task
  ): Promise<Awaited<ReturnType<typeof readWorktreeDependencies>>> {
    return this.lifecycle.dependencies(projectId, molyTask)
  }

  reportMachineHeld(projectId: string, hold: Parameters<WorkDeps['reportMachineHeld']>[1]): void {
    this.d.reportMachineHeld(projectId, hold)
  }

  startQueued(projectId: string): Promise<void> {
    return this.queue.startQueued(projectId)
  }

  retryWhenRoom(projectId: string, kind: HeavyKind): void {
    this.queue.retryWhenRoom(projectId, kind)
  }

  // Resolves with the goal's id once its planner has started.
  async addGoal(projectId: string, input: GoalInput): Promise<string> {
    const there = duplicateOf(this.d.orchestrators.get(projectId).goals, input)
    if (there)
      throw new LocalizedError('orchestrator.goalThere.refused', (say) => ({
        title: goalTitle(there.goal),
        state: say(`orchestrator.goalThere.state.${there.state}`)
      }))
    const goalId = this.goals.newGoal(projectId, input)
    await this.inTurn(() => this.planning.planWaiting(projectId, (sessionId) => sessionId === null))
    return goalId
  }

  // What a session hands to its project's orchestrator becomes a goal like any other, once.
  async handOverGoal(sessionId: string, title: string, details: string): Promise<string> {
    const state = this.d.state()
    const session = state.sessions.find(({ id }) => id === sessionId)
    const project = projectOfSession(state, session)
    if (!session || !project) throw new LocalizedError('comms.sessionNotFound')
    if (!givesWorkToOrchestrator(state, session))
      throw new LocalizedError('orchestrator.handOver.ownConversation')
    const text = goalText(title, details)
    if (text.length > MAX_GOAL_CHARS)
      throw new LocalizedError('orchestrator.handOver.tooLong', { max: MAX_GOAL_CHARS })
    const given = this.d.orchestrators
      .get(project.id)
      .goals.some(
        (goal) =>
          goal.source.kind === 'session' &&
          goal.source.sessionId === sessionId &&
          goal.text === text
      )
    if (given) throw new LocalizedError('orchestrator.handOver.given')
    return this.addGoal(project.id, {
      text,
      source: { kind: 'session', sessionId, sessionTitle: session.name }
    })
  }

  // The plan a planner gives for its goal, used only once it is well formed; on full autopilot it
  // resolves once its plan check has started, or once the tasks that can start have started.
  async submitPlan(
    projectId: string,
    sessionId: string,
    draft: DraftTask[],
    summary: PlanSummary
  ): Promise<'proposed' | 'checking' | 'planned'> {
    const taken = await this.inTurn(async () => {
      const state = this.d.orchestrators.get(projectId)
      const goal = plannedBy(this.d.state(), state, sessionId)
      if (!goal)
        throw new CommandRefusal(tEnglish('orchestrator.agent.planner.refused.notPlanning'))
      const planner = this.d.state().sessions.find(({ id }) => id === sessionId)
      if (planner?.work?.items.some(({ state }) => state === 'checking' || state === 'stuck'))
        throw new CommandRefusal(tEnglish('orchestrator.agent.planner.refused.remarksOpen'))
      const ordered = checkPlan(draft)
      if ('problems' in ordered) throw new Error(ordered.problems.join('\n'))
      const tasks = plannedTasks(ordered.ordered, state.settings.whoBuilds, randomUUID)
      const events = planEvents(state, goal.id, tasks, {
        checked: planner?.skillFlow?.fresh?.document !== undefined && {
          priorItem: planner.work?.items.at(-1)?.id ?? null
        },
        summary,
        at: stamp(),
        newId: randomUUID
      })
      if (events[0].type === 'plan-checking') await this.planning.writePlan(projectId, goal, tasks)
      for (const event of events) this.d.orchestrators.dispatch(projectId, event)
      return events[0].type === 'plan-proposed'
        ? 'proposed'
        : events[0].type === 'plan-checking'
          ? 'checking'
          : 'planned'
    })
    if (taken === 'checking') await this.planning.startPlanCheck(projectId, sessionId)
    if (taken === 'planned') await this.startQueued(projectId)
    return taken
  }

  // A check's report on a plan came in, or one of its checkers ended its turn: a plan whose checks
  // are all in, or that no checker is on any more, moves on. True when the check's remarks still go
  // to the session: a planner gets them only while its goal waits for a new plan. Never rejects.
  async planChecked(sessionId: string): Promise<boolean> {
    const state = this.d.state()
    const session = state.sessions.find(({ id }) => id === sessionId)
    const home = state.tasks.find(({ id }) => id === session?.taskId)
    if (!home?.orchestratorHome || !this.d.orchestrators.canAct(home.projectId)) return true
    await this.planning.checkPlans(home.projectId)
    return (
      !session?.planner ||
      plannedBy(this.d.state(), this.d.orchestrators.get(home.projectId), sessionId) !== undefined
    )
  }

  // Hold for my review: a plan being checked waits for the author's Approve instead of starting.
  holdPlan(projectId: string, goalId: string): Promise<void> {
    return this.inTurn(async () => {
      const { plan } = byId(this.d.orchestrators.get(projectId).goals, goalId, 'goal')
      if (plan.state !== 'checking') throw new Error(t('orchestrator.plan.notChecking'))
      await this.planning.holdCheckedPlan(projectId, goalId, plan.plannerSessionId, 'author')
    })
  }

  // Approve this plan lets the task start, and fixes for a pull request go to GitHub; Keep them puts
  // it aside with what it kept.
  async resolveStop(projectId: string, stopId: string, approved: boolean): Promise<void> {
    await this.inTurn(async () => {
      const { taskId } = byId(this.d.orchestrators.get(projectId).stops, stopId, 'stop')
      this.d.orchestrators.dispatch(projectId, {
        type: 'stop-resolved',
        stopId,
        approved,
        at: stamp()
      })
      if (!approved)
        this.d.orchestrators.dispatch(projectId, { type: 'task-put-aside', taskId, at: stamp() })
      else {
        const pull = this.fixesToPush(projectId, taskId)
        if (pull) await this.pushFixes(projectId, taskId, pull.number)
      }
    })
    await this.startQueued(projectId)
  }

  async approvePlan(projectId: string, goalId: string): Promise<void> {
    const state = this.d.orchestrators.get(projectId)
    this.d.orchestrators.dispatch(projectId, approveEvent(state, goalId, stamp()))
    await this.startQueued(projectId)
  }

  editPlan(projectId: string, edit: PlanEdit): void {
    this.d.orchestrators.dispatch(projectId, planEditEvent(edit, stamp()))
  }

  // On the switch to full autopilot, the plans that wait for Approve are used at once; more tasks
  // at the same time start the queued ones that now have a slot.
  async changeSettings(
    projectId: string,
    settings: OrchestratorSettingsChange,
    before?: OrchestratorSettingsChange
  ): Promise<void> {
    this.d.orchestrators.dispatch(projectId, {
      type: 'settings-changed',
      at: stamp(),
      settings,
      ...(before === undefined ? {} : { before })
    })
    this.questionClock.arm()
    if (settings.watchStalls === false) this.stalls.forget(projectId)
    if (settings.autopilot === 'full')
      for (const event of releasedPlans(this.d.orchestrators.get(projectId), stamp(), randomUUID))
        this.d.orchestrators.dispatch(projectId, event)
    if (settings.autopilot === 'full' || settings.tasksAtOnce !== undefined)
      await this.startQueued(projectId)
  }

  // The planner plans the goal again with the author's changes; a planner that is gone is replaced.
  // A planned goal's tasks that started are kept: goal-replanned drops only the ones that did not.
  changePlan(
    projectId: string,
    goalId: string,
    changes: string,
    onlyNotStarted = false
  ): Promise<void> {
    return this.inTurn(async () => {
      const goal = byId(this.d.orchestrators.get(projectId).goals, goalId, 'goal')
      if (goal.plan.state === 'planned')
        return this.replan(projectId, goal, changes, onlyNotStarted)
      if (goal.plan.state !== 'proposed')
        throw new CommandRefusal(tEnglish('orchestrator.agent.refused.noPlan'))
      const planner = orchestratorConversation(this.d.state(), goal.plan.plannerSessionId)
      this.d.orchestrators.dispatch(projectId, {
        type: 'plan-changes-asked',
        goalId,
        changes,
        at: stamp()
      })
      const asked = tEnglish('orchestrator.agent.planner.changes', { changes })
      if (!planner) return this.planning.startPlanner(projectId, goal, asked)
      try {
        await this.d.sessions.sendPrompt(planner, asked)
      } catch (error) {
        this.planning.failPlan(projectId, goalId, 'stopped', error)
      }
    })
  }

  private async replan(
    projectId: string,
    goal: OrchestratorGoal,
    changes: string,
    onlyNotStarted: boolean
  ): Promise<void> {
    if (goal.finishedAt)
      throw new LocalizedError('errors.orchestrator.alreadyFinished', { id: goal.id })
    if (goal.dropped) throw new LocalizedError('errors.orchestrator.alreadyLeft', { id: goal.id })
    const started = startedTasks(this.d.orchestrators.get(projectId), goal.id)
    const running = started.filter(({ status }) => status !== 'put-aside')
    if (running.length > 0 && !onlyNotStarted)
      throw new CommandRefusal(
        tEnglish('orchestrator.agent.refused.replanStarted', {
          tasks: running.map(({ title }) => title).join(', ')
        })
      )
    this.d.orchestrators.dispatch(projectId, {
      type: 'goal-replanned',
      goalId: goal.id,
      at: stamp()
    })
    const asked = tEnglish('orchestrator.agent.planner.changes', { changes })
    const kept =
      running.length > 0
        ? `\n\n${tEnglish('orchestrator.agent.planner.keptTasks', { tasks: running.map(({ title }) => `- ${title}`).join('\n') })}`
        : ''
    await this.planning.startPlanner(projectId, goal, `${asked}${kept}`)
  }

  planAgain(projectId: string, goalId: string): Promise<void> {
    return this.inTurn(async () => {
      const goal = byId(this.d.orchestrators.get(projectId).goals, goalId, 'goal')
      if (goal.plan.state !== 'failed')
        throw new Error(t('errors.orchestrator.notFailed', { id: goalId }))
      await this.planning.startPlanner(projectId, goal)
    })
  }

  // The orchestrator's conversation, created on first use in a worktree of its own.
  openSession(projectId: string): Promise<{ sessionId: string; created: boolean }> {
    return this.inTurn(async () => {
      const { sessionId: recorded, readOnly } = this.d.orchestrators.get(projectId)
      if (readOnly) {
        // A board from a newer build records no conversation and cannot record one, so it opens the latest the home worktree has.
        const sessionId = homeConversation(this.d.state(), projectId)
        if (sessionId === null) throw new Error(t('errors.orchestrator.olderThanData'))
        return { sessionId, created: false }
      }
      this.goals.summarise(projectId, true)
      const home = orchestratorHome(this.d.state(), projectId, recorded)
      if (home && 'sessionId' in home) {
        if (home.sessionId !== recorded) this.opened(projectId, home.sessionId)
        return { sessionId: home.sessionId, created: false }
      }
      const agent = builderAgent(this.d.state(), projectId)
      const options = {
        ...this.d.startOptions(projectId, agent),
        skillFlowId: null,
        model: orchestratorModel(agent)
      }
      const sessionId = await this.homeSession(projectId, agent, options)
      // A name set by hand keeps the first message from retitling the conversation.
      this.d.sessions.renameSession(sessionId, t('orchestrator.title'))
      this.opened(projectId, sessionId)
      return { sessionId, created: true }
    })
  }

  // Stops the task at once, whatever it is doing: its builder, its checkers and a running test round.
  // It gives its slot up and keeps its worktree and branch. Recorded first, so a run that ends on
  // its own after the stop finds the task put aside and leaves it so.
  async putAside(projectId: string, taskId: string): Promise<void> {
    await this.inTurn(async () => {
      const task = this.allowed(projectId, taskId, putAsideRefusal)
      this.d.orchestrators.dispatch(projectId, { type: 'task-put-aside', taskId, at: stamp() })
      await this.stopAll(task)
    })
    await this.slotFreed(projectId)
  }

  // Removes a task put aside with its worktree and branch, whatever is uncommitted in them. If the
  // removal fails part way the task stays, put aside, and deleting it again finishes the job.
  async deleteTask(projectId: string, taskId: string): Promise<void> {
    await this.inTurn(() => this.deleteAside(projectId, taskId))
    await this.slotFreed(projectId)
  }

  // Deletes the author’s put-aside tasks; one failure does not hold the others back, and failures
  // are reported together.
  async clearPutAside(projectId: string): Promise<void> {
    await this.deleteAsideTasks(projectId, (state) =>
      state.tasks.filter(isAuthorAside).map(({ id }) => id)
    )
  }

  // Deletes the tasks the reminder listed that are still due, as Clear all does.
  async deleteForgottenAside(projectId: string, taskIds: string[]): Promise<void> {
    await this.deleteAsideTasks(projectId, (state) =>
      forgottenAside(state, new Date())
        .map(({ id }) => id)
        .filter((id) => taskIds.includes(id))
    )
  }

  keepAside(projectId: string): void {
    this.d.orchestrators.dispatch(projectId, { type: 'aside-kept', at: stamp() })
  }

  private async deleteAsideTasks(
    projectId: string,
    idsOf: (state: OrchestratorState) => string[]
  ): Promise<void> {
    try {
      await this.inTurn(async () => {
        const failures: string[] = []
        for (const id of idsOf(this.d.orchestrators.get(projectId)))
          try {
            await this.deleteAside(projectId, id)
          } catch (error) {
            failures.push(messageOf(error))
          }
        if (failures.length > 0) throw new Error(failures.join('\n'))
      })
    } finally {
      await this.slotFreed(projectId)
    }
  }

  // The goal goes at once with all its tasks: builders and runs stop, worktrees and branches are
  // removed. A task already in main stays there. If a removal fails the goal stays with its tasks
  // put aside, and cancelling it again finishes the job.
  async cancelGoal(projectId: string, goalId: string): Promise<void> {
    try {
      await this.inTurn(async () => {
        const state = this.d.orchestrators.get(projectId)
        const goal = byId(state.goals, goalId, 'goal')
        if (goal.finishedAt)
          throw new LocalizedError('errors.orchestrator.alreadyFinished', { id: goal.id })
        const open = state.tasks.filter(
          ({ goalId: of, step }) => of === goalId && step !== 'merged'
        )
        for (const { id, status } of open)
          if (status !== 'put-aside')
            this.d.orchestrators.dispatch(projectId, {
              type: 'task-put-aside',
              taskId: id,
              at: stamp()
            })
        for (const task of open) await this.discardWork(projectId, task)
        this.d.orchestrators.dispatch(projectId, { type: 'goal-cancelled', goalId, at: stamp() })
        this.planning.removePlanners(projectId)
        this.goals.finishGoals(projectId)
      })
    } finally {
      await this.slotFreed(projectId)
    }
  }

  // Stops the goals' builders, checkers and test runs at once, as Put aside does, and keeps their
  // worktrees and branches; the freed slots go to the queue once all are held, so no task starts
  // in a slot of a goal about to be held. Recorded first, so a run that ends on its own after the
  // hold finds its task put aside and leaves it so. A planner at work finishes its plan, whose tasks
  // wait for Resume. All goals are checked before any is held.
  async holdGoals(projectId: string, goalIds: readonly string[]): Promise<void> {
    await this.inTurn(async () => {
      for (const goalId of goalIds) {
        const refusal = holdGoalRefusal(this.d.orchestrators.get(projectId), goalId)
        if (refusal !== null) throw new CommandRefusal(refusal)
      }
      const ids = new Set(goalIds)
      const going = new Set(
        this.d.orchestrators
          .get(projectId)
          .tasks.filter((task) => ids.has(task.goalId) && task.status !== 'put-aside')
          .map(({ id }) => id)
      )
      for (const goalId of ids)
        this.d.orchestrators.dispatch(projectId, { type: 'goal-held', goalId, at: stamp() })
      for (const task of this.d.orchestrators.get(projectId).tasks)
        if (going.has(task.id) && task.putAside === 'held') await this.stopAll(task)
    })
    await this.slotFreed(projectId)
  }

  holdGoal(projectId: string, goalId: string): Promise<void> {
    return this.holdGoals(projectId, [goalId])
  }

  // Only the order of the queue changes; the next freed slot goes by it.
  async moveGoal(projectId: string, goalId: string, move: GoalMove): Promise<void> {
    await this.inTurn(async () => {
      for (const event of goalMoveEvents(
        this.d.orchestrators.get(projectId),
        goalId,
        move,
        stamp()
      ))
        this.d.orchestrators.dispatch(projectId, event)
    })
  }

  // Their tasks go on where they stopped as slots free up, before any new task starts, in the goals'
  // old order. All goals are checked before any is resumed.
  async resumeGoals(projectId: string, goalIds: readonly string[]): Promise<void> {
    await this.inTurn(async () => {
      const state = this.d.orchestrators.get(projectId)
      for (const goalId of goalIds) {
        const refusal = resumeGoalRefusal(state, goalId)
        if (refusal !== null) throw new CommandRefusal(refusal)
      }
      for (const { id } of state.goals)
        if (goalIds.includes(id))
          this.d.orchestrators.dispatch(projectId, {
            type: 'goal-resumed',
            goalId: id,
            at: stamp()
          })
    })
    await this.startQueued(projectId)
  }

  resumeGoal(projectId: string, goalId: string): Promise<void> {
    return this.resumeGoals(projectId, [goalId])
  }

  resumeAllGoals(projectId: string): Promise<void> {
    return this.resumeGoals(projectId, [...heldGoalIds(this.d.orchestrators.get(projectId))])
  }

  // Its planner goes too, and a plan it gives later is refused because no goal waits for it.
  async deleteGoal(projectId: string, goalId: string): Promise<void> {
    await this.inTurn(async () => {
      const state = this.d.orchestrators.get(projectId)
      const goal = byId(state.goals, goalId, 'goal')
      const started = startedTasks(state, goal.id)
      if (started.length > 0)
        throw new CommandRefusal(
          tEnglish('orchestrator.agent.refused.deleteStarted', {
            tasks: started.map(({ title }) => title).join(', ')
          })
        )
      this.d.orchestrators.dispatch(projectId, {
        type: 'goal-deleted',
        goalId: goal.id,
        title: goalTitle(goal),
        at: stamp()
      })
      this.planning.removePlanners(projectId)
    })
    await this.startQueued(projectId)
  }

  // The same number the renderer holds, so the held-back line agrees with what starts.
  macLimit(): TaskLimit {
    return resolveMacLimit(this.d.state().settings.tasksOnThisMac, this.d.heavyWork.autoCeiling())
  }

  async resume(projectId: string, taskId: string): Promise<void> {
    await this.inTurn(async () => {
      const aside = this.allowed(projectId, taskId, resumeRefusal)
      const room = roomOnThisMac(this.macLimit(), this.d.orchestrators.all())
      if (
        !roomToResume(
          this.d.orchestrators.get(projectId),
          aside,
          room,
          this.d.heavyWork.autoCeiling()
        )
      )
        throw new LocalizedError('orchestrator.agent.refused.noSlot', { title: aside.title })
      this.d.orchestrators.dispatch(projectId, { type: 'task-resumed', taskId, at: stamp() })
      await this.lifecycle.goOn(projectId, taskId)
    })
    await this.startQueued(projectId)
  }

  // The held tasks of resumed goals go on before new tasks start, each in a free slot when it needs
  // one, under the same limits and admission as a start. Returns the machine's hold that stopped them.
  async continueHeld(
    projectId: string,
    reached: readonly LimitReached[]
  ): Promise<MachineHold | null> {
    const room = roomOnThisMac(this.macLimit(), this.d.orchestrators.all())
    const state = this.d.orchestrators.get(projectId)
    for (const task of heldToContinue(state, room, this.d.heavyWork.autoCeiling(), reached)) {
      if (needsSlot(task)) {
        const entry = await this.d.heavyWork.enter('task')
        if (!entry.admitted) return entry.hold
      }
      this.d.orchestrators.dispatch(projectId, {
        type: 'task-resumed',
        taskId: task.id,
        at: stamp()
      })
      try {
        await this.lifecycle.goOn(projectId, task.id, tEnglish('orchestrator.agent.continueHeld'))
      } catch (error) {
        this.failedStart(projectId, task, error)
      }
    }
    return null
  }

  // Try once more: a stuck task carries on at its step, with one more round when it ran out of them.
  // byAuthor: the author asked for it, which alone resets the task's automatic tries.
  async retry(projectId: string, taskId: string, byAuthor = false): Promise<void> {
    await this.inTurn(() => this.retryNow(projectId, taskId, byAuthor))
    await this.startQueued(projectId)
  }

  private async retryNow(projectId: string, taskId: string, byAuthor = false): Promise<void> {
    this.allowed(projectId, taskId, retryRefusal)
    this.d.orchestrators.dispatch(projectId, {
      type: 'task-retried',
      taskId,
      at: stamp(),
      ...(byAuthor && { byAuthor })
    })
    const task = findTask(this.d.orchestrators.get(projectId), taskId)
    if (task.status === 'running') await this.lifecycle.continueAt(projectId, task)
  }

  // Queued behind the turn going now, so it may be asked for from inside one.
  private retryStuckSoon(projectId: string): void {
    void this.inTurn(() => this.stalls.retryStuck(projectId))
  }

  // Run again: the whole suite runs on main's tip now, whether or not a run is due.
  async runAllTests(projectId: string): Promise<void> {
    await this.inTurn(async () => {
      const main = await this.mainTip(projectId)
      if (!main.commit) throw new LocalizedError('orchestrator.fullRun.noCommit')
      // The author's Run again starts at once, so it holds no share to release.
      this.startMainRun(projectId, main, () => {})
    })
  }

  testProgress(): TestProgress {
    return this.liveTests.current()
  }

  // The run ends as stopped, not failed, and none starts on this commit until main moves.
  async stopFullRun(projectId: string): Promise<void> {
    const run = this.ctx.mainRuns.get(projectId)
    if (!run) throw new LocalizedError('orchestrator.fullRun.notRunning')
    run.stop.abort()
    await run.done
  }

  // The worktree, its branch and sessions stay; it becomes a task at its current step. A turn that
  // is running finishes first: its end moves the task on.
  handOver(taskId: string, built: boolean): Promise<void> {
    return this.lifecycle.handOver(taskId, built)
  }

  async give(sessionId: string, way: HandOverWay, built: boolean): Promise<string | null> {
    return this.lifecycle.give(sessionId, way, built)
  }

  // Looks again for tickets to take, for the times nothing else in the project has happened, and
  // says what happened once the end of the day has passed.
  async checkSources(projectIds: readonly string[]): Promise<void> {
    for (const projectId of projectIds) {
      if (!this.d.orchestrators.canAct(projectId)) continue
      this.goals.summarise(projectId, false)
      this.followWaits(projectId)
      await this.inTurn(() => this.stalls.retryStuck(projectId))
      await this.startQueued(projectId)
    }
    this.questionClock.arm()
  }

  // A builder asked the author with its question tool: only its task waits, until the author
  // answers or the set time runs out.
  questionAsked(
    sessionId: string,
    question: Omit<OrchestratorQuestion, 'taskId' | 'askedAt' | 'answer'>
  ): void {
    const found = builderTaskForSession(this.d, sessionId)
    if (!found) return
    this.d.orchestrators.dispatch(found.projectId, {
      type: 'question-asked',
      question: { ...question, taskId: found.task.id },
      at: stamp()
    })
    this.questionClock.arm()
  }

  // The author answered the question in the builder's own chat.
  questionAnswered(questionId: string, answer: string): void {
    for (const state of this.d.orchestrators.all())
      if (state.questions.some(({ id, answer }) => id === questionId && answer === null)) {
        this.questionClock.authorAnswered(state.projectId, questionId, answer)
        return
      }
  }

  // The author's answer from the question's card reaches its builder.
  async answerQuestion(projectId: string, questionId: string, answer: string): Promise<void> {
    const question = byId(this.d.orchestrators.get(projectId).questions, questionId, 'question')
    this.questionClock.authorAnswered(projectId, questionId, answer)
    await this.questionClock.deliver(
      projectId,
      question,
      answer,
      tEnglish('quickReplies.restoredAnswer', { question: question.text, answer })
    )
  }

  // A builder that carries on after waiting takes its task back to work.
  turnStarted(sessionId: string): void {
    const state = this.d.state()
    const session = state.sessions.find(({ id }) => id === sessionId)
    const molyTask = state.tasks.find(({ id }) => id === session?.taskId)
    if (!molyTask?.builderSessionId || !this.d.orchestrators.canAct(molyTask.projectId)) return
    if (orchestratorConversation(state, molyTask.builderSessionId) !== sessionId) return
    const task = this.d.orchestrators
      .get(molyTask.projectId)
      .tasks.find((one) => one.molyTaskId === molyTask.id && one.status === 'waits-until')
    if (task)
      this.d.orchestrators.dispatch(molyTask.projectId, {
        type: 'task-resumed',
        taskId: task.id,
        at: stamp()
      })
  }

  // The author keeps or skips a lesson a finished goal proposed.
  decideLesson(projectId: string, lessonId: string, kept: boolean): void {
    this.d.orchestrators.dispatch(projectId, {
      type: 'lesson-decided',
      lessonId,
      kept,
      at: stamp()
    })
  }

  async restoreSetAside(projectId: string): Promise<void> {
    await this.d.orchestrators.restore(projectId)
    await this.reconcile(projectId)
    await this.startQueued(projectId)
    this.questionClock.arm()
  }

  async startOver(projectId: string): Promise<void> {
    this.d.orchestrators.startOver(projectId)
    await this.startQueued(projectId)
  }

  async setLinearLabel(projectId: string, label: string): Promise<void> {
    this.d.orchestrators.dispatch(projectId, {
      type: 'settings-changed',
      at: stamp(),
      settings: { linearLabel: label.trim() }
    })
    await this.startQueued(projectId)
  }

  async setTakesWorkFrom(projectId: string, takesWorkFrom: WorkSource): Promise<void> {
    this.d.orchestrators.dispatch(projectId, {
      type: 'settings-changed',
      at: stamp(),
      settings: { takesWorkFrom }
    })
    await this.startQueued(projectId)
  }

  setFastMode(
    projectId: string,
    choice: FastModeChoice,
    before?: Pick<OrchestratorSettings, 'fastMode'>
  ): void {
    const sessions = workSessions(this.d.state(), projectId)
    const until =
      choice === 'until-reset'
        ? nearestWeeklyReset(sessions, (id) => this.d.limits.snapshot(id), Date.now())
        : null
    if (choice === 'until-reset' && until === null) throw new NoFastModeReset()
    const fastMode = choice === 'off' ? null : { until }
    this.d.orchestrators.dispatch(projectId, {
      type: 'settings-changed',
      at: stamp(),
      settings: { fastMode },
      ...(before === undefined ? {} : { before })
    })
    this.reachFastMode(sessions, fastMode ? 'on' : 'off')
    this.questionClock.arm()
  }

  // Sessions whose agent is not running take it from fastStartOptions when it starts.
  private reachFastMode(sessions: readonly Session[], value: 'on' | 'off'): void {
    for (const { id } of sessions)
      this.d.sessions
        .setOfferedOption(id, FAST_OPTION, value)
        .catch((error: unknown) =>
          this.d.report(t('orchestrator.fastMode.failed', { message: messageOf(error) }))
        )
  }

  private endFastMode(projectId: string): void {
    if (!this.d.orchestrators.canAct(projectId)) return
    const { fastMode } = this.d.orchestrators.get(projectId).settings
    const until = fastMode?.until
    if (!until || !fastModeOver(fastMode, Date.now())) return
    const sessions = workSessions(this.d.state(), projectId)
    this.d.orchestrators.dispatch(projectId, { type: 'fast-mode-lapsed', until, at: stamp() })
    this.reachFastMode(sessions, 'off')
    this.announceFastModeLapse(projectId)
  }

  // Said once; with no conversation yet, it waits for one.
  announceFastModeLapse(projectId: string): void {
    const until = this.d.orchestrators.get(projectId).fastModeLapsed
    const sessionId = workConversationId(this.d, projectId)
    if (until === undefined || !sessionId) return
    this.d.sessions.notice(
      sessionId,
      t('orchestrator.line.fastModeLapsed', { time: clockTime(until) })
    )
    this.d.orchestrators.dispatch(projectId, { type: 'fast-mode-lapse-announced', at: stamp() })
  }

  // What a starting session asks of its agent: fast mode, for a session of work it is on for.
  fastStartOptions(sessionId: string): Record<string, string> {
    const state = this.d.state()
    const session = state.sessions.find(({ id }) => id === sessionId)
    const projectId = state.tasks.find(({ id }) => id === session?.taskId)?.projectId
    if (projectId === undefined || !this.d.orchestrators.canAct(projectId)) return {}
    const { fastMode } = this.d.orchestrators.get(projectId).settings
    if (
      !fastMode ||
      fastModeOver(fastMode, Date.now()) ||
      !workSessions(state, projectId).some(({ id }) => id === sessionId)
    )
      return {}
    return { [FAST_OPTION]: 'on' }
  }

  async setLimits(projectId: string, limits: OrchestratorLimits): Promise<void> {
    this.d.orchestrators.dispatch(projectId, {
      type: 'settings-changed',
      at: stamp(),
      settings: limits
    })
    await this.startQueued(projectId)
  }

  // Merges the task and the ready tasks it depends on, in order; a merge that conflicts sends its
  // task back to its builder, and the rest wait for it, as they wait for one that went to a pull
  // request. What the merges free starts afterwards. Files outside git in the way of one of them
  // stop the Accept there and are given back with that task; setAsideFor, the task the author then
  // chose to set them aside for, moves them out of the way for that task alone.
  async accept(
    projectId: string,
    taskId: string,
    setAsideFor?: string
  ): Promise<FilesInTheWay | null> {
    const inTheWay = await this.inTurn(() =>
      this.acceptSend.acceptInOrder(
        projectId,
        this.acceptSend.acceptable(projectId, taskId),
        setAsideFor
      )
    )
    void this.startQueued(projectId)
    return inTheWay
  }

  async acceptOrWait(projectId: string, taskId: string): Promise<FilesInTheWay | null> {
    const outcome = await this.inTurn(async (): Promise<FilesInTheWay | null> => {
      const order = this.acceptSend.acceptable(projectId, taskId)
      try {
        if (!this.acceptSend.agentsAtWork(order))
          return await this.acceptSend.acceptInOrder(projectId, order)
      } catch (error) {
        if (!this.acceptSend.agentsAtWork(order)) throw error
      }
      this.d.orchestrators.dispatch(projectId, { type: 'task-accept-asked', taskId, at: stamp() })
      return null
    })
    void this.startQueued(projectId)
    return outcome
  }

  acceptable(projectId: string, taskId: string): OrchestratorTask[] {
    return this.acceptSend.acceptable(projectId, taskId)
  }

  agentsAtWork(order: readonly OrchestratorTask[]): boolean {
    return this.acceptSend.agentsAtWork(order)
  }

  acceptInOrder(
    projectId: string,
    order: readonly OrchestratorTask[],
    setAsideFor?: string
  ): Promise<FilesInTheWay | null> {
    return this.acceptSend.acceptInOrder(projectId, order, setAsideFor)
  }

  stopMergeBatch(taskId: string): void {
    this.batches.stop(taskId)
  }

  sessionSettled(sessionId: string): void {
    const state = this.d.state()
    const session = state.sessions.find(({ id }) => id === sessionId)
    const molyTask = state.tasks.find(({ id }) => id === session?.taskId)
    if (this.ctx.disposed || !molyTask || !this.d.orchestrators.canAct(molyTask.projectId)) return
    const { tasks } = this.d.orchestrators.get(molyTask.projectId)
    if (tasks.some(({ acceptAskedAt }) => acceptAskedAt !== undefined))
      void this.startQueued(molyTask.projectId)
  }

  async closeUnchanged(projectId: string, taskId: string): Promise<void> {
    await this.acceptSend.closeUnchanged(projectId, taskId)
    void this.startQueued(projectId)
  }

  async sendBackUnchanged(projectId: string, taskId: string): Promise<void> {
    await this.acceptSend.sendBackUnchanged(projectId, taskId)
  }

  undoMerge(projectId: string, taskId: string, revert: boolean): Promise<UndoMergeOutcome> {
    return this.acceptSend.undoMerge(projectId, taskId, revert)
  }

  sendingCarries(projectId: string): Promise<Carries> {
    return this.acceptSend.sendingCarries(projectId)
  }

  sendPulls(projectId: string, split: readonly (readonly string[])[]): Promise<SentPull[]> {
    return this.acceptSend.sendPulls(projectId, split)
  }

  async mergeSent(projectId: string, number: number): Promise<void> {
    await this.acceptSend.mergeSent(projectId, number)
    void this.startQueued(projectId)
  }

  fixSent(projectId: string, number: number, taskId: string): Promise<void> {
    return this.acceptSend.fixSent(projectId, number, taskId)
  }

  sentBranches(projectId: string): string[] {
    return this.acceptSend.sentBranches(projectId)
  }

  async pullsRead(view: PullRequestsView): Promise<void> {
    for (const projectId of await this.acceptSend.pullsRead(view)) void this.startQueued(projectId)
  }

  async onTurnEnd(turn: TurnEnd): Promise<void> {
    return this.turnEnd.onTurnEnd(turn)
  }

  async connectionBack(projectIds: readonly string[]): Promise<void> {
    return this.turnEnd.connectionBack(projectIds)
  }

  private resumeTask(projectId: string, taskId: string): void {
    this.d.orchestrators.dispatch(projectId, { type: 'task-resumed', taskId, at: stamp() })
  }

  // Checks each task against its worktree, branch and builder and follows what is true. Never
  // rejects: a project that cannot be read is reported and left as it was.
  async reconcile(projectId: string): Promise<void> {
    // A planner handed over to a new session plans on in it.
    const planning = this.inTurn(() =>
      this.planning.planWaiting(projectId, (sessionId) => {
        const state = this.d.state()
        const planner = orchestratorConversation(state, sessionId)
        return planner === null || !builderIsAlive(state, planner)
      })
    )
    const tasks = this.inTurn(async () => {
      try {
        await this.sentPulls.recover(projectId)
        await this.lifecycle.reconcileNow(projectId)
      } catch (error) {
        this.d.report(messageOf(error))
      }
    })
    await Promise.all([planning, tasks, this.planning.checkPlans(projectId)])
    await this.startQueued(projectId)
  }

  async reconcileAll(projectIds: readonly string[]): Promise<void> {
    for (const projectId of projectIds)
      if (this.d.orchestrators.canAct(projectId)) await this.reconcile(projectId)
    this.questionClock.arm()
    if (!this.ctx.disposed) this.stalls.start()
  }

  // Test runs are stopped; their tasks stay as they are and run the tests again after a restart.
  async dispose(): Promise<void> {
    this.ctx.disposed = true
    this.questionClock.dispose()
    this.ctx.disposeTimers()
    await this.stalls.dispose()
    this.liveTests.dispose()
    for (const run of this.ctx.testRuns.values()) run.abort()
    for (const { stop } of this.ctx.mainRuns.values()) stop.abort()
    await Promise.all([
      ...this.ctx.advancing.values(),
      ...this.ctx.testing.values(),
      ...this.ctx.moves,
      ...[...this.ctx.mainRuns.values()].map(({ done }) => done),
      this.batches.dispose()
    ])
    await this.ctx.serial
  }

  // The working task whose builder this session is.
  // A builder fixing failed tests gets no checkers: only the tests check its fix.
  fixingTests(builderId: string): boolean {
    return builderTaskForSession(this.d, builderId)?.task.check?.fixingTests === true
  }

  whoReviews(builderId: string): Run | null {
    const found = builderTaskForSession(this.d, builderId)
    return found ? this.d.orchestrators.get(found.projectId).settings.whoReviews : null
  }

  // A waiting task follows its builder: the time it continues moves with the limit's, and a
  // builder no longer held means the task is at work again.
  private followWaits(projectId: string): void {
    for (const task of this.d.orchestrators.get(projectId).tasks) {
      if (task.status !== 'waits-until') continue
      const builder = this.builderOf(task)
      const until = this.d.state().sessions.find(({ id }) => id === builder?.sessionId)?.pausedUntil
      if (until === undefined) continue
      if (until === null) this.resumeTask(projectId, task.id)
      else if (until !== task.waitsUntil)
        this.d.orchestrators.dispatch(projectId, {
          type: 'task-waits',
          taskId: task.id,
          until,
          at: stamp()
        })
    }
  }

  homeSession(projectId: string, agent: AgentKind, options: CreateSessionOptions): Promise<string> {
    return this.homeRepo.homeSession(projectId, agent, options)
  }

  homeTask(projectId: string): AppState['tasks'][number] | undefined {
    return this.homeRepo.homeTask(projectId)
  }

  catchUpHome(projectId: string): Promise<void> {
    return this.homeRepo.catchUpHome(projectId)
  }

  isEmptyLeftover(projectId: string, molyTask: Task, removing: boolean): Promise<boolean> {
    return this.homeRepo.isEmptyLeftover(projectId, molyTask, removing)
  }

  async start(projectId: string, task: OrchestratorTask, carryOnText?: string): Promise<void> {
    return this.lifecycle.start(projectId, task, carryOnText)
  }

  async readyTip(projectId: string, cwd: string, env: NodeJS.ProcessEnv): Promise<string> {
    return (await this.lifecycle.landsInReady(projectId)) ? branchTip(cwd, READY_BRANCH, env) : ''
  }

  async takeOverHeld(projectId: string, reached: readonly LimitReached[]): Promise<void> {
    return this.lifecycle.takeOverHeld(projectId, reached)
  }

  // The skill flow a setting names, its checks run in fresh sessions; none when the setting is unset.
  async freshFlow(
    name: string | null,
    kind: SkillFlowKind,
    fresh: FreshChecks
  ): Promise<Pick<CreateSessionOptions, 'skillFlowId' | 'freshChecks'>> {
    const flow = await this.namedFlow(name, kind)
    return flow ? { skillFlowId: flow.id, freshChecks: fresh } : { skillFlowId: null }
  }

  // A name of another kind is refused: a plan check never runs a code preset, nor the reverse.
  private async namedFlow(name: string | null, kind: SkillFlowKind): Promise<SkillFlow | null> {
    if (name === null) return null
    const flows = await this.d.skillFlows()
    const flow = findFlow(flows, name, kind)
    if (flow) return flow
    const errors = FLOW_ERRORS[kind]
    const exists = flows.some((entry) => entry.name === name)
    throw new Error(t(exists ? errors.wrongKind : errors.gone, { name }))
  }

  // The builder says the task is built: a builder with a skill flow has its checks run first, any
  // other goes straight to the project's tests, and so does handed-over work with no changes, on to
  // the close of a task with nothing to merge.
  private async built(projectId: string, taskId: string, builderId: string): Promise<void> {
    return this.turnAdvance.built(projectId, taskId, builderId)
  }

  private advance(projectId: string, taskId: string, trigger: CheckingTrigger): Promise<void> {
    return this.turnAdvance.advance(projectId, taskId, trigger)
  }

  async itemChanged(sessionId: string): Promise<void> {
    const found = builderTaskForSession(this.d, sessionId)
    if (found) await this.advance(found.projectId, found.task.id, 'builder')
  }

  private builderBusy(builderId: string, trigger: CheckingTrigger): boolean {
    const session = this.d.state().sessions.find(({ id }) => id === builderId)
    return (
      this.promptQueued(builderId) ||
      (trigger !== 'builder' && (session?.status === 'running' || session?.status === 'queued'))
    )
  }

  private promptQueued(sessionId: string): boolean {
    return this.d
      .state()
      .pendingPrompts.some((prompt) => prompt.sessionId === sessionId && prompt.status === 'queued')
  }

  private test(projectId: string, taskId: string): void {
    this.testing.test(projectId, taskId)
  }

  private async retestDependents(projectId: string, mergedId: string): Promise<void> {
    return this.turnAdvance.retestDependents(projectId, mergedId)
  }

  private async slotFreed(projectId: string): Promise<void> {
    const others = this.d.orchestrators
      .all()
      .map((state) => state.projectId)
      .filter((id) => id !== projectId)
    await this.checkSources([projectId, ...others])
  }

  // A builder held after a quit is resumed first, or the words would wait behind its held work.
  private async carryOn(
    projectId: string,
    task: OrchestratorTask,
    text = tEnglish('orchestrator.agent.carryOn')
  ): Promise<void> {
    return this.turnAdvance.carryOn(projectId, task, text)
  }

  private leaving(): boolean {
    return this.ctx.disposed || this.d.sessions.quitSignal.aborted
  }

  // The chat line and the task's card carry the error's first line as why the task is stuck. agent:
  // the one whose call failed, when one did.
  private stuckOn(projectId: string, taskId: string, error: unknown, agent?: AgentKind): void {
    this.d.orchestrators.dispatch(projectId, {
      type: 'task-stuck',
      taskId,
      kind: stopKindOf(error, agent),
      reason: errorLine(error),
      at: stamp()
    })
    this.retryStuckSoon(projectId)
  }

  private failedStart(projectId: string, task: OrchestratorTask, error: unknown): void {
    if (this.leaving()) return
    this.stuckOn(projectId, task.id, error, task.builder.agent)
    this.d.report(t('orchestrator.startFailed', { title: task.title, message: messageOf(error) }))
  }

  private async stopAll(task: OrchestratorTask): Promise<void> {
    this.ctx.testRuns.get(task.id)?.abort()
    this.batches.stop(task.id)
    await this.stopWork(task)
  }

  // The builder stops where it is at the steps it works in, and so do the checkers on its work; a
  // checker between turns is left alone. Resumed, the builder carries on and the checks start again.
  private async stopWork(task: OrchestratorTask): Promise<void> {
    if (task.step !== 'building' && task.step !== 'checking') return
    const { sessions } = this.d.state()
    const builder = sessions.find(({ id }) => id === this.builderOf(task)?.sessionId)
    if (!builder) return
    this.d.dropLimitWait(builder.id)
    const chain = chainOf(builder)
    const checkers = sessions.filter(
      (session) =>
        session.checker?.chain === chain &&
        (session.status === 'running' || session.status === 'queued')
    )
    for (const { id } of [builder, ...checkers])
      try {
        await this.d.sessions.cancel(id)
      } catch (error) {
        this.d.report(messageOf(error))
      }
  }

  private async deleteAside(projectId: string, taskId: string): Promise<void> {
    const task = this.allowed(projectId, taskId, deleteRefusal)
    await this.discardWork(projectId, task)
    this.d.orchestrators.dispatch(projectId, { type: 'task-deleted', taskId, at: stamp() })
    this.goals.finishGoals(projectId)
  }

  // Stops the task's builder, checks and test run and throws its worktree and branch away.
  async discardWork(projectId: string, task: OrchestratorTask): Promise<void> {
    const molyTask = this.d.state().tasks.find(({ id }) => id === task.molyTaskId)
    if (!molyTask) return
    const { repoPath } = byId(this.d.state().projects, projectId, 'project')
    const env = await this.d.gitEnv(projectId)
    this.ctx.testRuns.get(task.id)?.abort()
    this.batches.stop(task.id)
    let lock: TaskLock | undefined
    try {
      await this.stopWork(task)
      lock = this.d.sessions.lockTask(molyTask.id, 'orchestrator.discardLocked')
      await lock.stopAdapters()
      await discardWorktreeAndBranch(repoPath, molyTask, env)
      await lock.forget()
    } catch (error) {
      throw new Error(
        t('orchestrator.discardFailed', { title: task.title, message: messageOf(error) }),
        { cause: error }
      )
    } finally {
      lock?.unlock()
    }
  }

  private builderOf(task: OrchestratorTask): { molyTaskId: string; sessionId: string } | null {
    return builderBinding(this.d, task)
  }

  private allowed(
    projectId: string,
    taskId: string,
    refusalOf: (task: OrchestratorTask, now: Date, state: OrchestratorState) => string | null
  ): OrchestratorTask {
    const state = this.d.orchestrators.get(projectId)
    const task = findTask(state, taskId)
    const refusal = refusalOf(task, new Date(), state)
    if (refusal) throw new Error(refusal)
    return task
  }

  ensureRepo(projectId: string): Promise<void> {
    return this.homeRepo.ensureRepo(projectId)
  }

  backToFixing(projectId: string, taskId: string): void {
    this.d.orchestrators.dispatch(projectId, {
      type: 'task-checking',
      taskId,
      phase: 'fixing',
      at: stamp()
    })
  }

  private announceAutoMigration(projectId: string): void {
    const state = this.d.orchestrators.get(projectId)
    if (state.tasksAtOnceMigrated !== 'pending') return
    const sessionId = workConversationId(this.d, projectId)
    if (!sessionId) return
    this.d.sessions.notice(sessionId, t('orchestrator.line.tasksAtOnceAuto'))
    this.d.orchestrators.dispatch(projectId, {
      type: 'tasks-at-once-auto-announced',
      at: stamp()
    })
  }

  private opened(projectId: string, sessionId: string): void {
    this.d.orchestrators.dispatch(projectId, { type: 'session-opened', sessionId, at: stamp() })
    this.announceAutoMigration(projectId)
    this.announceFastModeLapse(projectId)
  }

  private notice(sessionId: string, text: string): void {
    if (this.d.state().sessions.some(({ id }) => id === sessionId))
      this.d.sessions.notice(sessionId, text)
  }

  unchangedMode(projectId: string, task: OrchestratorTask): UnchangedMode {
    return this.mergeAccept.unchangedMode(projectId, task)
  }

  async settleUnchanged(projectId: string, taskId: string, mode: UnchangedMode): Promise<boolean> {
    return this.mergeAccept.settleUnchanged(projectId, taskId, mode)
  }

  private async closeFound(projectId: string, taskId: string): Promise<void> {
    return this.mergeAccept.closeFound(projectId, taskId)
  }

  async merge(
    projectId: string,
    taskId: string,
    by: MergedBy,
    setAside = false
  ): Promise<import('./pipeline-types').MergeOutcome> {
    return this.mergeAccept.merge(projectId, taskId, by, setAside)
  }

  private async followPull(projectId: string, taskId: string): Promise<boolean> {
    return this.mergeAccept.followPull(projectId, taskId)
  }

  private fixesToPush(
    projectId: string,
    taskId: string
  ): import('../../../shared/orchestrator/state').TaskPull | undefined {
    return this.mergeAccept.fixesToPush(projectId, taskId)
  }

  private async pushFixes(projectId: string, taskId: string, number: number): Promise<void> {
    return this.mergeAccept.pushFixes(projectId, taskId, number)
  }

  async mainRunIfDue(projectId: string): Promise<MachineHold | null> {
    if (roomOnThisMac(this.macLimit(), this.d.orchestrators.all()) <= 0) return null
    const state = this.d.orchestrators.get(projectId)
    const beforeSend =
      waitsToSend(state) &&
      state.settings.sendEachTask &&
      (await this.d.pullRequests(projectId)) !== null
    if (!fullRunWanted(state, beforeSend)) return null
    const main = await this.mainTip(projectId)
    const context = { mainCommit: main.commit, beforeSend }
    if (!main.commit || !fullRunDue(this.d.orchestrators.get(projectId), context)) return null
    const entry = await this.d.heavyWork.enter('batchRun')
    if (!entry.admitted) return entry.hold
    this.startMainRun(projectId, main, entry.release)
    return null
  }

  private async mainTip(projectId: string): Promise<MainTip> {
    return this.testing.mainTip(projectId)
  }

  private startMainRun(projectId: string, main: MainTip, release: () => void): void {
    this.testing.startMainRun(projectId, main, release)
  }

  inTurn<T>(work: () => Promise<T>): Promise<T> {
    return this.ctx.inTurn(work)
  }
}
