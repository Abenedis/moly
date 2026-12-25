import { messageOf } from '../../../shared/errors'
import { stopKindOf } from '../../limits/live-event'
import type { OrchestratorTask } from '../../../shared/orchestrator/state'
import { afterBuilderTurn, notStartedReason, workingTask } from '../flow'
import { t } from '../../../renderer/src/strings/t'
import { stamp } from './time'
import type { TurnEndHost } from './turn-end-host'
import type { TurnEnd } from '../../../shared/types'

export class TurnEndHandler {
  constructor(private readonly host: TurnEndHost) {}

  async onTurnEnd(turn: TurnEnd): Promise<void> {
    const state = this.host.d.state()
    const session = state.sessions.find(({ id }) => id === turn.sessionId)
    const molyTask = state.tasks.find(({ id }) => id === session?.taskId)
    if (session && molyTask?.orchestratorHome) {
      if (session.checker) await this.host.planChecked(session.id)
      else this.host.plannerTurnEnded(molyTask.projectId, turn, session.agent)
      return
    }
    if (!session || !molyTask || !this.host.d.orchestrators.canAct(molyTask.projectId)) return
    const { projectId } = molyTask
    const fixing = this.host.sentPulls.fixedBy(projectId, molyTask.id)
    if (fixing !== null) {
      if (molyTask.builderSessionId !== turn.sessionId) return
      const outcome = afterBuilderTurn(turn, session.agent)
      if (outcome === 'working') return
      if (outcome !== 'built' && session.pausedUntil) return
      const failure =
        outcome === 'built'
          ? null
          : outcome === 'not-started'
            ? notStartedReason(session.agent, turn.error)
            : t('orchestrator.sentPull.fixStuck')
      await this.host
        .inTurn(() => this.host.sentPulls.fixTurnEnded(projectId, fixing, failure))
        .catch((error: unknown) => this.host.d.report(messageOf(error)))
      return
    }
    const task = workingTask(this.host.d.orchestrators.get(projectId), molyTask.id)
    if (!task) return
    if (session.checker) {
      if (task.step !== 'checking') return
      if (afterBuilderTurn(turn, session.agent) === 'connection')
        this.waitForConnection(projectId, task)
      else await this.host.advance(projectId, task.id, 'checker')
      return
    }
    if (molyTask.builderSessionId !== turn.sessionId) return
    const outcome = afterBuilderTurn(turn, session.agent)
    if (outcome === 'working') return
    if (outcome !== 'built' && session.pausedUntil) {
      this.host.d.orchestrators.dispatch(projectId, {
        type: 'task-waits',
        taskId: task.id,
        until: session.pausedUntil,
        at: stamp()
      })
      return
    }
    if (outcome === 'connection') this.waitForConnection(projectId, task)
    else if (outcome === 'stuck' || outcome === 'not-started') {
      if (outcome === 'not-started' && this.host.leaving()) return
      const reason =
        outcome === 'not-started' ? notStartedReason(session.agent, turn.error) : undefined
      this.host.d.orchestrators.dispatch(projectId, {
        type: 'task-stuck',
        taskId: task.id,
        kind: stopKindOf(turn.error, session.agent),
        reason,
        at: stamp()
      })
      void this.host.slotFreed(projectId)
    } else if (task.step === 'building') await this.host.built(projectId, task.id, turn.sessionId)
    else await this.host.advance(projectId, task.id, 'builder')
  }

  async connectionBack(projectIds: readonly string[]): Promise<void> {
    for (const projectId of projectIds) {
      if (this.host.ctx.disposed || !this.host.d.orchestrators.canAct(projectId)) continue
      const waiting = this.host.d.orchestrators
        .get(projectId)
        .tasks.filter(({ status }) => status === 'waits-connection')
      for (const { id } of waiting) {
        await this.host
          .inTurn(async () => {
            const task = this.host.d.orchestrators.get(projectId).tasks.find((one) => one.id === id)
            if (task?.status !== 'waits-connection') return
            const builder = this.host.builderOf(task)
            if (
              task.step === 'building' &&
              builder &&
              this.host.builderBusy(builder.sessionId, 'checker')
            )
              this.host.resumeTask(projectId, id)
            else await this.host.retryNow(projectId, id)
          })
          .catch((error: unknown) => this.host.d.report(messageOf(error)))
        await this.host.startQueued(projectId)
      }
      if (this.host.ctx.disposed) return
      await this.host.inTurn(() => this.host.stalls.retryStuck(projectId, true))
      await this.host.startQueued(projectId)
    }
  }

  private waitForConnection(projectId: string, task: OrchestratorTask): void {
    this.host.d.orchestrators.dispatch(projectId, {
      type: 'task-waits-connection',
      taskId: task.id,
      at: stamp()
    })
  }
}
