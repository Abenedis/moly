import { byId } from '../../shared/by-id'
import { messageOf } from '../../shared/errors'
import { stopKindOf } from '../limits/live-event'
import { projectPreviewAddress, showsInPreview } from '../../shared/orchestrator/try-it'
import { parseDiff } from '../../shared/orchestrator/stop-rules'
import { outOfRounds } from '../../shared/orchestrator/checking'
import type { StopKind } from '../../shared/orchestrator/state'
import type {
  OrchestratorEvent,
  OrchestratorTask,
  TaskTestsRan
} from '../../shared/orchestrator/state'
import { OUTPUT_TAIL, ROUND_OUTPUT_TAIL } from '../../shared/orchestrator/output-tail'
import { fixTestsPrompt, roundFailure } from '../../shared/orchestrator/round-failure'
import { taskStages, type LiveRunWatch } from './test-progress-board'
import type { Task } from '../../shared/types'
import { t } from '../../renderer/src/strings/t'
import { readInWorktree } from '../worktree-fs'
import { git } from '../git'
import { isMissingCommand } from './dependency-setup'
import { hasScript } from './flow'
import { taskTestPlan, type TaskTestPlan } from './test-command'
import { testRerun, type TestRerun } from './test-rerun'
import { wordsCommand } from './command-shell'
import { findTask } from './views'
import type { WorkDeps } from './deps'
import { RERUN_PASSED, type TaskTestRun, type TestRoom } from './pipeline-types'
import { stamp } from './time'
import type { FullRunQueue } from './full-run-queue'
import type { TaskInstalls } from './task-installs'
import type { TestProgressBoard } from './test-progress-board'
import type { MachineHold } from '../../shared/core-budget'

export interface TestingRunnerDeps {
  d: WorkDeps
  liveTests: TestProgressBoard
  fullRuns: FullRunQueue
  installs: Pick<TaskInstalls, 'ended'>
  isDisposed: () => boolean
  taskDiff: (projectId: string, taskId: string, molyTask: Task) => Promise<string>
  setUp: (
    projectId: string,
    task: OrchestratorTask,
    molyTask: Task,
    cause: 'missingCommand' | null,
    room: TestRoom
  ) => Promise<string | null>
  dependencies: (projectId: string, molyTask: Task) => Promise<{ command: string[] | null }>
  changesStop: (
    projectId: string,
    taskId: string,
    molyTask: Task
  ) => Promise<OrchestratorEvent | null>
  pushFixes: (projectId: string, taskId: string, number: number) => Promise<void>
  ready: (
    projectId: string,
    taskId: string,
    options: { untested: boolean; tryAt: string | null }
  ) => void
  slotFreed: (projectId: string) => Promise<void>
  retryStuckSoon: (projectId: string) => void
  notice: (sessionId: string, text: string) => void
  carryOn: (projectId: string, task: OrchestratorTask, text?: string) => Promise<void>
}

// A task's test rounds: typecheck, named tests, reruns, and room on the core budget.
export class TestingRunner {
  // The project test run in progress, by orchestrator task id.
  private readonly testRuns = new Map<string, AbortController>()
  // Tasks whose tests are running, by orchestrator task id.
  private readonly testing = new Map<string, Promise<void>>()

  constructor(private readonly deps: TestingRunnerDeps) {}

  testingTaskIds(): Iterable<string> {
    return this.testing.keys()
  }

  isTesting(taskId: string): boolean {
    return this.testing.has(taskId)
  }

  stopTests(taskId: string): void {
    this.testRuns.get(taskId)?.abort()
  }

  async dispose(): Promise<void> {
    for (const run of this.testRuns.values()) run.abort()
    await Promise.all([...this.testing.values()])
  }

  test(projectId: string, taskId: string): void {
    const latest = (): boolean => this.testing.get(taskId) === run
    const run: Promise<void> = this.testRound(projectId, taskId, this.testing.get(taskId), latest)
    this.testing.set(taskId, run)
    void run.finally(() => {
      if (latest()) this.testing.delete(taskId)
    })
  }

  // One round of the typecheck and the task's own tests; a project with neither tests nor a typecheck
  // reaches ready untested. Putting the task aside while this runs wins: the task stays where the
  // author put it. earlier: the task's round before this one, which may still be stopping; latest:
  // whether no round began after this one, so a stopped round never speaks for a resumed task.
  private async testRound(
    projectId: string,
    taskId: string,
    earlier: Promise<void> | undefined,
    latest: () => boolean
  ): Promise<void> {
    const { d } = this.deps
    const current = (): OrchestratorTask | undefined =>
      d.orchestrators.get(projectId).tasks.find(({ id }) => id === taskId)
    const first = current()
    const molyTask = d.state().tasks.find(({ id }) => id === first?.molyTaskId)
    if (!first || !molyTask) return
    const builderId = molyTask.builderSessionId ?? ''
    const toTests = (): void => {
      if (current()?.check?.phase !== 'tests')
        d.orchestrators.dispatch(projectId, {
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
        !this.deps.isDisposed() &&
        latest() &&
        task?.status === 'running' &&
        task.step === step &&
        (step !== 'checking' || task.check?.phase === 'tests')
      )
    }
    const stuck = (notice: string, kind: StopKind): void => {
      if (!holds()) return
      d.orchestrators.dispatch(projectId, { type: 'task-stuck', taskId, kind, at: stamp() })
      this.deps.notice(builderId, notice)
      this.deps.retryStuckSoon(projectId)
    }
    // On full autopilot a task whose changes do what the author wants to be asked about stops at ready.
    const ready = async (untested: boolean, changedFiles: string[]): Promise<void> => {
      let stop: OrchestratorEvent | null
      try {
        stop = await this.deps.changesStop(projectId, taskId, molyTask)
      } catch (error) {
        stuck(t('orchestrator.changesNotRead', { message: messageOf(error) }), stopKindOf(error))
        return
      }
      if (!holds()) return
      // Fixes for an open pull request go to GitHub, once the author approved what they change.
      const pull = current()?.pull
      if (pull) {
        if (stop) d.orchestrators.dispatch(projectId, stop)
        else await this.deps.pushFixes(projectId, taskId, pull.number)
        return
      }
      const address = projectPreviewAddress(d.state(), projectId)
      this.deps.ready(projectId, taskId, {
        untested,
        tryAt: address && changedFiles.some(showsInPreview) ? address : null
      })
      if (stop) d.orchestrators.dispatch(projectId, stop)
    }
    try {
      const changedFiles = parseDiff(await this.deps.taskDiff(projectId, taskId, molyTask)).map(
        ({ path }) => path
      )
      if (!holds()) return
      const { plan, packageJson, goMod } = await this.testPlanIn(
        projectId,
        molyTask.worktreePath,
        changedFiles
      )
      const rerun = testRerun(
        byId(d.orchestrators.get(projectId).goals, first.goalId, 'goal').source,
        packageJson ?? ''
      )
      if (!holds()) return
      if (!plan.typecheck && plan.tests.kind === 'none' && !rerun) {
        // The batch run catches what a task's own tests cannot name; only a project with no tests
        // at all is ready untested.
        await ready(!hasScript(packageJson, 'test') && !goMod, changedFiles)
        return
      }
      toTests()
      step = 'checking'
      // Neither may still write into the worktree.
      await earlier
      await this.deps.installs.ended(taskId)
      if (!holds()) return
      const failure = await this.deps.setUp(projectId, first, molyTask, null, room)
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
        (await this.deps.dependencies(projectId, molyTask)).command
      ) {
        const again = await this.deps.setUp(projectId, first, molyTask, 'missingCommand', room)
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
      d.orchestrators.dispatch(projectId, {
        type: 'task-tests-ran',
        taskId,
        ran: result.ran,
        at: stamp()
      })
      if (result.passed) await ready(false, changedFiles)
      else await this.roundFailed(projectId, taskId, builderId, result)
    } catch (error) {
      // Quitting leaves the task checking: the next start runs its tests again.
      if (!this.deps.isDisposed()) {
        const kind = stopKindOf(error)
        stuck(
          t('orchestrator.testsNotRun', { message: messageOf(error) }),
          kind === 'other' ? 'check-could-not-run' : kind
        )
      }
    } finally {
      room.release()
      if (!this.deps.isDisposed()) void this.deps.slotFreed(projectId)
    }
  }

  // The typecheck, then the tests the plan names, then the rerun; null when a pause, a move or
  // quitting landed while they ran. The whole suite and the rerun, which may start the app, wait
  // their turn in the queue; the tests of one task's changes do not. The round keeps its room from
  // its first command through its own tests; a queued job gets none until it runs, then takes it once
  // for all its commands.
  runPlan(
    projectId: string,
    taskId: string,
    plan: TaskTestPlan,
    rerun: TestRerun | null,
    cwd: string,
    room: TestRoom,
    holds: () => boolean
  ): Promise<(TaskTestRun & { ran: TaskTestsRan }) | null> {
    return this.runPlanAsync(projectId, taskId, plan, rerun, cwd, room, holds)
  }

  private async runPlanAsync(
    projectId: string,
    taskId: string,
    plan: TaskTestPlan,
    rerun: TestRerun | null,
    cwd: string,
    room: TestRoom,
    holds: () => boolean
  ): Promise<(TaskTestRun & { ran: TaskTestsRan }) | null> {
    const live = this.deps.liveTests.task(projectId, taskId)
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
          if (!holds() || this.deps.isDisposed()) return null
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
          next = await this.deps.fullRuns.run(projectId, ownTests)
        } else next = await ownTests()
        if (!next) return null
        run = next
        if (!run.passed) return record(run, { tests: true })
      }
      if (!rerun) return record(run, { tests: testsRun })
      const { build, commands, passes, kind } = rerun
      room.release()
      const next = await this.deps.fullRuns.run(projectId, async () => {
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

  // The typecheck and tests that check changedFiles in cwd, with the project files that chose them.
  testPlanIn(
    projectId: string,
    cwd: string,
    changedFiles: string[]
  ): Promise<{ plan: TaskTestPlan; packageJson: string | null; goMod: boolean }> {
    return this.testPlanInAsync(projectId, cwd, changedFiles)
  }

  private async testPlanInAsync(
    projectId: string,
    cwd: string,
    changedFiles: string[]
  ): Promise<{ plan: TaskTestPlan; packageJson: string | null; goMod: boolean }> {
    const { d } = this.deps
    const [packageFile, goMod] = await Promise.all([
      readInWorktree(cwd, 'package.json'),
      readInWorktree(cwd, 'go.mod')
    ])
    const packageJson = packageFile?.toString('utf8') ?? null
    const { testsPerTask, taskTestCommand } = d.orchestrators.get(projectId).settings
    const plan = taskTestPlan({
      packageJson,
      changedFiles,
      goPackages: goMod ? await this.goPackages(projectId, cwd) : null,
      testsPerTask,
      workers: d.heavyWork.share('testRound'),
      customCommand: taskTestCommand
    })
    return { plan, packageJson, goMod: goMod !== null }
  }

  // The folders holding the project's Go files, '' for the module root.
  private async goPackages(projectId: string, cwd: string): Promise<Set<string>> {
    const files = await git(
      cwd,
      ['ls-files', '-z', '--', '*.go'],
      await this.deps.d.gitEnv(projectId)
    )
    return new Set(
      files
        .split('\0')
        .filter(Boolean)
        .map((file) => file.split('/').slice(0, -1).join('/'))
    )
  }

  // A failed round goes back to the builder to fix, until the task runs out of rounds and is stuck.
  private async roundFailed(
    projectId: string,
    taskId: string,
    builderId: string,
    { output, reading }: TaskTestRun
  ): Promise<void> {
    const { d } = this.deps
    const { check } = findTask(d.orchestrators.get(projectId), taskId)
    const lastRound =
      check !== undefined && outOfRounds({ ...check, failedRounds: check.failedRounds + 1 })
    d.orchestrators.dispatch(projectId, {
      type: 'task-round-failed',
      taskId,
      ...(lastRound ? { stuck: true as const } : {}),
      failure: roundFailure(reading ?? null, output),
      at: stamp()
    })
    const task = findTask(d.orchestrators.get(projectId), taskId)
    if (task.status === 'stuck') {
      // Out of merge tries instead, the board says why.
      if (task.check && outOfRounds(task.check))
        this.deps.notice(
          builderId,
          t('orchestrator.roundsFailed', {
            count: task.check.failedRounds,
            output: output.slice(-OUTPUT_TAIL)
          })
        )
      this.deps.retryStuckSoon(projectId)
      return
    }
    await this.deps.carryOn(projectId, task, fixTestsPrompt(output, reading ?? null))
  }

  // live: the round on the board the run is the next stage of; a task's dependency setup shows
  // nowhere. The run takes the room if the turn does not hold it yet, and leaves it held.
  testRun(
    taskId: string,
    command: string[],
    cwd: string,
    room: TestRoom,
    live?: LiveRunWatch
  ): Promise<TaskTestRun> {
    return this.stoppable(taskId, (signal) => this.runInRoom(command, cwd, room, signal, live))
  }

  // Work of a task's test round that a pause, a deletion or quitting stops.
  async stoppable<T>(taskId: string, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const run = new AbortController()
    this.testRuns.set(taskId, run)
    try {
      return await work(run.signal)
    } finally {
      if (this.testRuns.get(taskId) === run) this.testRuns.delete(taskId)
    }
  }

  async runInRoom(
    command: string[],
    cwd: string,
    room: TestRoom,
    signal: AbortSignal,
    live?: LiveRunWatch
  ): Promise<TaskTestRun> {
    const { d } = this.deps
    await room.take(signal)
    const env = await d.testEnv()
    const argv = wordsCommand(command, await d.commandShell())
    live?.started()
    const result = await d.runTests(argv, {
      cwd,
      env,
      signal,
      onLine: live?.line,
      tailChars: ROUND_OUTPUT_TAIL,
      lowPriority: true
    })
    const reading = live?.ended(result)
    return reading ? { ...result, reading } : result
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

  // Waits for a test round to fit the core budget, the task's card saying so. The wait is outside
  // the run's own timeout, which starts with the process. A stop rejects with the signal's reason.
  // A task has one run at a time, so its wait key is its own.
  private async roomForTests(
    projectId: string,
    taskId: string,
    signal: AbortSignal
  ): Promise<() => void> {
    const { d } = this.deps
    for (;;) {
      const entry = await d.heavyWork.enter('testRound')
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
        const drop = d.heavyWork.whenRoom(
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

  private markRoomWait(projectId: string, taskId: string, hold: MachineHold | null): void {
    const { d } = this.deps
    const task = d.orchestrators.get(projectId).tasks.find(({ id }) => id === taskId)
    if (task?.step !== 'checking' || !task.check || (task.check.waitsForRoom ?? null) === hold)
      return
    d.orchestrators.dispatch(projectId, { type: 'task-room-wait', taskId, hold, at: stamp() })
  }
}
