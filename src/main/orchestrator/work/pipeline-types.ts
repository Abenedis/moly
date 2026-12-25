import type { FolderMerge } from '../local-merge'
import type { TestRun } from '../project-tests'
import type { TestOutputReading } from '../../../shared/orchestrator/test-output-reader'
import type { TestRerun } from '../test-rerun'
import { rerunPassed, e2eRerunPassed } from '../../../shared/orchestrator/full-run'

export type MergeOutcome =
  | { kind: 'merged' | 'conflict' | 'pull' | 'updating' }
  | Extract<FolderMerge, { kind: 'in-the-way' }>

export interface MergeTarget {
  target: string
  commit: string
}

export interface TestRoom {
  take(signal: AbortSignal): Promise<void>
  release(): void
}

export interface MainTip {
  repoPath: string
  commit: string
}

export type TaskTestRun = TestRun & { reading?: TestOutputReading }

export const RERUN_PASSED: Record<TestRerun['passes'], (run: TestRun) => boolean> = {
  exit: (run) => run.passed,
  unit: rerunPassed,
  e2e: e2eRerunPassed
}
