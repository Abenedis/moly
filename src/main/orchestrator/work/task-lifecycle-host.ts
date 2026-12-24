import type { WorkPipelineHost } from './pipeline-host'
import type { CheckingTrigger } from '../../../shared/orchestrator/checking'
import type { OrchestratorTask } from '../../../shared/orchestrator/state'
import type {
  CreateSessionOptions,
  FreshChecks,
  Session,
  SkillFlow,
  SkillFlowKind
} from '../../../shared/types'
export type TaskLifecycleHost = WorkPipelineHost & {
  built(projectId: string, taskId: string, builderId: string): Promise<void>
  test(projectId: string, taskId: string): void
  advance(projectId: string, taskId: string, trigger: CheckingTrigger): void
  carryOn(
    projectId: string,
    task: OrchestratorTask,
    text?: string
  ): Promise<void>
  retestDependents(projectId: string, mergedId: string): Promise<void>
  failedStart(projectId: string, task: OrchestratorTask, error: unknown): void
  freshFlow(
    name: string | null,
    kind: SkillFlowKind,
    fresh: FreshChecks
  ): Promise<Pick<CreateSessionOptions, 'skillFlowId' | 'freshChecks'>>
  namedFlow(name: string | null, kind: SkillFlowKind): Promise<SkillFlow | null>
  reachFastMode(sessions: readonly Session[], value: 'on' | 'off'): void
}