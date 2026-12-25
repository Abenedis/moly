import type { WorkContext } from './context'
import type { WorkDeps } from './deps'
import type { UnchangedMode } from '../../../shared/orchestrator/merging'
import type {
  MergedBy,
  OrchestratorState,
  OrchestratorTask
} from '../../../shared/orchestrator/state'
export type AcceptSendHost = {
  readonly d: WorkDeps
  readonly ctx: WorkContext
  inTurn<T>(work: () => Promise<T>): Promise<T>
  merge(
    projectId: string,
    taskId: string,
    by: MergedBy,
    setAside?: boolean
  ): Promise<{ kind: string; differing?: string[] }>
  settleUnchanged(projectId: string, taskId: string, mode: UnchangedMode): Promise<boolean>
  unchangedMode(projectId: string, task: OrchestratorTask): UnchangedMode
  closeFound(projectId: string, taskId: string): Promise<void>
  allowed(
    projectId: string,
    taskId: string,
    refusalOf: (task: OrchestratorTask, now: Date, state: OrchestratorState) => string | null
  ): OrchestratorTask
  carryOn(projectId: string, task: OrchestratorTask, text?: string): Promise<void>
  followPull(projectId: string, taskId: string): Promise<boolean>
  stopMergeBatch(taskId: string): void
}
