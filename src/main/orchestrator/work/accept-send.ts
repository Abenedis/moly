import { CommandRefusal } from '../../../shared/localized-error'
import { byId } from '../../../shared/by-id'
import { messageOf } from '../../../shared/errors'
import { acceptOrder, noUndoRecord, undoStep } from '../../../shared/orchestrator/merging'
import { waitsOnPull } from '../../../shared/orchestrator/pulls'
import { READY_BRANCH } from '../../../shared/orchestrator/landing'
import { sendRefusal } from '../../../shared/orchestrator/full-run'
import { followed } from '../../../shared/orchestrator/sent-pulls'
import {
  checkSplit,
  readyToSend,
  type Carries,
  type SentPull
} from '../../../shared/orchestrator/sending'
import type { PullRequest, PullRequestsView } from '../../../shared/pull-requests'
import type { FilesInTheWay, UndoMergeOutcome } from '../../../shared/types'
import type { OrchestratorTask } from '../../../shared/orchestrator/state'
import { defaultBranchOf } from '../../finish/merge-policy'
import { branchTip, gitFailureReason, repoBaseRef } from '../../git'
import { heldTips, mergeTips, readUndoFacts, takeOut } from '../local-merge'
import { fetchTarget, pushCommit, type PullRequestGh } from '../pull-request'
import { unchangedRefusal } from '../commands'
import { findTask } from '../views'
import { t, tEnglish } from '../../../renderer/src/strings/t'
import { stamp } from './time'
import type { AcceptSendHost } from './accept-send-host'
import type { SentPulls } from '../sent-pulls'

export class AcceptSend {
  constructor(
    private readonly host: AcceptSendHost,
    private readonly sentPulls: SentPulls
  ) {}

  async acceptInOrder(
    projectId: string,
    order: readonly OrchestratorTask[],
    setAsideFor?: string
  ): Promise<FilesInTheWay | null> {
    for (const { id } of order) {
      const task = findTask(this.host.d.orchestrators.get(projectId), id)
      if (task.step !== 'ready') return null
      if (task.noChangeFound) {
        await this.host.closeFound(projectId, id)
        return null
      }
      if (await this.host.settleUnchanged(projectId, id, this.host.unchangedMode(projectId, task)))
        continue
      this.host.stopMergeBatch(id)
      const merged = await this.host.merge(projectId, id, 'author', setAsideFor === id)
      if (merged.kind === 'in-the-way')
        return { taskId: id, title: task.title, files: merged.differing ?? [] }
      if (merged.kind !== 'merged') return null
    }
    return null
  }

  acceptable(projectId: string, taskId: string): OrchestratorTask[] {
    const accepted = acceptOrder(this.host.d.orchestrators.get(projectId), taskId)
    if ('refusal' in accepted) throw new Error(accepted.refusal)
    return accepted.order
  }

  agentsAtWork(order: readonly OrchestratorTask[]): boolean {
    return order.some(
      ({ molyTaskId }) => molyTaskId !== null && this.host.d.sessions.taskBusy(molyTaskId)
    )
  }

  async closeUnchanged(projectId: string, taskId: string): Promise<void> {
    await this.host.inTurn(async () => {
      this.host.allowed(projectId, taskId, unchangedRefusal)
      await this.host.closeFound(projectId, taskId)
    })
  }

  async sendBackUnchanged(projectId: string, taskId: string): Promise<void> {
    await this.host.inTurn(async () => {
      this.host.allowed(projectId, taskId, unchangedRefusal)
      this.backToFixing(projectId, taskId)
      await this.host.carryOn(
        projectId,
        findTask(this.host.d.orchestrators.get(projectId), taskId),
        tEnglish('orchestrator.agent.noChangeSentBack')
      )
    })
  }

  undoMerge(projectId: string, taskId: string, revert: boolean): Promise<UndoMergeOutcome> {
    return this.host.inTurn(async () => {
      const task = findTask(this.host.d.orchestrators.get(projectId), taskId)
      const { merge, title } = task
      if (!merge) throw new Error(noUndoRecord(task))
      const { repoPath } = byId(this.host.d.state().projects, projectId, 'project')
      const env = await this.host.d.gitEnv(projectId)
      const facts = await readUndoFacts(repoPath, merge, env)
      const decided = undoStep(this.host.d.orchestrators.get(projectId), taskId, facts)
      if ('refusal' in decided) throw new Error(decided.refusal)
      if (decided.step === 'revert' && !revert) return 'needs-revert'
      const { target, branch } = merge
      let done: boolean
      try {
        done = await takeOut(repoPath, merge, decided.step, env)
      } catch (error) {
        throw new Error(
          t('orchestrator.undo.failed', { title, target, reason: gitFailureReason(error) }),
          { cause: error }
        )
      }
      if (!done)
        throw new CommandRefusal(t('orchestrator.undo.refused.revertConflict', { title, target }))
      this.host.d.orchestrators.dispatch(projectId, {
        type: 'merge-undone',
        taskId,
        how: decided.step,
        branch,
        target,
        at: stamp()
      })
      return 'undone'
    })
  }

  async sendingCarries(projectId: string): Promise<Carries> {
    const { repoPath, env, start } = await this.sendingFrom(projectId)
    return this.carries(projectId, repoPath, start, env)
  }

  sendPulls(projectId: string, split: readonly (readonly string[])[]): Promise<SentPull[]> {
    return this.host.inTurn(async () => {
      const { gh, repoPath, env, target, start } = await this.sendingFrom(projectId)
      const state = this.host.d.orchestrators.get(projectId)
      const checked = checkSplit(state, await this.carries(projectId, repoPath, start, env), split)
      if ('refusal' in checked) throw new Error(checked.refusal)
      const tested = await branchTip(repoPath, READY_BRANCH, env)
      for (const task of checked.groups.flatMap(({ tasks }) => tasks)) {
        const refusal = sendRefusal(state, task, tested)
        if (refusal) throw new Error(refusal)
      }
      const built: {
        group: import('../../../shared/orchestrator/sending').SendGroup
        commit: string
      }[] = []
      for (const group of checked.groups) {
        const tips = group.tasks.map(({ id, merge }) => ({
          id,
          branch: merge.branch,
          tip: merge.tip
        }))
        const result = await mergeTips(repoPath, start, target, tips, env)
        if ('conflict' in result)
          throw new Error(
            tEnglish('orchestrator.send.conflict', {
              title: findTask(state, result.conflict).title,
              group: group.title,
              target
            })
          )
        built.push({ group, commit: result.commit })
      }
      const sent: SentPull[] = []
      for (const { group, commit } of built) {
        const taskIds = group.tasks.map(({ id }) => id)
        try {
          const branch = `${READY_BRANCH}-${commit.slice(0, 12)}`
          await pushCommit(repoPath, commit, branch, env)
          const body = group.tasks
            .map(({ title, outcome }) => tEnglish('orchestrator.send.bodyTask', { title, outcome }))
            .join('\n')
          const { number, url } = await gh.open({ branch, target, title: group.title, body })
          const at = stamp()
          this.host.d.orchestrators.dispatch(projectId, {
            type: 'group-sent',
            group: {
              number,
              url,
              branch,
              target,
              head: commit,
              pushedAt: at,
              taskIds,
              remarks: 0,
              failedRounds: 0
            },
            at
          })
          sent.push({ title: group.title, url, taskIds })
        } catch (error) {
          if (sent.length === 0) throw error
          throw new Error(
            tEnglish('orchestrator.send.partly', {
              title: group.title,
              reason: messageOf(error),
              opened: sent.map(({ title, url }) => `${title} (${url})`).join(', ')
            }),
            { cause: error }
          )
        }
      }
      this.host.d.readPulls(projectId)
      return sent
    })
  }

  async mergeSent(projectId: string, number: number): Promise<void> {
    await this.host.inTurn(() => this.sentPulls.merge(projectId, number, this.openPulls(projectId)))
  }

  fixSent(projectId: string, number: number, taskId: string): Promise<void> {
    return this.host.inTurn(() =>
      this.sentPulls.assignFix(projectId, number, taskId, this.openPulls(projectId))
    )
  }

  sentBranches(projectId: string): string[] {
    return this.host.d.orchestrators.canAct(projectId) ? this.sentPulls.branches(projectId) : []
  }

  async pullsRead(view: PullRequestsView): Promise<string[]> {
    this.host.ctx.pulls = view
    const queued: string[] = []
    for (const projectId of Object.keys(view.repositories)) {
      if (this.host.ctx.disposed || !this.host.d.orchestrators.canAct(projectId)) continue
      if (view.repositories[projectId]?.kind !== 'read') continue
      const { tasks, sent } = this.host.d.orchestrators.get(projectId)
      if (!tasks.some(waitsOnPull) && !sent.some(followed)) continue
      const moved = await this.host.inTurn(async () => {
        let any = false
        for (const { id } of this.host.d.orchestrators.get(projectId).tasks.filter(waitsOnPull))
          if (await this.host.followPull(projectId, id)) any = true
        if (await this.sentPulls.follow(projectId, this.openPulls(projectId))) any = true
        return any
      })
      if (moved) queued.push(projectId)
    }
    return queued
  }

  openPulls(projectId: string): PullRequest[] {
    const repository = this.host.ctx.pulls.repositories[projectId]
    return repository?.kind === 'read' ? repository.pulls : []
  }

  private backToFixing(projectId: string, taskId: string): void {
    this.host.d.orchestrators.dispatch(projectId, {
      type: 'task-checking',
      taskId,
      phase: 'fixing',
      at: stamp()
    })
  }

  private async sendingFrom(projectId: string): Promise<{
    gh: PullRequestGh
    repoPath: string
    env: NodeJS.ProcessEnv
    target: string
    start: string
  }> {
    const gh = await this.host.d.pullRequests(projectId)
    if (!gh) throw new CommandRefusal(tEnglish('orchestrator.send.refused.noGithub'))
    const { repoPath } = byId(this.host.d.state().projects, projectId, 'project')
    const env = await this.host.d.gitEnv(projectId)
    const target = defaultBranchOf(await repoBaseRef(repoPath, env))
    try {
      return { gh, repoPath, env, target, start: await fetchTarget(repoPath, target, env) }
    } catch (error) {
      throw new Error(
        tEnglish('orchestrator.send.githubUnread', { reason: gitFailureReason(error) }),
        { cause: error }
      )
    }
  }

  private carries(
    projectId: string,
    repoPath: string,
    start: string,
    env: NodeJS.ProcessEnv
  ): Promise<Carries> {
    const tips = readyToSend(this.host.d.orchestrators.get(projectId)).map(({ id, merge }) => ({
      id,
      tip: merge.tip
    }))
    return heldTips(repoPath, tips, start, env)
  }
}
