import { randomUUID } from 'node:crypto'
import { byId } from '../../../shared/by-id'
import { messageOf } from '../../../shared/errors'
import type { AutoRetryCause } from '../../../shared/orchestrator/state'
import { hasFreeAccount } from '../../../shared/start-accounts'
import { FABLE_RUN, sameRun, type Run } from '../../../shared/orchestrator/builders'
import { fixesFailedE2e } from '../../../shared/orchestrator/full-run'
import { landingOf, READY_BRANCH } from '../../../shared/orchestrator/landing'
import { roomOnThisMac, roomToResume } from '../../../shared/orchestrator/queue'
import { reconcileTasks, type Remedy } from '../../../shared/orchestrator/reconcile'
import type { LimitReached } from '../../../shared/orchestrator/spend'
import { withinLimits } from '../../../shared/orchestrator/spend'
import type { OrchestratorGoal, OrchestratorTask } from '../../../shared/orchestrator/state'
import type { AgentKind, CreateSessionOptions, Task } from '../../../shared/types'
import { workSessions } from '../../../shared/orchestrator/fast-mode'
import { accountLimits } from '../../limits/switch-policy'
import { defaultBranchOf } from '../../finish/merge-policy'
import { branchTip, fileAtCommit } from '../../git'
import {
  builderForHandOver,
  handedContext,
  handOverEvents,
  runOf,
  sessionForHandOver
} from '../hand-over'
import type { HandOverWay } from '../../../shared/orchestrator/hand-over'
import { builderNow, builderPrompt, builderTestLines } from '../flow'
import { handedConversation, type HandedConversation } from '../hand-over'
import { builderBinding } from './builder-lookup'
import { checkRemarksFixed, moveTicket, recordedCost } from './ticket-move'
import { updateFrom, type TargetUpdate } from '../local-merge'
import { readReality } from '../reality'
import { fullRunSteps } from '../full-run'
import { OUTPUT_TAIL } from '../../../shared/orchestrator/output-tail'
import { tryAgainPrompt } from '../../../shared/orchestrator/round-failure'
import { SETUP_FAILED, setupReason } from '../dependency-setup'
import {
  dropFolderLink,
  linkMainModules,
  readLinkedInstall,
  readWorktreeDependencies
} from '../project-setup'
import { findTask } from '../views'
import { t, tEnglish } from '../../../renderer/src/strings/t'
import { LocalizedError } from '../../../shared/localized-error'
import { stamp } from './time'
import { conflictPrompt } from './merge-prompt'
import type { TaskLifecycleHost } from './task-lifecycle-host'
import type { TestingRunner } from './testing-runner'
import type { TestRoom } from './pipeline-types'
import type { TaskLimit } from '../../../shared/task-limit'

export class TaskLifecycle {
  constructor(
    private readonly host: TaskLifecycleHost,
    private readonly testing: TestingRunner,
    private readonly macLimit: () => TaskLimit
  ) {}

  async goOn(projectId: string, taskId: string, carryOnText?: string): Promise<void> {
    const task = findTask(this.host.d.orchestrators.get(projectId), taskId)
    if (task.status !== 'running') return
    if (task.step === 'building' && this.builderOf(task) && task.setUpFrom !== SETUP_FAILED)
      await this.start(projectId, task, carryOnText)
    else await this.continueAt(projectId, task, carryOnText)
  }

  async continueAt(projectId: string, task: OrchestratorTask, carryOnText?: string): Promise<void> {
    if (task.step === 'building') {
      if (task.setUpFrom !== SETUP_FAILED) return this.host.carryOn(projectId, task, carryOnText)
      const builder = this.builderOf(task)
      const molyTask = this.host.d.state().tasks.find(({ id }) => id === task.molyTaskId)
      try {
        if (!builder || !molyTask) throw new Error(t('orchestrator.builderGone'))
        await this.setUpDependenciesThen(projectId, task, molyTask, builder.sessionId, () =>
          this.brief(projectId, task, molyTask.id, builder.sessionId)
        )
      } catch (error) {
        this.host.failedStart(projectId, task, error)
      }
      return
    }
    if (task.step !== 'checking') return
    switch (task.check?.phase ?? 'tests') {
      case 'tests':
        return this.host.test(projectId, task.id)
      case 'fixing':
        return this.host.carryOn(projectId, task, tryAgainPrompt(task.check?.failure))
      case 'pull':
        this.host.d.readPulls(projectId)
        return
      case 'checks': {
        await this.host.advance(projectId, task.id, 'resume')
        const after = findTask(this.host.d.orchestrators.get(projectId), task.id)
        if (after.status === 'running' && after.check?.phase === 'checks')
          await this.host.carryOn(projectId, after, carryOnText)
      }
    }
  }

  async autoRetry(
    projectId: string,
    taskId: string,
    cause: AutoRetryCause,
    main: string
  ): Promise<void> {
    const state = this.host.d.orchestrators.get(projectId)
    const task = findTask(state, taskId)
    const builder = this.builderOf(task)
    if (builder && this.host.builderBusy(builder.sessionId, 'checker')) return
    const room = roomOnThisMac(this.macLimit(), this.host.d.orchestrators.all())
    if (!roomToResume(state, task, room, this.host.d.heavyWork.autoCeiling())) return
    const taken =
      cause === 'main-moved' && task.check ? await this.takeMain(projectId, task, main) : null
    this.host.d.orchestrators.dispatch(projectId, {
      type: 'task-auto-retried',
      taskId,
      cause,
      ...(taken &&
        (taken.update.kind === 'conflict'
          ? { fromMain: 'conflict', resolving: { target: taken.target, commit: main } }
          : { fromMain: 'clean' })),
      at: stamp()
    })
    const after = findTask(this.host.d.orchestrators.get(projectId), taskId)
    if (after.status !== 'running') return
    if (taken?.update.kind === 'conflict')
      await this.host.carryOn(projectId, after, conflictPrompt(taken.target, taken.update))
    else await this.continueAt(projectId, after)
  }

  limitLifted(projectId: string, task: OrchestratorTask): boolean {
    const state = this.host.d.state()
    const { spaceId } = byId(state.projects, projectId, 'project')
    const limits = accountLimits(state, this.host.d.limits, Date.now, spaceId)
    return hasFreeAccount(state, projectId, task.builder.agent, limits)
  }

  async start(projectId: string, task: OrchestratorTask, carryOnText?: string): Promise<void> {
    try {
      const builder = this.builderOf(task)
      const builds = this.builderChoice(projectId, task)
      if (builder) {
        const started = (): void => {
          this.host.d.orchestrators.dispatch(projectId, {
            type: 'task-started',
            taskId: task.id,
            molyTaskId: builder.molyTaskId,
            at: stamp()
          })
        }
        if (sameRun(builds, task.builder)) {
          started()
          return this.host.carryOn(projectId, task, carryOnText)
        }
        const sessionId = await this.replaceBuilder(projectId, builder, builds)
        started()
        this.recordSwitch(projectId, task, builds)
        await this.brief(projectId, task, builder.molyTaskId, sessionId)
        return
      }
      await this.host.ensureRepo(projectId)
      const goal = byId(this.host.d.orchestrators.get(projectId).goals, task.goalId, 'goal')
      const created = await this.host.d.sessions.createTask(
        {
          projectId,
          title: task.title,
          agent: builds.agent,
          orchestrated: true,
          startAt: await this.startAt(projectId, task),
          ...(goal.source.kind === 'ticket' ? { ticket: goal.source.ticket } : {})
        },
        await this.builderOptions(projectId, builds)
      )
      this.recordSwitch(projectId, task, builds)
      this.host.d.orchestrators.dispatch(projectId, {
        type: 'task-started',
        taskId: task.id,
        molyTaskId: created.task.id,
        at: stamp()
      })
      moveTicket(this.host.d, this.host.ctx, projectId, task.id, 'building')
      await this.setUpDependenciesThen(projectId, task, created.task, created.session.id, () =>
        this.brief(projectId, task, created.task.id, created.session.id)
      )
    } catch (error) {
      this.host.failedStart(projectId, task, error)
    }
  }

  async takeOverHeld(projectId: string, reached: readonly LimitReached[]): Promise<void> {
    const held = this.host.d.orchestrators
      .get(projectId)
      .tasks.filter(
        (task) =>
          task.step === 'building' && task.status === 'waits-until' && withinLimits(task, reached)
      )
    for (const task of held) {
      const builder = this.builderOf(task)
      if (!builder) continue
      const builds = this.builderChoice(projectId, task)
      if (sameRun(builds, task.builder)) continue
      try {
        const sessionId = await this.replaceBuilder(projectId, builder, builds)
        this.recordSwitch(projectId, task, builds)
        await this.brief(projectId, task, builder.molyTaskId, sessionId)
      } catch (error) {
        this.host.failedStart(projectId, task, error)
      }
    }
  }

  handOver(taskId: string, built: boolean): Promise<void> {
    return this.host.inTurn(async () => {
      const state = this.host.d.state()
      const { projectId, title } = byId(state.tasks, taskId, 'task')
      const builder = builderForHandOver(state, this.host.d.orchestrators.get(projectId), taskId)
      const flow = await this.host.namedFlow(
        this.host.d.orchestrators.get(projectId).settings.taskChecks,
        'code'
      )
      await this.host.d.sessions.takeSkillFlow(
        builder.id,
        flow && { name: flow.name, skills: [...flow.skills], fresh: {} }
      )
      const ids = { goalId: randomUUID(), taskId: randomUUID() }
      this.host.d.sessions.markBuilder(builder.id)
      const run = { agent: builder.agent, model: null, effort: null }
      for (const event of handOverEvents({ id: taskId, title }, run, ids, stamp()))
        this.host.d.orchestrators.dispatch(projectId, event)
      if (this.host.d.orchestrators.get(projectId).settings.fastMode)
        this.host.reachFastMode(
          workSessions(this.host.d.state(), projectId).filter(
            (session) => session.taskId === taskId
          ),
          'on'
        )
      const { status } = byId(this.host.d.state().sessions, builder.id, 'session')
      if (status === 'running' || status === 'queued') return
      if (built) await this.host.built(projectId, ids.taskId, builder.id)
      else
        await this.host.carryOn(
          projectId,
          findTask(this.host.d.orchestrators.get(projectId), ids.taskId)
        )
    })
  }

  handOverSession(sessionId: string, built: boolean): Promise<string> {
    return this.host.inTurn(async () => {
      const state = this.host.d.state()
      const { taskId } = byId(state.sessions, sessionId, 'session')
      const from = byId(state.tasks, taskId, 'task')
      const { projectId } = from
      const handed = sessionForHandOver(state, this.host.d.orchestrators.get(projectId), sessionId)
      const { repoPath } = byId(state.projects, projectId, 'project')
      const startAt = await branchTip(repoPath, from.branch, await this.host.d.gitEnv(projectId))
      if (!startAt)
        throw new LocalizedError('orchestrator.handOver.noBranch', { branch: from.branch })
      const run = runOf(handed)
      const created = await this.host.d.sessions.createTask(
        { projectId, title: handed.name, agent: handed.agent, orchestrated: true, startAt },
        await this.builderOptions(projectId, run)
      )
      const ids = { goalId: randomUUID(), taskId: randomUUID() }
      const source = { kind: 'session' as const, sessionId, sessionTitle: handed.name }
      for (const event of handOverEvents(created.task, run, ids, stamp(), source))
        this.host.d.orchestrators.dispatch(projectId, event)
      const task = findTask(this.host.d.orchestrators.get(projectId), ids.taskId)
      try {
        await this.host.d.sessions.enqueue(created.session.id, {
          origin: 'transfer',
          text: handedContext(handed, from.branch, await this.conversationOf(sessionId)),
          startsTurn: false
        })
        await this.setUpDependenciesThen(projectId, task, created.task, created.session.id, () =>
          built
            ? this.host.built(projectId, task.id, created.session.id)
            : this.brief(projectId, task, created.task.id, created.session.id)
        )
      } catch (error) {
        this.host.failedStart(projectId, task, error)
      }
      return startAt
    })
  }

  async give(sessionId: string, way: HandOverWay, built: boolean): Promise<string | null> {
    if (way === 'session') return this.handOverSession(sessionId, built)
    await this.handOver(byId(this.host.d.state().sessions, sessionId, 'session').taskId, built)
    return null
  }

  async reconcileNow(projectId: string): Promise<void> {
    if (
      this.host.d.orchestrators.get(projectId).fullRun.running &&
      !this.host.ctx.mainRuns.has(projectId)
    )
      this.host.d.orchestrators.dispatch(projectId, { type: 'full-run-stopped', at: stamp() })
    const { projects } = this.host.d.state()
    const { repoPath } = byId(projects, projectId, 'project')
    const tasks = this.host.d.orchestrators
      .get(projectId)
      .tasks.filter(({ molyTaskId }) => molyTaskId !== null)
    const reality = await readReality(
      this.host.d.state(),
      repoPath,
      tasks,
      await this.host.d.gitEnv(projectId)
    )
    for (const id of [...this.host.ctx.testing.keys(), ...this.host.ctx.advancing.keys()])
      reality.delete(id)
    for (const { taskId, event, remedy } of reconcileTasks(
      this.host.d.orchestrators.get(projectId),
      reality,
      stamp()
    )) {
      if (event.type !== 'task-found-merged') {
        this.host.d.orchestrators.dispatch(projectId, event)
        if (remedy) await this.follow(projectId, taskId, remedy)
        continue
      }
      const { molyTaskId } = findTask(this.host.d.orchestrators.get(projectId), taskId)
      const builderId = this.host.d
        .state()
        .tasks.find(({ id }) => id === molyTaskId)?.builderSessionId
      this.host.d.orchestrators.dispatch(projectId, {
        ...event,
        checkRemarksFixed: checkRemarksFixed(this.host.d, builderId),
        ...recordedCost(this.host.d, molyTaskId)
      })
      moveTicket(this.host.d, this.host.ctx, projectId, taskId, 'merged')
      this.host.goals.finishGoals(projectId)
      await this.host.retestDependents(projectId, taskId)
      if (remedy) await this.follow(projectId, taskId, remedy)
    }
  }

  async landsInReady(projectId: string): Promise<boolean> {
    const { sendEachTask } = this.host.d.orchestrators.get(projectId).settings
    const github = (await this.host.d.pullRequests(projectId)) !== null
    return landingOf({ github, sendEachTask }) === 'ready'
  }

  async setUp(
    projectId: string,
    task: OrchestratorTask,
    molyTask: Task,
    builderId: string,
    cause: 'new' | 'missingCommand' | null,
    room: TestRoom
  ): Promise<string | null> {
    const { repoPath } = byId(this.host.d.state().projects, projectId, 'project')
    const found = await this.dependencies(projectId, molyTask)
    if (!found.command) return null
    const record = (lockfileHash = found.lockfileHash): void => {
      this.host.d.orchestrators.dispatch(projectId, {
        type: 'task-set-up',
        taskId: task.id,
        lockfileHash,
        at: stamp()
      })
    }
    const reason = setupReason({
      recorded: task.setUpFrom,
      hash: found.lockfileHash,
      folderPresent: found.folderPresent,
      staleLink: found.staleLink
    })
    const why = cause ?? reason
    if (why === null) {
      if (task.setUpFrom === undefined) record()
      return null
    }
    if (why !== 'new') this.host.notice(builderId, t(`orchestrator.setupAgain.${why}`))
    const failed = (error: unknown): never => {
      record(SETUP_FAILED)
      throw error
    }
    const cwd = molyTask.worktreePath
    if (
      found.linkMain &&
      why !== 'missingCommand' &&
      (await linkMainModules(repoPath, cwd, await this.host.d.gitEnv(projectId)).catch(failed))
    ) {
      record()
      return null
    }
    if (found.folder) await dropFolderLink(found.folder).catch(failed)
    const run = await this.testing.testRun(task.id, found.command, cwd, room).catch(failed)
    if (!run.passed) {
      record(SETUP_FAILED)
      return t('orchestrator.setupFailed', {
        command: found.command.join(' '),
        output: run.output.slice(-OUTPUT_TAIL)
      })
    }
    record()
    return null
  }

  async dependencies(
    projectId: string,
    molyTask: Task
  ): Promise<Awaited<ReturnType<typeof readWorktreeDependencies>>> {
    return readWorktreeDependencies(
      molyTask.worktreePath,
      byId(this.host.d.state().projects, projectId, 'project').repoPath,
      this.host.d.orchestrators.get(projectId).settings.setupCommand
    )
  }

  async follow(projectId: string, taskId: string, remedy: Remedy): Promise<void> {
    const task = byId(this.host.d.orchestrators.get(projectId).tasks, taskId, 'orchestratorTask')
    try {
      const molyTask = byId(this.host.d.state().tasks, task.molyTaskId ?? '', 'task')
      const builder = this.host.d
        .state()
        .sessions.find(({ id }) => id === molyTask.builderSessionId)
      if (remedy === 'rerun-tests') return this.host.test(projectId, taskId)
      if (remedy === 'restart-checks' || remedy === 'replace-checkers') {
        if (builder?.quitWork) await this.host.d.sessions.resumeQuitWork(builder.id)
        return await this.host.advance(projectId, taskId, 'restart')
      }
      if (!builder) throw new Error(t('orchestrator.noBuilder'))
      else if (builder.quitWork) await this.host.d.sessions.resumeQuitWork(builder.id)
      else await this.host.d.sessions.sendPrompt(builder.id, tEnglish('orchestrator.agent.carryOn'))
    } catch (error) {
      if (this.host.leaving()) return
      this.host.stuckOn(projectId, taskId, error, task.builder.agent)
      this.host.d.report(
        t('orchestrator.continueFailed', { title: task.title, message: messageOf(error) })
      )
    }
  }

  private async takeMain(
    projectId: string,
    task: OrchestratorTask,
    main: string
  ): Promise<{ target: string; update: TargetUpdate }> {
    const molyTask = byId(this.host.d.state().tasks, task.molyTaskId ?? '', 'task')
    const target = (await this.landsInReady(projectId))
      ? READY_BRANCH
      : defaultBranchOf(molyTask.baseRef)
    const update = await updateFrom(
      molyTask.worktreePath,
      main,
      await this.host.d.gitEnv(projectId)
    )
    return { target, update }
  }

  private async setUpDependenciesThen(
    projectId: string,
    task: OrchestratorTask,
    molyTask: Task,
    builderId: string,
    next: () => Promise<void>
  ): Promise<void> {
    const room = this.testing.testRoom(projectId, task.id)
    const failure = await this.setUp(projectId, task, molyTask, builderId, 'new', room).finally(
      room.release
    )
    const now = this.host.d.orchestrators.get(projectId).tasks.find(({ id }) => id === task.id)
    if (now?.status !== 'running') {
      if (failure) this.host.d.report(failure)
      return
    }
    if (failure) throw new Error(failure)
    await next()
  }

  private async brief(
    projectId: string,
    task: OrchestratorTask,
    molyTaskId: string,
    builderId: string
  ): Promise<void> {
    const { goals, settings, tasks } = this.host.d.orchestrators.get(projectId)
    const goal = byId(goals, task.goalId, 'goal')
    const { agent } = byId(this.host.d.state().sessions, builderId, 'session')
    const tests = await this.builderTestsOf(projectId, goal, agent)
    const { setUpFrom } = byId(tasks, task.id, 'task')
    const { worktreePath } = byId(this.host.d.state().tasks, molyTaskId, 'task')
    await this.host.d.sessions.sendPrompt(
      builderId,
      builderPrompt(goal, task, tests, {
        ready: setUpFrom !== undefined && setUpFrom !== SETUP_FAILED,
        linkedInstall: await readLinkedInstall(worktreePath, settings.setupCommand)
      })
    )
  }

  private async builderTestsOf(
    projectId: string,
    goal: OrchestratorGoal,
    agent: AgentKind
  ): Promise<string[]> {
    const main = await this.testing.mainTip(projectId)
    const env = await this.host.d.gitEnv(projectId)
    const packageJson = main.commit
      ? await fileAtCommit(main.repoPath, main.commit, 'package.json', env)
      : null
    const { runAllTests, testsPerTask, fullRunCommand } =
      this.host.d.orchestrators.get(projectId).settings
    return builderTestLines({
      e2eUnavailable: agent === 'codex',
      batchRunsSomething:
        fullRunCommand !== null ||
        (packageJson !== null &&
          fullRunSteps(packageJson).some(({ step }) => step === 'test' || step === 'e2e')),
      fixesRedRun: goal.source.kind === 'full-run',
      runAllTests,
      testsPerTask
    })
  }

  private async startAt(projectId: string, task: OrchestratorTask): Promise<string | undefined> {
    const { tasks } = this.host.d.orchestrators.get(projectId)
    const onReady = tasks.some(
      ({ id, merge }) => task.dependsOn.includes(id) && merge?.target === READY_BRANCH
    )
    if (!onReady) return undefined
    const { repoPath } = byId(this.host.d.state().projects, projectId, 'project')
    const env = await this.host.d.gitEnv(projectId)
    return (await branchTip(repoPath, READY_BRANCH, env)) === ''
      ? undefined
      : `refs/heads/${READY_BRANCH}`
  }

  private builderChoice(projectId: string, task: OrchestratorTask): Run {
    const state = this.host.d.state()
    const { spaceId } = byId(state.projects, projectId, 'project')
    const limits = accountLimits(state, this.host.d.limits, Date.now, spaceId)
    const orchestrator = this.host.d.orchestrators.get(projectId)
    const goal = byId(orchestrator.goals, task.goalId, 'goal')
    return builderNow(state, projectId, orchestrator.settings.whoBuilds, task, goal, limits)
  }

  private recordSwitch(projectId: string, task: OrchestratorTask, builds: Run): void {
    if (sameRun(builds, task.builder)) return
    const { source } = byId(this.host.d.orchestrators.get(projectId).goals, task.goalId, 'goal')
    this.host.d.orchestrators.dispatch(projectId, {
      type: 'task-builder-switched',
      taskId: task.id,
      from: task.builder,
      to: builds,
      ...(fixesFailedE2e(source) && sameRun(builds, FABLE_RUN) ? { runsE2e: true as const } : {}),
      at: stamp()
    })
  }

  private async builderOptions(projectId: string, builds: Run): Promise<CreateSessionOptions> {
    const { agent, model, effort } = builds
    return {
      ...this.host.d.startOptions(projectId, agent),
      model,
      effort,
      ...(await this.host.freshFlow(
        this.host.d.orchestrators.get(projectId).settings.taskChecks,
        'code',
        {}
      ))
    }
  }

  private async replaceBuilder(
    projectId: string,
    builder: { molyTaskId: string; sessionId: string },
    builds: Run
  ): Promise<string> {
    const options = await this.builderOptions(projectId, builds)
    await this.host.d.sessions.archiveSession(builder.sessionId)
    const { session } = await this.host.d.sessions.createSession(
      builder.molyTaskId,
      builds.agent,
      options
    )
    this.host.d.sessions.markBuilder(session.id)
    return session.id
  }

  private builderOf(task: OrchestratorTask): { molyTaskId: string; sessionId: string } | null {
    return builderBinding(this.host.d, task)
  }

  private async conversationOf(
    sessionId: string
  ): Promise<HandedConversation | { kind: 'summary'; text: string }> {
    const items = this.host.d.sessions.transcriptSnapshot(sessionId)
    if (items.length > 0) return handedConversation(items)
    return { kind: 'summary' as const, text: await this.host.d.sessions.savedSummary(sessionId) }
  }
}
