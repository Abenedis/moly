import type { HeavyKind } from '../../../shared/core-budget'
import type { PullRequestsView } from '../../../shared/pull-requests'
import { NO_PULL_REQUESTS } from '../../../shared/pull-requests'
import { FullRunQueue } from '../full-run-queue'
import type { WorkDeps } from './deps'

export class WorkContext {
  serial: Promise<unknown> = Promise.resolve()
  readonly testRuns = new Map<string, AbortController>()
  readonly testing = new Map<string, Promise<void>>()
  readonly fullRuns = new FullRunQueue()
  readonly mainRuns = new Map<string, { stop: AbortController; done: Promise<void> }>()
  readonly advancing = new Map<string, Promise<void>>()
  readonly moves = new Set<Promise<void>>()
  readonly moveTails = new Map<string, Promise<void>>()
  readonly linearSaid = new Map<string, string>()
  readonly mainUnreadSaid = new Map<string, string[]>()
  readonly leftoversSaid = new Map<string, string[]>()
  readonly leftoversRemoving = new Map<string, Set<string>>()
  disposed = false
  pulls: PullRequestsView = NO_PULL_REQUESTS
  readonly limitsSaid = new Map<string, string[]>()
  readonly mergeWaitsSaid = new Map<string, string[]>()
  readonly roomWaits = new Map<string, () => void>()

  constructor(readonly deps: WorkDeps) {}

  inTurn<T>(work: () => Promise<T>): Promise<T> {
    const next = this.serial.then(work)
    this.serial = next.catch(() => undefined)
    return next
  }

  leaving(): boolean {
    return this.disposed || this.deps.sessions.quitSignal.aborted
  }

  disposeTimers(): void {
    for (const drop of this.roomWaits.values()) drop()
    this.roomWaits.clear()
  }

  retryWhenRoom(
    projectId: string,
    kind: HeavyKind,
    startQueued: (projectId: string) => Promise<void>
  ): void {
    if (this.disposed) return
    const drop = this.deps.heavyWork.whenRoom(projectId, kind, () => {
      this.roomWaits.delete(projectId)
      if (this.deps.orchestrators.canAct(projectId)) void startQueued(projectId)
    })
    this.roomWaits.set(projectId, drop)
  }
}
