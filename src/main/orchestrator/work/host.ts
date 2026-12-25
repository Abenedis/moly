import type { HeavyKind } from '../../../shared/core-budget'
import type {
  CreateSessionOptions,
  AppState,
  FreshChecks,
  SkillFlowKind,
  AgentKind
} from '../../../shared/types'
import type { LimitReached } from '../../../shared/orchestrator/spend'
import type { MachineHold } from '../../../shared/core-budget'
import type { TaskLimit } from '../../../shared/task-limit'
import type { OrchestratorTask, MergedBy } from '../../../shared/orchestrator/state'
import type { WorkDeps } from './deps'
import type { WorkContext } from './context'
import type { MergeBatchRuns } from '../merge-batch-run'

export type WorkRuntime = {
  readonly d: WorkDeps
  readonly ctx: WorkContext
  readonly batches: MergeBatchRuns
  inTurn<T>(work: () => Promise<T>): Promise<T>
  macLimit(): TaskLimit
  homeTask(projectId: string): AppState['tasks'][number] | undefined
  homeSession(projectId: string, agent: AgentKind, options: CreateSessionOptions): Promise<string>
  catchUpHome(projectId: string): Promise<void>
  freshFlow(
    name: string | null,
    kind: SkillFlowKind,
    fresh: FreshChecks
  ): Promise<Pick<CreateSessionOptions, 'skillFlowId' | 'freshChecks'>>
  ensureRepo(projectId: string): Promise<void>
  readyTip(projectId: string, cwd: string, env: NodeJS.ProcessEnv): Promise<string>
  promptQueued(sessionId: string): boolean
  start(projectId: string, task: OrchestratorTask, carryOnText?: string): Promise<void>
  continueHeld(projectId: string, reached: readonly LimitReached[]): Promise<MachineHold | null>
  takeOverHeld(projectId: string, reached: readonly LimitReached[]): Promise<void>
  mainRunIfDue(projectId: string): Promise<MachineHold | null>
  discardWork(projectId: string, task: OrchestratorTask): Promise<void>
  isEmptyLeftover(
    projectId: string,
    molyTask: AppState['tasks'][number],
    removing: boolean
  ): Promise<boolean>
  reportMachineHeld(projectId: string, hold: MachineHold | null): void
  merge(projectId: string, taskId: string, by: MergedBy): Promise<unknown>
  unchangedMode(projectId: string, task: OrchestratorTask): unknown
  settleUnchanged(projectId: string, taskId: string, mode: unknown): Promise<boolean>
  acceptable(projectId: string, taskId: string): OrchestratorTask[]
  agentsAtWork(order: readonly OrchestratorTask[]): boolean
  acceptInOrder(projectId: string, order: OrchestratorTask[]): Promise<unknown>
  announceFastModeLapse(projectId: string): void
  retryWhenRoom(projectId: string, kind: HeavyKind): void
  startQueued(projectId: string): Promise<void>
}
