import { dayOf } from '../../../shared/day'
import { linearTicketOf, type LinearStage } from '../../../shared/orchestrator/linear-work'
import { sessionsCost } from '../../../shared/orchestrator/spend'
import type { SessionCost } from '../../../shared/types'
import { linearTrouble } from '../linear-source'
import type { WorkDeps } from './deps'
import type { WorkContext } from './context'
import { workConversationId } from './conversation'

export function recordedCost(
  d: WorkDeps,
  molyTaskId: string | null | undefined
): { cost?: SessionCost } {
  const cost = sessionsCost(d.state().sessions, molyTaskId, dayOf(new Date()))
  return cost ? { cost } : {}
}

export function checkRemarksFixed(d: WorkDeps, builderId: string | undefined): number {
  const session = d.state().sessions.find(({ id }) => id === builderId)
  return (session?.work?.items ?? []).reduce((sum, { counts }) => sum + counts.applied, 0)
}

function sayLinear(
  d: WorkDeps,
  ctx: WorkContext,
  projectId: string,
  line: string,
  channel = projectId
): void {
  if (ctx.linearSaid.get(channel) === line) return
  const sessionId = workConversationId(d, projectId)
  if (!sessionId) return
  d.sessions.notice(sessionId, line)
  ctx.linearSaid.set(channel, line)
}

export function moveTicket(
  d: WorkDeps,
  ctx: WorkContext,
  projectId: string,
  taskId: string,
  stage: LinearStage,
  commentBody?: string
): void {
  const { linear } = d
  const state = d.orchestrators.get(projectId)
  const task = state.tasks.find(({ id }) => id === taskId)
  const goal = state.goals.find(({ id }) => id === task?.goalId)
  const ticket = goal && linearTicketOf(goal.source)
  if (!linear || !task || !ticket) return
  const move = (ctx.moveTails.get(ticket.id) ?? Promise.resolve())
    .then(() => linear.moveIssue(projectId, ticket.id, stage, task.title, commentBody))
    .catch((error: unknown) => sayLinear(d, ctx, projectId, linearTrouble(error)))
    .finally(() => {
      ctx.moves.delete(move)
      if (ctx.moveTails.get(ticket.id) === move) ctx.moveTails.delete(ticket.id)
    })
  ctx.moves.add(move)
  ctx.moveTails.set(ticket.id, move)
}
