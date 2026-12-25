import { randomUUID } from 'node:crypto'
import type { AgentKind, TurnEnd } from '../../../shared/types'
import { checksUnattended } from '../../work/fresh-checks'
import { chainOf } from '../../work/chain'
import { hasWorkRunning, isLiveSession } from '../../../shared/sessions'
import {
  orchestratorConversation,
  plannedBy,
  plannerName,
  plannerPrompt,
  stalePlanners
} from '../flow'
import {
  planCheckEvents,
  planCheckOutcome,
  planDocument,
  planDocumentPath
} from '../../../shared/orchestrator/plan-check'
import type {
  OrchestratorGoal,
  PlannedTask,
  PlanFailure,
  PlanHold
} from '../../../shared/orchestrator/state'
import { afterBuilderTurn } from '../flow'
import { messageOf } from '../../../shared/errors'
import { removeInWorktree, writeAtomicInWorktree } from '../../worktree-fs'
import { t } from '../../../renderer/src/strings/t'
import type { WorkRuntime } from './host'
import { stamp } from './time'

export class PlanningService {
  constructor(private readonly w: WorkRuntime) {}

  async planWaiting(
    projectId: string,
    needsPlanner: (plannerSessionId: string | null) => boolean
  ): Promise<void> {
    if (!this.w.d.orchestrators.canAct(projectId)) return
    for (const goal of this.w.d.orchestrators.get(projectId).goals) {
      if (goal.plan.state !== 'planning' || !needsPlanner(goal.plan.plannerSessionId)) continue
      const state = this.w.d.state()
      const planner = orchestratorConversation(state, goal.plan.plannerSessionId)
      const held = state.sessions.find(({ id }) => id === planner)
      if (held?.quitWork)
        await this.w.d.sessions.resumeQuitWork(held.id).catch((error: unknown) => {
          if (!this.w.ctx.leaving()) this.failPlan(projectId, goal.id, 'stopped', error)
        })
      else if (goal.heldAt === undefined) await this.startPlanner(projectId, goal)
    }
    this.removePlanners(projectId)
  }

  async startPlanner(projectId: string, goal: OrchestratorGoal, changes?: string): Promise<void> {
    const prompt =
      changes === undefined ? plannerPrompt(goal) : `${plannerPrompt(goal)}\n\n${changes}`
    try {
      const sessionId = await this.plannerSession(projectId, goal)
      this.w.d.orchestrators.dispatch(projectId, {
        type: 'planner-started',
        goalId: goal.id,
        sessionId,
        at: stamp()
      })
      await this.w.d.sessions.sendPrompt(sessionId, prompt)
    } catch (error) {
      if (changes !== undefined || !this.w.ctx.leaving())
        this.failPlan(projectId, goal.id, 'not-started', error)
    }
    this.removePlanners(projectId)
  }

  async plannerSession(projectId: string, goal: OrchestratorGoal): Promise<string> {
    const { planChecks, whoBuilds } = this.w.d.orchestrators.get(projectId).settings
    const { agent, model, effort } = whoBuilds.planner
    await this.w.catchUpHome(projectId)
    const flow = await this.w.freshFlow(planChecks, 'plan', {
      document: planDocumentPath(goal.id)
    })
    const options = {
      ...this.w.d.startOptions(projectId, agent),
      ...flow,
      model,
      effort,
      planner: true
    }
    const sessionId = await this.w.homeSession(projectId, agent, options)
    this.w.d.sessions.renameSession(sessionId, plannerName(goal))
    return sessionId
  }

  async writePlan(
    projectId: string,
    goal: OrchestratorGoal,
    tasks: readonly PlannedTask[]
  ): Promise<void> {
    const home = this.w.homeTask(projectId)
    if (!home) throw new Error(t('orchestrator.noHome'))
    await writeAtomicInWorktree(
      home.worktreePath,
      planDocumentPath(goal.id),
      Buffer.from(planDocument(goal.text, tasks)),
      0o644
    )
  }

  async startPlanCheck(projectId: string, plannerId: string): Promise<void> {
    const goal = plannedBy(
      this.w.d.state(),
      this.w.d.orchestrators.get(projectId),
      plannerId,
      'checking'
    )
    if (!goal) return
    try {
      await this.w.d.checks.built(plannerId, { title: plannerName(goal) })
    } catch (error) {
      this.w.d.report(messageOf(error))
      await this.w.inTurn(async () => {
        const plan = this.w.d.orchestrators
          .get(projectId)
          .goals.find(({ id }) => id === goal.id)?.plan
        if (plan?.state === 'checking')
          await this.holdCheckedPlan(projectId, goal.id, plan.plannerSessionId, 'check-stopped')
      })
      return
    }
    await this.checkPlans(projectId)
  }

  async holdCheckedPlan(
    projectId: string,
    goalId: string,
    plannerSessionId: string | null,
    why: PlanHold
  ): Promise<void> {
    this.w.d.orchestrators.dispatch(projectId, { type: 'plan-held', goalId, why, at: stamp() })
    await this.endPlanCheck(projectId, goalId, plannerSessionId)
  }

  async checkPlans(projectId: string): Promise<void> {
    if (!this.w.d.orchestrators.canAct(projectId)) return
    const used = await this.w.inTurn(async () => {
      try {
        return await this.settlePlanChecks(projectId)
      } catch (error) {
        this.w.d.report(messageOf(error))
        return false
      }
    })
    if (used) await this.w.startQueued(projectId)
  }

  private async settlePlanChecks(projectId: string): Promise<boolean> {
    let used = false
    for (const goal of this.w.d.orchestrators.get(projectId).goals) {
      if (goal.plan.state !== 'checking') continue
      const { sessions } = this.w.d.state()
      const plannerId = orchestratorConversation(this.w.d.state(), goal.plan.plannerSessionId)
      const planner = sessions.find(({ id }) => id === plannerId)
      const outcome = planner
        ? planCheckOutcome(
            planner.work?.items ?? [],
            goal.plan.priorItem,
            checksUnattended(planner, this.w.d.state())
          )
        : 'stopped'
      const events = planCheckEvents(
        this.w.d.orchestrators.get(projectId),
        goal.id,
        outcome,
        stamp(),
        randomUUID
      )
      for (const event of events) this.w.d.orchestrators.dispatch(projectId, event)
      if (events[0]?.type === 'tasks-planned') used = true
      if (events[0]?.type === 'tasks-planned' || events[0]?.type === 'plan-held')
        await this.endPlanCheck(projectId, goal.id, goal.plan.plannerSessionId)
    }
    return used
  }

  async endPlanCheck(
    projectId: string,
    goalId: string,
    plannerSessionId: string | null
  ): Promise<void> {
    const { sessions } = this.w.d.state()
    const planner = sessions.find(
      ({ id }) => id === orchestratorConversation(this.w.d.state(), plannerSessionId)
    )
    if (planner)
      for (const session of sessions)
        if (session.checker?.chain === chainOf(planner) && isLiveSession(session))
          void this.w.d.sessions
            .removeAfterTurn(session.id)
            .catch((error: unknown) => this.w.d.report(messageOf(error)))
    const home = this.w.homeTask(projectId)
    if (!home) return
    try {
      await removeInWorktree(home.worktreePath, planDocumentPath(goalId))
    } catch (error) {
      this.w.d.report(messageOf(error))
    }
  }

  plannerTurnEnded(projectId: string, turn: TurnEnd, agent: AgentKind): void {
    const outcome = afterBuilderTurn(turn, agent)
    if (
      outcome === 'working' ||
      outcome === 'not-started' ||
      !this.w.d.orchestrators.canAct(projectId)
    )
      return
    if (this.w.promptQueued(turn.sessionId)) return
    void this.w.inTurn(async () => {
      const goal = plannedBy(
        this.w.d.state(),
        this.w.d.orchestrators.get(projectId),
        turn.sessionId
      )
      if (goal) this.failPlan(projectId, goal.id, outcome === 'built' ? 'no-plan' : 'stopped')
      this.removePlanners(projectId, turn.sessionId)
    })
  }

  removePlanners(projectId: string, ended?: string): void {
    if (this.w.ctx.leaving()) return
    for (const planner of stalePlanners(this.w.d.state(), this.w.d.orchestrators.get(projectId))) {
      if (planner.id !== ended && hasWorkRunning(planner)) continue
      void this.w.d.sessions.removeAfterTurn(planner.id).catch((error: unknown) => {
        if (!this.w.ctx.leaving()) this.w.d.report(messageOf(error))
      })
    }
  }

  failPlan(projectId: string, goalId: string, reason: PlanFailure, error?: unknown): void {
    const goal = this.w.d.orchestrators.get(projectId).goals.find(({ id }) => id === goalId)
    if (goal?.plan.state === 'planning')
      this.w.d.orchestrators.dispatch(projectId, {
        type: 'plan-failed',
        goalId,
        reason,
        at: stamp()
      })
    if (error !== undefined) this.w.d.report(messageOf(error))
  }
}
