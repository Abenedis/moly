import {
  accountIdsFor,
  defaultLimitId,
  HAS_DEFAULT_LOGIN,
  isIsolatedSpace,
  type AccountHealth,
  type AgentKind,
  type Space
} from '../../shared/types'
import { needsAccountSignIn } from './account-health'

/**
 * What an installed agent's first session in the space finds: a login that works, the terminal's
 * login signed out, or no account where the agent needs one. Null while the logins do not tell.
 */
export function signInState(
  agent: AgentKind,
  space: Space,
  health: Record<string, AccountHealth>
): 'signed-in' | 'terminal-signed-out' | 'no-account' | null {
  const listed = accountIdsFor(space.identity, agent)
  const usesTerminal = HAS_DEFAULT_LOGIN[agent] && !isIsolatedSpace(space)
  if (listed.length === 0 && !usesTerminal) return 'no-account'
  const logins = listed.length > 0 ? listed : [defaultLimitId(agent)]
  if (logins.some((id) => health[id]?.state === 'ok')) return 'signed-in'
  return listed.length === 0 && needsAccountSignIn(health[defaultLimitId(agent)])
    ? 'terminal-signed-out'
    : null
}
