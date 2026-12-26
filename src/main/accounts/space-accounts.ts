import {
  AGENT_KINDS,
  EMPTY_IDENTITY,
  accountIdsFor,
  type AppState,
  type Space
} from '../../shared/types'

export { isIsolatedSpace } from '../../shared/types'

// Every AI account the space can start a session on: its identity and its projects' overrides.
export function spaceAccountIds(state: AppState, space: Space): Set<string> {
  const identities = [
    space.identity,
    ...state.projects.filter(({ spaceId }) => spaceId === space.id).map((p) => p.overrides)
  ]
  return new Set([
    ...identities.flatMap((identity) =>
      AGENT_KINDS.flatMap((agent) => accountIdsFor({ ...EMPTY_IDENTITY, ...identity }, agent))
    )
  ])
}

// A session keeps the account it was created with after the space stops listing it.
export function spacesHoldingAccount(state: AppState, accountId: string): Space[] {
  const sessionSpaceIds = new Set(
    state.sessions
      .filter((session) => session.accountId === accountId)
      .map((session) => {
        const task = state.tasks.find(({ id }) => id === session.taskId)
        return state.projects.find(({ id }) => id === task?.projectId)?.spaceId
      })
  )
  return state.spaces.filter(
    (space) => sessionSpaceIds.has(space.id) || spaceAccountIds(state, space).has(accountId)
  )
}
