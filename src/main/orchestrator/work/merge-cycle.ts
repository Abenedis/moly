import {
  awaitsNoChangeDecision,
  mergeable,
  retestsForMerge,
  unblockedReady,
  type UnchangedMode
} from '../../../shared/orchestrator/merging'
import { mergeInFlight, mergeQueue } from '../../../shared/orchestrator/merge-queue'
import { effectiveMergePolicy } from '../../finish/merge-policy'
import { pathList } from '../../../shared/git-paths'
import type { OrchestratorTask } from '../../../shared/orchestrator/state'
import { t } from '../../../renderer/src/strings/t'
import { messageOf } from '../../../shared/errors'
import { sayOnceInConversation, tellWork } from './conversation'
import type { WorkRuntime } from './host'
import { stamp } from './time'
import { WorktreeKept } from './worktree'
import { findTask } from '../views'

export class MergeCycle {
  constructor(private readonly w: WorkRuntime) {}

  async mergeReadyTasks(projectId: string): Promise<void> {
    const waits: string[] = []
    const wait = (title: string, reason: string): void => {
      waits.push(t('orchestrator.autoMergeWaits', { title, reason }))
    }
    const failed = (task: OrchestratorTask, error: unknown): void => {
      if (findTask(this.w.d.orchestrators.get(projectId), task.id).step === 'merged')
        this.w.d.report(messageOf(error))
      else wait(task.title, messageOf(error))
    }
    const waiting = new Set<string>()
    const orchestrator = this.w.d.orchestrators.get(projectId)
    const settling = [
      ...unblockedReady(orchestrator),
      ...orchestrator.tasks.filter(awaitsNoChangeDecision)
    ]
      .map((task) => ({
        task,
        mode: this.w.unchangedMode(projectId, task) as UnchangedMode
      }))
      .filter(({ task, mode }) => task.noChangeFound === undefined || mode === 'close')
    for (const { task, mode } of settling) {
      try {
        await this.w.settleUnchanged(projectId, task.id, mode)
      } catch (error) {
        if (error instanceof WorktreeKept) waits.push(error.message)
        else failed(task, error)
        waiting.add(task.id)
      }
    }
    await this.acceptWaiting(projectId)
    const tried = new Set(waiting)
    for (;;) {
      const state = this.w.d.orchestrators.get(projectId)
      const batch = state.mergeBatch
      if (batch && batch.taskIds.length > 1) {
        this.w.batches.resume(projectId)
        break
      }
      const half = batch ? findTask(state, batch.taskIds[0]) : null
      if (half ? !mergeable(half) : mergeInFlight(state)) break
      const queue = half ? [half] : mergeQueue(state).filter(({ id }) => !tried.has(id))
      const task = queue.at(0)
      if (!task || tried.has(task.id)) break
      if (effectiveMergePolicy(this.w.d.state(), task.molyTaskId ?? '') === 'manual') {
        tried.add(task.id)
        wait(task.title, t('orchestrator.manualPolicy'))
        if (half)
          this.w.d.orchestrators.dispatch(projectId, { type: 'merge-batch-dropped', at: stamp() })
        continue
      }
      try {
        const together = half ? [] : await this.w.batches.next(projectId, queue)
        if (together.length > 1) {
          for (const [id, reason] of await this.w.batches.begin(projectId, together)) {
            tried.add(id)
            wait(findTask(state, id).title, reason)
          }
          continue
        }
        tried.add(task.id)
        const merged = (await this.w.merge(projectId, task.id, 'autopilot')) as {
          kind: string
          differing?: string[]
        }
        if (merged.kind === 'in-the-way')
          wait(
            task.title,
            t('orchestrator.inTheWay.autopilot', { paths: pathList(merged.differing ?? []) })
          )
        const after = findTask(this.w.d.orchestrators.get(projectId), task.id)
        if (half && after.merge)
          this.w.d.orchestrators.dispatch(projectId, {
            type: 'merge-batch-landed',
            base: after.merge.commit,
            at: stamp()
          })
      } catch (error) {
        tried.add(task.id)
        failed(task, error)
      }
      if (half && mergeable(findTask(this.w.d.orchestrators.get(projectId), half.id)))
        this.w.d.orchestrators.dispatch(projectId, { type: 'merge-batch-dropped', at: stamp() })
    }
    sayOnceInConversation(this.w.d, this.w.ctx.mergeWaitsSaid, projectId, waits)
  }

  private async acceptWaiting(projectId: string): Promise<void> {
    const asked = (id: string): boolean =>
      this.w.d.orchestrators.get(projectId).tasks.find((one) => one.id === id)?.acceptAskedAt !==
      undefined
    const marked = this.w.d.orchestrators
      .get(projectId)
      .tasks.filter(({ acceptAskedAt }) => acceptAskedAt !== undefined)
    const retesting = (id: string): boolean => {
      const task = this.w.d.orchestrators.get(projectId).tasks.find((one) => one.id === id)
      return task !== undefined && retestsForMerge(task)
    }
    for (const { id, title } of marked) {
      if (!asked(id) || retesting(id)) continue
      const refused = (reason: string): void =>
        tellWork(this.w.d, projectId, t('orchestrator.acceptAskedRefused', { title, reason }))
      try {
        const order = this.w.acceptable(projectId, id)
        if (this.w.agentsAtWork(order)) continue
        try {
          const inTheWay = (await this.w.acceptInOrder(projectId, order)) as {
            files: string[]
          } | null
          if (inTheWay)
            refused(t('orchestrator.inTheWay.autopilot', { paths: pathList(inTheWay.files) }))
        } catch (error) {
          if (this.w.agentsAtWork(order)) continue
          throw error
        }
      } catch (error) {
        const task = this.w.d.orchestrators.get(projectId).tasks.find((one) => one.id === id)
        if (task?.step === 'merged') this.w.d.report(messageOf(error))
        else refused(messageOf(error))
      }
      if (retesting(id)) continue
      const after = this.w.d.orchestrators.get(projectId).tasks.find((one) => one.id === id)
      if (after?.step === 'checking' && !after.pull)
        refused(t('orchestrator.acceptAskedBackToChecks'))
      if (asked(id))
        this.w.d.orchestrators.dispatch(projectId, {
          type: 'task-accept-dropped',
          taskId: id,
          at: stamp()
        })
    }
  }
}
