import type { FolderMerge } from './local-merge'
import type { TestRun } from './project-tests'
import type { TestOutputReading } from '../../shared/orchestrator/test-output-reader'
import type { TestRerun } from './test-rerun'
import { rerunPassed, e2eRerunPassed } from '../../shared/orchestrator/full-run'

// updating: it took in the target and tests again before it merges.
export type MergeOutcome =
  | { kind: 'merged' | 'conflict' | 'pull' | 'updating' }
  | Extract<FolderMerge, { kind: 'in-the-way' }>

// The branch a task merges into, by the name its builder knows it by, and that branch's commit now.
export interface MergeTarget {
  target: string
  commit: string
}

// A test turn's hold on the core budget. take waits for room unless the turn already holds it, and
// rejects with the signal's reason when the signal aborts the wait; release may be called at any
// time and again, and a take after it waits for room anew.
export interface TestRoom {
  take(signal: AbortSignal): Promise<void>
  release(): void
}

// The project's main branch tip, where the whole suite runs.
export interface MainTip {
  repoPath: string
  commit: string
}

// A run of a task's tests, with what its output told the board.
export type TaskTestRun = TestRun & { reading?: TestOutputReading }

export const RERUN_PASSED: Record<TestRerun['passes'], (run: TestRun) => boolean> = {
  exit: (run) => run.passed,
  unit: rerunPassed,
  e2e: e2eRerunPassed
}
