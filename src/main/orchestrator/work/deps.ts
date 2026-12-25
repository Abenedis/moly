import type { HeavyWork } from '../../heavy-work'
import type { SkillFlow, AppState, AgentKind, CreateSessionOptions } from '../../../shared/types'
import type { MachineHold } from '../../../shared/core-budget'
import type { TestProgress } from '../../../shared/orchestrator/test-progress'
import type { SessionManager } from '../../agents/session-manager'
import type { LimitService } from '../../limits/limit-service'
import type { TaskChecks } from '../../work/task-checks'
import type { LinearWorkSource } from '../linear-source'
import type { PullRequestGh } from '../pull-request'
import type { Orchestrators } from '../orchestrators'
import type { runProjectTests } from '../project-tests'
import type { runFullRun } from '../full-run'
import type { CommandShell } from '../command-shell'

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
  >
  limits: Pick<LimitService, 'snapshot' | 'exhaustedUntil'>
  startOptions: (projectId: string, agent: AgentKind) => CreateSessionOptions
  gitEnv: (projectId: string) => Promise<NodeJS.ProcessEnv>
  testEnv: () => Promise<NodeJS.ProcessEnv>
  commandShell: () => Promise<CommandShell>
  runTests: typeof runProjectTests
  runFullRun: typeof runFullRun
  report: (message: string) => void
  dropLimitWait: (sessionId: string) => void
  skillFlows: () => Promise<SkillFlow[]>
  checks: Pick<TaskChecks, 'built' | 'round' | 'testsFixed' | 'resolved'>
  linear?: LinearWorkSource
  pullRequests: (projectId: string) => Promise<PullRequestGh | null>
  readPulls: (projectId: string) => void
  notify: (title: string, body: string) => void
  heavyWork: Pick<HeavyWork, 'enter' | 'whenRoom' | 'share' | 'autoCeiling'>
  reportMachineHeld: (projectId: string, hold: MachineHold | null) => void
  publishTestProgress: (progress: TestProgress) => void
}
