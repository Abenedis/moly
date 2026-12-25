import type { WorkRuntime } from './host'
import type { GoalsLifecycle } from './goals-lifecycle'
import type { TestProgressBoard } from '../test-progress-board'

export type WorkPipelineHost = WorkRuntime & {
  goals: GoalsLifecycle
  liveTests: TestProgressBoard
  leaving(): boolean
  notice(sessionId: string, text: string): void
  builderOf(task: import('../../../shared/orchestrator/state').OrchestratorTask): {
    molyTaskId: string
    sessionId: string
  } | null
  stuckOn(
    projectId: string,
    taskId: string,
    error: unknown,
    agent?: import('../../../shared/types').AgentKind
  ): void
  retryStuckSoon(projectId: string): void
  promptQueued(sessionId: string): boolean
  builderBusy(
    builderId: string,
    trigger: import('../../../shared/orchestrator/checking').CheckingTrigger
  ): boolean
  setUp(
    projectId: string,
    task: import('../../../shared/orchestrator/state').OrchestratorTask,
    molyTask: import('../../../shared/types').Task,
    builderId: string,
    cause: 'new' | 'missingCommand' | null,
    room: import('./pipeline-types').TestRoom
  ): Promise<string | null>
  dependencies(
    projectId: string,
    molyTask: import('../../../shared/types').Task
  ): Promise<Awaited<ReturnType<typeof import('../project-setup').readWorktreeDependencies>>>
  slotFreed(projectId: string): Promise<void>
  allowed(
    projectId: string,
    taskId: string,
    refusalOf: (
      task: import('../../../shared/orchestrator/state').OrchestratorTask,
      now: Date,
      state: import('../../../shared/orchestrator/state').OrchestratorState
    ) => string | null
  ): import('../../../shared/orchestrator/state').OrchestratorTask
  backToFixing(projectId: string, taskId: string): void
}

export type TurnAdvanceHost = WorkPipelineHost & {
  carryOn(
    projectId: string,
    task: import('../../../shared/orchestrator/state').OrchestratorTask,
    text?: string
  ): Promise<void>
  test(projectId: string, taskId: string): void
}

export type TestingHost = WorkPipelineHost & {
  carryOn(
    projectId: string,
    task: import('../../../shared/orchestrator/state').OrchestratorTask,
    text?: string
  ): Promise<void>
  advance(
    projectId: string,
    taskId: string,
    trigger: import('../../../shared/orchestrator/checking').CheckingTrigger
  ): Promise<void>
}

export type MergeAcceptHost = WorkPipelineHost & {
  retestDependents(projectId: string, mergedId: string): Promise<void>
  test(projectId: string, taskId: string): void
  carryOn(
    projectId: string,
    task: import('../../../shared/orchestrator/state').OrchestratorTask,
    text?: string
  ): Promise<void>
  advance(
    projectId: string,
    taskId: string,
    trigger: import('../../../shared/orchestrator/checking').CheckingTrigger
  ): Promise<void>
  mainTip(projectId: string): Promise<{ repoPath: string; commit: string }>
}
