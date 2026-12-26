import type { HeavyWork } from '../heavy-work'
import type { SkillFlow, AppState, AgentKind, CreateSessionOptions } from '../../shared/types'
import type { MachineHold } from '../../shared/core-budget'
import type { TestProgress } from '../../shared/orchestrator/test-progress'
import type { SessionManager } from '../agents/session-manager'
import type { LimitService } from '../limits/limit-service'
import type { TaskChecks } from '../work/task-checks'
import type { LinearWorkSource } from './linear-source'
import type { PullRequestGh } from './pull-request'
import type { Orchestrators } from './orchestrators'
import type { runProjectTests } from './project-tests'
import type { runFullRun } from './full-run'
import type { CommandShell } from './command-shell'

export interface WorkDeps {
  orchestrators: Pick<
    Orchestrators,
    'canAct' | 'get' | 'all' | 'dispatch' | 'restore' | 'startOver'
  >
  state: () => AppState
  sessions: Pick<
    SessionManager,
    | 'createTask'
    | 'createSession'
    | 'renameSession'
    | 'sendPrompt'
    | 'enqueue'
    | 'savedSummary'
    | 'cancel'
    | 'lockTask'
    | 'notice'
    | 'resumeQuitWork'
    | 'markBuilder'
    | 'removeAfterTurn'
    | 'answerQuestion'
    | 'archiveSession'
    | 'transcriptSnapshot'
    | 'setOfferedOption'
    | 'takeSkillFlow'
    | 'quitSignal'
    | 'taskBusy'
    | 'endedTurnsClosed'
  >
  // What is known of each account's limits, to tell which builders have an account free to build on.
  limits: Pick<LimitService, 'snapshot' | 'exhaustedUntil'>
  startOptions: (projectId: string, agent: AgentKind) => CreateSessionOptions
  gitEnv: (projectId: string) => Promise<NodeJS.ProcessEnv>
  testEnv: () => Promise<NodeJS.ProcessEnv>
  // Looked up per run, so a Git for Windows installed while Moly runs is seen.
  commandShell: () => Promise<CommandShell>
  runTests: typeof runProjectTests
  runFullRun: typeof runFullRun
  report: (message: string) => void
  // Writes a line to the diagnostics log, showing nothing on screen.
  log: (line: string) => void
  // Ends a builder's wait for a limit reset, so the reset does not carry it on.
  dropLimitWait: (sessionId: string) => void
  skillFlows: () => Promise<SkillFlow[]>
  checks: Pick<TaskChecks, 'built' | 'round' | 'testsFixed' | 'resolved'>
  // Where tickets come from and where their status is kept; absent when no tracker is wired in.
  linear?: LinearWorkSource
  // gh for a project whose tasks go into main through pull requests; null where Moly merges them
  // on this Mac.
  pullRequests: (projectId: string) => Promise<PullRequestGh | null>
  // Asks the pull request watcher to read a project's pull requests now, not at its next poll.
  readPulls: (projectId: string) => void
  // Tells the author something only they can act on, when Moly is not in front.
  notify: (title: string, body: string) => void
  // Admits new tasks and the batch run only while this Mac has room for them.
  heavyWork: Pick<HeavyWork, 'enter' | 'whenRoom' | 'share' | 'autoCeiling'>
  // What on this Mac kept a project's queued tasks from starting at its last try, if anything.
  reportMachineHeld: (projectId: string, hold: MachineHold | null) => void
  // Sends the progress of the test runs going now to the window.
  publishTestProgress: (progress: TestProgress) => void
}
