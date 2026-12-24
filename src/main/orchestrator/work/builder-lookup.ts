import { workingTask } from '../flow'
import type { OrchestratorTask } from '../../../shared/orchestrator/state'
import type { WorkDeps } from './deps'

export function builderTaskForSession(
  deps: WorkDeps,
  sessionId: string
): { projectId: string; task: OrchestratorTask } | null {
  const molyTask = deps
    .state()
    .tasks.find(({ builderSessionId }) => builderSessionId === sessionId)
  if (!molyTask || !deps.orchestrators.canAct(molyTask.projectId)) return null
  const task = workingTask(deps.orchestrators.get(molyTask.projectId), molyTask.id)
  return task ? { projectId: molyTask.projectId, task } : null
}

export function builderBinding(
  deps: WorkDeps,
  task: OrchestratorTask
): { molyTaskId: string; sessionId: string } | null {
  const molyTask = deps.state().tasks.find(({ id }) => id === task.molyTaskId)
  return molyTask?.builderSessionId
    ? { molyTaskId: molyTask.id, sessionId: molyTask.builderSessionId }
    : null
}