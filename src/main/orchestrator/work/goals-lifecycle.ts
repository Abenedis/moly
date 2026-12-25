import { randomUUID } from 'node:crypto'
import {
  finishedGoals,
  goalSummary,
  lessonProposals,
  sinceDue,
  sinceSummary
} from '../../../shared/orchestrator/summaries'
import { goalEvent, type GoalInput } from '../flow'
import type { WorkDeps } from './deps'
import { stamp } from './time'

export class GoalsLifecycle {
  constructor(private readonly d: WorkDeps) {}

  newGoal(projectId: string, input: GoalInput): string {
    const goalId = randomUUID()
    this.d.orchestrators.dispatch(projectId, goalEvent(input, goalId, stamp()))
    return goalId
  }

  summarise(projectId: string, opened: boolean): void {
    const state = this.d.orchestrators.get(projectId)
    const now = new Date()
    const kind = sinceDue(state, now, opened)
    const summary = kind && sinceSummary(state, now)
    if (kind && summary)
      this.d.orchestrators.dispatch(projectId, {
        type: 'since-summarised',
        kind,
        summary,
        at: stamp()
      })
  }

  finishGoals(projectId: string): void {
    for (const goal of finishedGoals(this.d.orchestrators.get(projectId))) {
      const state = this.d.orchestrators.get(projectId)
      const at = stamp()
      this.d.orchestrators.dispatch(projectId, {
        type: 'goal-finished',
        goalId: goal.id,
        summary: goalSummary(state, goal, at),
        lessons: lessonProposals(state, goal, randomUUID),
        at
      })
    }
  }
}
