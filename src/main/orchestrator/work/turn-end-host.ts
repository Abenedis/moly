import type { CheckingTrigger } from '../../../shared/orchestrator/checking'
import type { OrchestratorTask } from '../../../shared/orchestrator/state'
import type { AgentKind, TurnEnd } from '../../../shared/types'
import type { WorkContext } from './context'
import type { WorkDeps } from './deps'
import type { SentPulls } from '../sent-pulls'
import type { StallWatch } from '../stall-watch'

export type TurnEndHost = {
  readonly d: WorkDeps
  readonly ctx: WorkContext
  leaving(): boolean
  inTurn<T>(work: () => Promise<T>): Promise<T>
  planChecked(sessionId: string): Promise<boolean>
  plannerTurnEnded(projectId: string, turn: TurnEnd, agent: AgentKind): void
  readonly sentPulls: SentPulls
  advance(projectId: string, taskId: string, trigger: CheckingTrigger): Promise<void>
  built(projectId: string, taskId: string, builderId: string): Promise<void>
  builderOf(task: OrchestratorTask): { molyTaskId: string; sessionId: string } | null
  builderBusy(builderId: string, trigger: CheckingTrigger): boolean
  retryNow(projectId: string, taskId: string): Promise<void>
  slotFreed(projectId: string): Promise<void>
  resumeTask(projectId: string, taskId: string): void
  readonly stalls: StallWatch
  startQueued(projectId: string): Promise<void>
}
