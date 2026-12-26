import {
  accountIdsFor,
  defaultLimitId,
  HAS_DEFAULT_LOGIN,
  type AccountHealth,
  type AgentKind,
  type SpaceIdentity
} from '../../shared/types'
import { needsAccountSignIn } from './account-health'

/**
 * What an installed agent's first session in the space finds: a login that works, the terminal's
 * login signed out, or no account where the agent needs one. Null while the logins do not tell.
 */
export function signInState(
  agent: AgentKind,
  identity: SpaceIdentity,
  health: Record<string, AccountHealth>
): 'signed-in' | 'terminal-signed-out' | 'no-account' | null {
  const listed = accountIdsFor(identity, agent)
  if (listed.length === 0 && !HAS_DEFAULT_LOGIN[agent]) return 'no-account'
  const logins = listed.length > 0 ? listed : [defaultLimitId(agent)]
  if (logins.some((id) => health[id]?.state === 'ok')) return 'signed-in'
  return listed.length === 0 && needsAccountSignIn(health[defaultLimitId(agent)])
    ? 'terminal-signed-out'
    : null
}
