import type { AgentKind, AppState, Project, Session, Task } from './types'

// Chats whose replies save restore points: those in a task's worktree, not a planner or the
// orchestrator's home.
export const recordsTurns = (
  task: Pick<Task, 'orchestratorHome'>,
  session: Pick<Session, 'planner'>
): boolean => !task.orchestratorHome && !session.planner

// Grok's adapter cannot branch a conversation.
export const canFork = (agent: AgentKind): boolean => agent !== 'grok'

// The task-wide "another session is working here" rule: main raises the warning with it and the
// renderer lists and clears it with it.
export function otherRunningSessions<T extends Pick<Session, 'id' | 'taskId' | 'status'>>(
  sessions: T[],
  taskId: string,
  exceptId: string
): T[] {
  return sessions.filter(
    (other) => other.taskId === taskId && other.id !== exceptId && other.status === 'running'
  )
}

export function taskSessions(sessions: Session[], taskId: string): Session[] {
  return sessions.filter((session) => session.taskId === taskId)
}

export const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const GROK_SESSION_ID = /^[A-Za-z0-9_-]{8,128}$/

export function agentLogUnnamed(state: AppState, session: Session): boolean {
  return (
    (session.acpSessionId !== null &&
      !(session.agent === 'grok' ? GROK_SESSION_ID : SESSION_ID).test(session.acpSessionId)) ||
    (session.agent !== 'claude' &&
      session.accountId !== null &&
      !state.aiAccounts.some(
        (account) => account.id === session.accountId && account.vendor === session.agent
      ) &&
      !SESSION_ID.test(session.accountId))
  )
}

export function previousSessions(sessions: Session[], sessionId: string): Session[] {
  const previous: Session[] = []
  const seen = new Set([sessionId])
  let successors = new Set([sessionId])
  while (successors.size > 0) {
    const level = sessions.filter(
      (session) =>
        session.supersededBy && successors.has(session.supersededBy) && !seen.has(session.id)
    )
    for (const session of level) seen.add(session.id)
    previous.push(...level)
    successors = new Set(level.map((session) => session.id))
  }
  return previous
}

export function hasWorkRunning(session: Pick<Session, 'status' | 'backgroundWork'>): boolean {
  return session.status === 'running' || Boolean(session.backgroundWork)
}

export function removalUnfinished(session: Session): boolean {
  return session.removing && session.status === 'error'
}

export const SESSION_NAME_MAX_CHARS = 80

export function isLiveSession(
  session: Session,
  { includeRemoving = false }: { includeRemoving?: boolean } = {}
): boolean {
  return !session.archivedAt && (includeRemoving || !session.removing) && !session.supersededBy
}

// The session a link to sessionId opens: where it was continued, if it is still there.
export function openableSession(
  sessions: Session[],
  sessionId: string | null | undefined
): Session | undefined {
  const live = latestSuccessor(sessions, sessionId)
  return live && !live.removing ? live : undefined
}

// Every session of a project can give work to its orchestrator, builders the orchestrator runs
// included, except the orchestrator's own conversation.
export function givesWorkToOrchestrator(state: AppState, session: Session | undefined): boolean {
  const task = state.tasks.find(({ id }) => id === session?.taskId)
  return !task?.orchestratorHome && projectOfSession(state, session) !== undefined
}

export function projectOfSession(
  state: AppState,
  session: Session | undefined
): Project | undefined {
  const task = state.tasks.find(({ id }) => id === session?.taskId)
  return state.projects.find(({ id }) => id === task?.projectId)
}

export function latestSuccessor(
  sessions: Session[],
  id: string | null | undefined
): Session | undefined {
  const byId = new Map(sessions.map((session) => [session.id, session]))
  const seen = new Set<string>()
  let session = id ? byId.get(id) : undefined
  while (session?.supersededBy) {
    if (seen.has(session.id)) return undefined
    seen.add(session.id)
    session = byId.get(session.supersededBy)
  }
  return session
}

export interface SidebarSessions {
  byTask: ReadonlyMap<string, Session[]>
  byId: ReadonlyMap<string, Session>
  bySpawner: ReadonlyMap<string | null, Session[]>
}

export function sidebarSessions(sessions: Session[]): SidebarSessions {
  return {
    byTask: Map.groupBy(sessions, (session) => session.taskId),
    byId: new Map(sessions.map((session) => [session.id, session])),
    bySpawner: Map.groupBy(sessions, (session) => session.spawnedBySessionId)
  }
}

export function pastTaskSessions({ byTask, byId }: SidebarSessions, taskId: string): Session[] {
  const leftLiveAt = (session: Session): string =>
    session.archivedAt ??
    (session.supersededBy ? byId.get(session.supersededBy)?.createdAt : undefined) ??
    session.createdAt
  return (byTask.get(taskId) ?? [])
    .filter((session) => session.archivedAt || session.supersededBy)
    .sort((a, b) => leftLiveAt(b).localeCompare(leftLiveAt(a)))
}

export function continuedTo({ byId }: SidebarSessions, session: Session): string | undefined {
  return session.supersededBy ? byId.get(session.supersededBy)?.name : undefined
}

export const DAY_MS = 24 * 60 * 60 * 1000
const SESSION_RETENTION_MS = 30 * DAY_MS
export const SESSION_EXPIRY_TICK_MS = DAY_MS

export function sessionDeletionDate(now = Date.now()): string {
  return new Date(now + SESSION_RETENTION_MS).toISOString()
}

export function deletionDaysLeft(deleteAfter: string, now: number): number {
  const today = new Date(now)
  const deadline = new Date(deleteAfter)
  today.setHours(0, 0, 0, 0)
  deadline.setHours(0, 0, 0, 0)
  return Math.max(0, Math.round((deadline.getTime() - today.getTime()) / DAY_MS))
}
