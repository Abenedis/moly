import { randomUUID } from 'node:crypto'
import { byId } from '../../../shared/by-id'
import { messageOf } from '../../../shared/errors'
import type { StopKind } from '../../../shared/orchestrator/state'
import type { OrchestratorEvent, OrchestratorTask, TaskTestsRan } from '../../../shared/orchestrator/state'
import {
  failedTests,
  fixGoalText,
  hasNamedFailures,
  openFixGoal,
  testsToSteady
} from '../../../shared/orchestrator/full-run'
import { parseDiff, changeStops, stopEvent } from '../../../shared/orchestrator/stop-rules'
import { projectPreviewAddress, showsInPreview } from '../../../shared/orchestrator/try-it'
import { stopKindOf } from '../../limits/live-event'
import { defaultBranchOf } from '../../finish/merge-policy'
import { git, branchTip, repoBaseRef } from '../../git'
import { fetchTarget } from '../pull-request'
import { taskTestPlan, type TaskTestPlan } from '../test-command'
import { testRerun, type TestRerun } from '../test-rerun'
import { fullRunWatch, taskStages, type LiveRunWatch } from '../test-progress-board'
import { ranStages, type RanStage } from '../../../shared/orchestrator/test-progress'
import { OUTPUT_TAIL } from '../../../shared/orchestrator/output-tail'
import { fixTestsPrompt, roundFailure } from '../../../shared/orchestrator/round-failure'
import { isMissingCommand } from '../dependency-setup'
import { wordsCommand } from '../command-shell'
import type { Task } from '../../../shared/types'
import type { MachineHold } from '../../../shared/core-budget'
import { readInWorktree } from '../../worktree-fs'
import { fullRunFailure, type FullRunResult } from '../full-run'
import { findTask } from '../views'
import { hasScript } from '../flow'
import { outOfRounds } from '../../../shared/orchestrator/checking'
import { ROUND_OUTPUT_TAIL } from '../../../shared/orchestrator/output-tail'
import { t, tEnglish } from '../../../renderer/src/strings/t'
import { stamp } from './time'
import { moveTicket } from './ticket-move'
import type { TestingHost } from './pipeline-host'
import type { MainTip, TaskTestRun, TestRoom } from './pipeline-types'
import { RERUN_PASSED } from './pipeline-types'
import type { MergeAccept } from './merge-accept'

export type { TestRoom } from './pipeline-types'

export class TestingRunner {
  constructor(
    private readonly host: TestingHost,
    private readonly mergeAccept: MergeAccept
  ) {}

  test(projectId: string, taskId: string): void {
    const run = this.testRound(projectId, taskId)
    this.host.ctx.testing.set(taskId, run)
    void run.finally(() => this.host.ctx.testing.delete(taskId))
  }

  // Ready tasks that depend on the task that merged take in the branch it merged into and run their
  // tests again; one that conflicts with it goes to its builder to merge.
  async testRound(projectId: string, taskId: string): Promise<void> {
    const current = (): OrchestratorTask | undefined =>
      this.host.d.orchestrators.get(projectId).tasks.find(({ id }) => id === taskId)
    const first = current()
    const molyTask = this.host.d.state().tasks.find(({ id }) => id === first?.molyTaskId)
    if (!first || !molyTask) return
    const builderId = molyTask.builderSessionId ?? ''
    const toTests = (): void => {
      if (current()?.check?.phase !== 'tests')
        this.host.d.orchestrators.dispatch(projectId, {
          type: 'task-checking',
          taskId,
          phase: 'tests',
          at: stamp()
        })
    }
    // Before any wait, so a turn end that lands while this runs never starts a second round.
    if (first.step === 'checking') toTests()
    let step = first.step
    const room = this.testRoom(projectId, taskId)
    const holds = (): boolean => {
      const task = current()
      return (
        task?.status === 'running' &&
        task.step === step &&
        (step !== 'checking' || task.check?.phase === 'tests')
      )
    }
    const stuck = (notice: string, kind: StopKind): void => {
      if (!holds()) return
      this.host.d.orchestrators.dispatch(projectId, { type: 'task-stuck', taskId, kind, at: stamp() })
      this.host.notice(builderId, notice)
      this.host.retryStuckSoon(projectId)
    }
    // On full autopilot a task whose changes do what the author wants to be asked about stops at ready.
    const ready = async (untested: boolean, changedFiles: string[]): Promise<void> => {
      let stop: OrchestratorEvent | null
      try {
        stop = await this.changesStop(projectId, taskId, molyTask)
      } catch (error) {
        stuck(t('orchestrator.changesNotRead', { message: messageOf(error) }), stopKindOf(error))
        return
      }
      if (!holds()) return
      // Fixes for an open pull request go to GitHub, once the author approved what they change.
      const pull = current()?.pull
      if (pull) {
        if (stop) this.host.d.orchestrators.dispatch(projectId, stop)
        else await this.mergeAccept.pushFixes(projectId, taskId, pull.number)
        return
      }
      const address = projectPreviewAddress(this.host.d.state(), projectId)
      this.ready(projectId, taskId, {
        untested,
        tryAt: address && changedFiles.some(showsInPreview) ? address : null
      })
      if (stop) this.host.d.orchestrators.dispatch(projectId, stop)
    }
    try {
      const [packageJson, goMod] = await Promise.all([
        readInWorktree(molyTask.worktreePath, 'package.json'),
        readInWorktree(molyTask.worktreePath, 'go.mod')
      ])
      if (!holds()) return
      const changedFiles = parseDiff(await this.taskDiff(projectId, taskId, molyTask)).map(
        ({ path }) => path
      )
      const orchestrator = this.host.d.orchestrators.get(projectId)
      const { testsPerTask, taskTestCommand } = orchestrator.settings
      const plan = taskTestPlan({
        packageJson: packageJson?.toString('utf8') ?? null,
        changedFiles,
        goPackages: goMod ? await this.goPackages(projectId, molyTask) : null,
        testsPerTask,
        workers: this.host.d.heavyWork.share('testRound'),
        customCommand: taskTestCommand
      })
      const rerun = testRerun(
        byId(orchestrator.goals, first.goalId, 'goal').source,
        packageJson?.toString('utf8') ?? ''
      )
      if (!holds()) return
      if (!plan.typecheck && plan.tests.kind === 'none' && !rerun) {
        // The batch run catches what a task's own tests cannot name; only a project with no tests
        // at all is ready untested.
        await ready(
          !hasScript(packageJson?.toString('utf8') ?? null, 'test') && !goMod,
          changedFiles
        )
        return
      }
      toTests()
      step = 'checking'
      const failure = await this.host.setUp(projectId, first, molyTask, builderId, null, room)
      if (!holds()) return
      if (failure) return stuck(failure, 'check-could-not-run')
      const runRound = (): ReturnType<typeof this.runPlan> =>
        this.runPlan(projectId, taskId, plan, rerun, molyTask.worktreePath, room, holds)
      let result = await runRound()
      // A missing command is the setup's to fix, not the builder's: one more setup, then the round
      // again, which counts as the same round. With no setup to run, it is the builder's after all.
      if (
        result &&
        isMissingCommand(result) &&
        (await this.host.dependencies(projectId, molyTask)).command
      ) {
        const again = await this.host.setUp(
          projectId,
          first,
          molyTask,
          builderId,
          'missingCommand',
          room
        )
        if (!holds()) return
        if (again) return stuck(again, 'check-could-not-run')
        result = await runRound()
        if (result && isMissingCommand(result))
          return stuck(
            t('orchestrator.commandNotFound', { output: result.output.slice(-OUTPUT_TAIL) }),
            'check-could-not-run'
          )
      }
      if (!result) return
      this.host.d.orchestrators.dispatch(projectId, {
        type: 'task-tests-ran',
        taskId,
        ran: result.ran,
        at: stamp()
      })
      if (result.passed) await ready(false, changedFiles)
      else await this.roundFailed(projectId, taskId, builderId, result)
    } catch (error) {
      // Quitting leaves the task checking: the next start runs its tests again.
      if (!this.host.ctx.disposed) {
        const kind = stopKindOf(error)
        stuck(
          t('orchestrator.testsNotRun', { message: messageOf(error) }),
          kind === 'other' ? 'check-could-not-run' : kind
        )
      }
    } finally {
      room.release()
      if (!this.host.ctx.disposed) void this.host.slotFreed(projectId)
    }
  }

  // The typecheck, then the tests the plan names, then the rerun; null when a pause, a move or
  // quitting landed while they ran. The whole suite and the rerun, which may start the app, wait
  // their turn in the queue; the tests of one task's changes do not. The round keeps its room from
  // its first command through its own tests; a queued job gets none until it runs, then takes it once
  // for all its commands.
  async runPlan(
    projectId: string,
    taskId: string,
    plan: TaskTestPlan,
    rerun: TestRerun | null,
    cwd: string,
    room: TestRoom,
    holds: () => boolean
  ): Promise<(TaskTestRun & { ran: TaskTestsRan }) | null> {
    const live = this.host.liveTests.task(projectId, taskId)
    try {
      live.planned(taskStages(plan, rerun))
      const { tests } = plan
      const testsRun = tests.kind !== 'none'
      const record = (
        run: TaskTestRun,
        ran: { tests: boolean; rerun?: TestRerun['kind'] }
      ): TaskTestRun & { ran: TaskTestsRan } => ({
        ...run,
        ran: {
          typecheck: plan.typecheck !== null,
          tests: ran.tests ? tests.kind : 'none',
          ...(ran.tests && tests.kind === 'all' ? { reason: tests.reason } : {}),
          ...(ran.rerun ? { rerun: ran.rerun } : {}),
          passed: run.passed
        }
      })
      let run: TaskTestRun = { passed: true, code: 0, output: '' }
      if (plan.typecheck) {
        run = await this.testRun(taskId, plan.typecheck, cwd, room, live)
        if (!holds()) return null
        if (!run.passed) return record(run, { tests: false })
      }
      const runCommands = async (
        commands: readonly string[][],
        passed = RERUN_PASSED.exit
      ): Promise<TaskTestRun | null> => {
        let last: TaskTestRun = run
        for (const command of commands) {
          if (!holds() || this.host.ctx.disposed) return null
          const next = await this.testRun(taskId, command, cwd, room, live)
          last =
            next.passed && !passed(next)
              ? {
                  ...next,
                  passed: false,
                  output: `${t('orchestrator.ranNoTest', { command: command.join(' ') })}\n${next.output}`
                }
              : next
          if (!last.passed) break
        }
        return holds() ? last : null
      }
      if (tests.kind !== 'none') {
        const ownTests = (): Promise<TaskTestRun | null> => runCommands(tests.commands)
        // One job for all of a task's whole-suite commands, so no other task's suite runs between them.
        let next: TaskTestRun | null
        if (tests.kind === 'all') {
          room.release()
          next = await this.host.ctx.fullRuns.run(projectId, ownTests)
        } else next = await ownTests()
        if (!next) return null
        run = next
        if (!run.passed) return record(run, { tests: true })
      }
      if (!rerun) return record(run, { tests: testsRun })
      const { build, commands, passes, kind } = rerun
      room.release()
      const next = await this.host.ctx.fullRuns.run(projectId, async () => {
        const built = build ? await runCommands([build]) : run
        return built?.passed ? runCommands(commands, RERUN_PASSED[passes]) : built
      })
      if (!next) return null
      return record(next, { tests: testsRun, rerun: kind })
    } finally {
      room.release()
      live.end()
    }
  }

  async testPlanIn(
    projectId: string,
    cwd: string,
    changedFiles: string[]
  ): Promise<{ plan: TaskTestPlan }> {
    const [packageFile, goMod] = await Promise.all([
      readInWorktree(cwd, 'package.json'),
      readInWorktree(cwd, 'go.mod')
    ])
    const packageJson = packageFile?.toString('utf8') ?? null
    const { testsPerTask, taskTestCommand } = this.host.d.orchestrators.get(projectId).settings
    const goPackages = goMod
      ? new Set(
          (await git(cwd, ['ls-files', '-z', '--', '*.go'], await this.host.d.gitEnv(projectId)))
            .split('\0')
            .filter(Boolean)
            .map((file) => file.split('/').slice(0, -1).join('/'))
        )
      : null
    const plan = taskTestPlan({
      packageJson,
      changedFiles,
      goPackages,
      testsPerTask,
      workers: this.host.d.heavyWork.share('testRound'),
      customCommand: taskTestCommand
    })
    return { plan }
  }

  // The folders holding the project's Go files, '' for the module root.
  async goPackages(projectId: string, molyTask: Task): Promise<Set<string>> {
    const files = await git(
      molyTask.worktreePath,
      ['ls-files', '-z', '--', '*.go'],
      await this.host.d.gitEnv(projectId)
    )
    return new Set(
      files
        .split('\0')
        .filter(Boolean)
        .map((file) => file.split('/').slice(0, -1).join('/'))
    )
  }

  // What the task's branch changes since it left the branch it merges into, as Accept would merge
  // it; a pull request merges into that branch as GitHub has it, which may be ahead of the one here.
  // A task may start from the ready-to-send branch, so that branch counts while tasks go into it.
  async taskDiff(projectId: string, taskId: string, molyTask: Task): Promise<string> {
    const env = await this.host.d.gitEnv(projectId)
    const base = await this.taskBase(projectId, taskId, molyTask, env)
    return git(
      molyTask.worktreePath,
      ['diff', '-U0', '--no-color', '--no-ext-diff', '--no-renames', `${base}...HEAD`],
      env
    )
  }

  // Every file the task changes from where its branch left the base, uncommitted and untracked work
  // included, since checks run on the worktree as the builder left it.
  async changedFiles(projectId: string, taskId: string, molyTask: Task): Promise<string[]> {
    const env = await this.host.d.gitEnv(projectId)
    const base = await this.taskBase(projectId, taskId, molyTask, env)
    const [changed, untracked] = await Promise.all([
      // Moly reads while the builder may be committing: an optional index lock here would make
      // the builder's own git add fail.
      git(
        molyTask.worktreePath,
        ['--no-optional-locks', 'diff', '--name-only', '-z', '--no-renames', '--merge-base', base],
        env
      ),
      git(molyTask.worktreePath, ['ls-files', '--others', '--exclude-standard', '-z'], env)
    ])
    return `${changed}${untracked}`.split('\0').filter(Boolean)
  }

  async taskBase(
    projectId: string,
    taskId: string,
    molyTask: Task,
    env: NodeJS.ProcessEnv
  ): Promise<string> {
    const { pull } = findTask(this.host.d.orchestrators.get(projectId), taskId)
    return pull
      ? fetchTarget(molyTask.worktreePath, pull.target, env)
      : (await this.host.readyTip(projectId, molyTask.worktreePath, env)) ||
          `refs/heads/${defaultBranchOf(molyTask.baseRef)}`
  }

  // Changes the author already approved as they are stop nothing again.
  async changesStop(
    projectId: string,
    taskId: string,
    molyTask: Task
  ): Promise<OrchestratorEvent | null> {
    const orchestrator = this.host.d.orchestrators.get(projectId)
    const { settings, stops } = orchestrator
    if (settings.autopilot !== 'full' || !settings.alwaysAskBefore.length) return null
    const diff = await this.taskDiff(projectId, taskId, molyTask)
    const matches = changeStops(parseDiff(diff), settings.alwaysAskBefore)
    if (!matches.length) return null
    const event = stopEvent('changes', taskId, matches, stamp(), randomUUID())
    const approved = stops.some(
      (stop) =>
        stop.taskId === taskId &&
        stop.about === 'changes' &&
        stop.resolution?.approved === true &&
        stop.text === event.stop.text
    )
    return approved ? null : event
  }

  ready(
    projectId: string,
    taskId: string,
    { untested, tryAt }: { untested: boolean; tryAt: string | null }
  ): void {
    this.host.d.orchestrators.dispatch(projectId, {
      type: 'task-step-reached',
      taskId,
      step: 'ready',
      ...(untested ? { untested: true as const } : {}),
      ...(tryAt ? { tryAt } : {}),
      at: stamp()
    })
    moveTicket(this.host.d, this.host.ctx, projectId, taskId, 'ready')
  }

  // A failed round goes back to the builder to fix, until the task runs out of rounds and is stuck.
  async roundFailed(
    projectId: string,
    taskId: string,
    builderId: string,
    { output, reading }: TaskTestRun
  ): Promise<void> {
    const { check } = findTask(this.host.d.orchestrators.get(projectId), taskId)
    const lastRound =
      check !== undefined && outOfRounds({ ...check, failedRounds: check.failedRounds + 1 })
    this.host.d.orchestrators.dispatch(projectId, {
      type: 'task-round-failed',
      taskId,
      ...(lastRound ? { stuck: true as const } : {}),
      failure: roundFailure(reading ?? null, output),
      at: stamp()
    })
    const task = findTask(this.host.d.orchestrators.get(projectId), taskId)
    if (task.status === 'stuck') {
      // Out of merge tries instead, the board says why.
      if (task.check && outOfRounds(task.check))
        this.host.notice(
          builderId,
          t('orchestrator.roundsFailed', {
            count: task.check.failedRounds,
            output: output.slice(-OUTPUT_TAIL)
          })
        )
      this.host.retryStuckSoon(projectId)
      return
    }
    await this.host.carryOn(projectId, task, fixTestsPrompt(output, reading ?? null))
  }

  async testRun(
    taskId: string,
    command: string[],
    cwd: string,
    room: TestRoom,
    live?: LiveRunWatch
  ): Promise<TaskTestRun> {
    const run = new AbortController()
    this.host.ctx.testRuns.set(taskId, run)
    try {
      await room.take(run.signal)
      const env = await this.host.d.testEnv()
      const argv = wordsCommand(command, await this.host.d.commandShell())
      live?.started()
      const result = await this.host.d.runTests(argv, {
        cwd,
        env,
        signal: run.signal,
        onLine: live?.line,
        tailChars: ROUND_OUTPUT_TAIL,
        lowPriority: true
      })
      const reading = live?.ended(result)
      return reading ? { ...result, reading } : result
    } finally {
      if (this.host.ctx.testRuns.get(taskId) === run) this.host.ctx.testRuns.delete(taskId)
    }
  }

  testRoom(projectId: string, taskId: string): TestRoom {
    let held: (() => void) | null = null
    return {
      take: async (signal) => {
        held ??= await this.roomForTests(projectId, taskId, signal)
      },
      release: () => {
        held?.()
        held = null
      }
    }
  }

  private async roomForTests(
    projectId: string,
    taskId: string,
    signal: AbortSignal
  ): Promise<() => void> {
    for (;;) {
      const entry = await this.host.d.heavyWork.enter('testRound')
      if (signal.aborted) {
        if (entry.admitted) entry.release()
        throw signal.reason
      }
      if (entry.admitted) {
        this.markRoomWait(projectId, taskId, null)
        return entry.release
      }
      this.markRoomWait(projectId, taskId, entry.hold)
      await new Promise<void>((resolve, reject) => {
        const drop = this.host.d.heavyWork.whenRoom(
          `tests:${taskId}`,
          'testRound',
          () => {
            signal.removeEventListener('abort', onAbort)
            resolve()
          },
          (hold) => this.markRoomWait(projectId, taskId, hold)
        )
        const onAbort = (): void => {
          drop()
          reject(signal.reason)
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }).catch((error: unknown) => {
        this.markRoomWait(projectId, taskId, null)
        throw error
      })
    }
  }

  // Waits for a test round to fit the core budget, the task's card saying so. The wait is outside
  // the run's own timeout, which starts with the process. A stop rejects with the signal's reason.
  // A task has one run at a time, so its wait key is its own.
  markRoomWait(projectId: string, taskId: string, hold: MachineHold | null): void {
    const task = this.host.d.orchestrators.get(projectId).tasks.find(({ id }) => id === taskId)
    if (task?.step !== 'checking' || !task.check || (task.check.waitsForRoom ?? null) === hold)
      return
    this.host.d.orchestrators.dispatch(projectId, { type: 'task-room-wait', taskId, hold, at: stamp() })
  }

  // Tested tasks merge on their own in order, unless the project's merge policy is manual only,
  // which keeps every merge into the default branch with a person. Never rejects: a task that
  // cannot merge now is said once in the conversation and waits.
  async mainTip(projectId: string): Promise<MainTip> {
    const { repoPath } = byId(this.host.d.state().projects, projectId, 'project')
    const env = await this.host.d.gitEnv(projectId)
    // While accepted tasks wait in the ready-to-send branch, main does not have them yet.
    const ready = await this.host.readyTip(projectId, repoPath, env)
    if (ready) return { repoPath, commit: ready }
    const main = defaultBranchOf(await repoBaseRef(repoPath, env))
    return { repoPath, commit: await branchTip(repoPath, main, env) }
  }

  // Recorded as started before anything waits, so no second trigger starts another run; the reducer
  // refuses a start while a run is going. The run itself goes on outside the turn.
  startMainRun(projectId: string, main: MainTip, release: () => void): void {
    this.host.d.orchestrators.dispatch(projectId, {
      type: 'full-run-started',
      commit: main.commit,
      at: stamp()
    })
    const stop = new AbortController()
    const done = this.mainRun(projectId, main, stop.signal).finally(() => {
      this.host.ctx.mainRuns.delete(projectId)
      release()
    })
    this.host.ctx.mainRuns.set(projectId, { stop, done })
  }

  // A red run, or one that could not run, opens one fix task while none is open, so a run that keeps
  // failing is never left without a way on. Never rejects.
  async mainRun(projectId: string, main: MainTip, signal: AbortSignal): Promise<void> {
    let outcome: FullRunResult | { kind: 'not-run'; message: string } | { kind: 'stopped' }
    let stages: RanStage[] = []
    // A stopped run leaves the board at once, not after its copy is removed.
    const live = this.host.liveTests.fullRun(projectId)
    signal.addEventListener('abort', live.end, { once: true })
    try {
      const { setupCommand, fullRunCommand } = this.host.d.orchestrators.get(projectId).settings
      outcome = await this.host.d.runFullRun({
        ...main,
        setupCommand,
        fullRunCommand,
        env: await this.host.d.testEnv(),
        shell: await this.host.d.commandShell(),
        signal,
        watch: fullRunWatch(live, fullRunCommand)
      })
    } catch (error) {
      outcome = {
        kind: 'not-run',
        message: t('orchestrator.fullRun.notRun', { message: messageOf(error) })
      }
      if (!this.host.ctx.disposed && !signal.aborted) this.host.d.report(outcome.message)
    } finally {
      signal.removeEventListener('abort', live.end)
      stages = ranStages(this.host.liveTests.current().fullRuns[projectId])
      live.end()
    }
    if (signal.aborted) outcome = { kind: 'stopped' }
    if (this.host.ctx.disposed) return
    await this.host.inTurn(async () => {
      if (outcome.kind === 'stopped') {
        this.host.d.orchestrators.dispatch(projectId, {
          type: 'full-run-stopped',
          commit: main.commit,
          at: stamp()
        })
        return
      }
      if (outcome.kind === 'passed') {
        this.host.d.orchestrators.dispatch(projectId, {
          type: 'full-run-passed',
          flaky: outcome.flaky,
          ...(stages.length ? { stages } : {}),
          at: stamp()
        })
        for (const test of testsToSteady(this.host.d.orchestrators.get(projectId), outcome.flaky ?? []))
          this.host.goals.newGoal(projectId, {
            text: tEnglish('orchestrator.fullRun.steadyGoal', { test }),
            source: { kind: 'steady-test', test },
            urgent: false
          })
        return
      }
      if (outcome.kind === 'nothing-to-run') {
        this.host.d.orchestrators.dispatch(projectId, { type: 'full-run-nothing-to-run', at: stamp() })
        return
      }
      const notRun = outcome.kind === 'not-run'
      const failed =
        outcome.kind === 'not-run'
          ? [outcome.message]
          : (outcome.failedTests ?? failedTests(outcome.output))
      const text = fixGoalText(
        this.host.d.orchestrators.get(projectId),
        failed,
        outcome.kind === 'failed' && (outcome.failedTests || hasNamedFailures(outcome.output))
          ? outcome.output
          : null
      )
      this.host.d.orchestrators.dispatch(projectId, {
        type: 'full-run-failed',
        failed,
        ...(notRun ? { notRun: true as const } : {}),
        ...(stages.length ? { stages } : {}),
        at: stamp()
      })
      if (openFixGoal(this.host.d.orchestrators.get(projectId))) return
      const failure = outcome.kind === 'failed' ? fullRunFailure(outcome) : undefined
      this.host.goals.newGoal(projectId, {
        text,
        source: { kind: 'full-run', ...(failure ? { failure } : {}) },
        urgent: true
      })
    }).catch((error: unknown) => this.host.d.report(messageOf(error)))
    void this.host.slotFreed(projectId)
  }
}
