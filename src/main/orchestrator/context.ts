import type { HeavyKind } from '../../shared/core-budget'
import type { WorkDeps } from './deps'

// Moly Lab is quitting: the sessions' quitSignal has aborted or this was disposed, in either
// order. The sessions refuse every prompt and removal from then on. What was refused stays as it
// is and is done again when the project is reconciled after the restart, so a failure of its own
// shows up then.
export function workLeaving(disposed: boolean, quitAborted: boolean): boolean {
  return disposed || quitAborted
}

export function disposeRoomWaits(roomWaits: Map<string, () => void>): void {
  for (const drop of roomWaits.values()) drop()
  roomWaits.clear()
}

export function retryWhenRoom(
  deps: Pick<WorkDeps, 'heavyWork' | 'orchestrators'>,
  roomWaits: Map<string, () => void>,
  disposed: boolean,
  projectId: string,
  kind: HeavyKind,
  startQueued: (projectId: string) => Promise<void>
): void {
  if (disposed) return
  const drop = deps.heavyWork.whenRoom(projectId, kind, () => {
    roomWaits.delete(projectId)
    if (deps.orchestrators.canAct(projectId)) void startQueued(projectId)
  })
  roomWaits.set(projectId, drop)
}
