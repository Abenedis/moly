import { textOf } from '../../../shared/content'
import type { ChatItem } from '../../../shared/types'
import { orchestratorConversation } from '../flow'
import type { WorkDeps } from './deps'

export function workConversationId(deps: WorkDeps, projectId: string): string | null {
  return orchestratorConversation(deps.state(), deps.orchestrators.get(projectId).sessionId)
}

export function tellWork(deps: WorkDeps, projectId: string, line: string): void {
  const sessionId = workConversationId(deps, projectId)
  if (sessionId) deps.sessions.notice(sessionId, line)
  else deps.report(line)
}

export function sayOnceInConversation(
  deps: WorkDeps,
  said: Map<string, string[]>,
  projectId: string,
  lines: string[]
): void {
  const sessionId = workConversationId(deps, projectId)
  if (!sessionId && lines.length > 0) return
  const before = said.get(projectId) ?? []
  const fresh = lines.filter((line) => !before.includes(line))
  if (sessionId && fresh.length > 0) deps.sessions.notice(sessionId, fresh.join('\n'))
  said.set(projectId, lines)
}

export function lastAgentSaid(deps: WorkDeps, sessionId: string | undefined): string {
  if (!sessionId) return ''
  const said = deps.sessions
    .transcriptSnapshot(sessionId)
    .findLast(
      (item): item is Extract<ChatItem, { kind: 'agent' | 'thought' }> => item.kind === 'agent'
    )
  return said ? textOf(said.content) : ''
}
