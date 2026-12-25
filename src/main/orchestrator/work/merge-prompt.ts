import { tEnglish } from '../../../renderer/src/strings/t'
import type { TargetUpdate } from '../local-merge'

export function conflictPrompt(
  target: string,
  { files, commits }: Extract<TargetUpdate, { kind: 'conflict' }>
): string {
  const listed = (lines: string[]): string =>
    lines.length > 0 ? lines.join('\n') : tEnglish('orchestrator.agent.mergeUnlisted')
  return tEnglish('orchestrator.agent.mergeMain', {
    target,
    files: listed(files),
    commits: listed(commits)
  })
}
