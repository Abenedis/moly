import { useEffect } from 'react'
import {
  AGENT_KINDS,
  type AgentKind,
  type AppState,
  type SpaceIdentity
} from '../../../shared/types'
import { signInState } from '../first-run'
import { agentName } from '../format'
import { currentSpace } from '../space-navigation'
import { run, useMoly } from '../store'
import { t } from '../strings/t'
import { AgentLogo } from './AgentLogo'
import { CliInstallControl } from './CliInstallControl'
import { RowGroup } from './SettingRows'
import { StatusGlyph } from './StatusGlyph'

export function FirstRunAgents({ state }: { state: AppState }): React.JSX.Element | null {
  const selectedSpaceId = useMoly((store) => store.selectedSpaceId)
  const space = currentSpace(state, selectedSpaceId, null)
  const found = useMoly(
    ({ cliCheck }) => AGENT_KINDS.filter((agent) => cliCheck?.current[agent] != null).length
  )
  useEffect(() => {
    if (found > 0) run(window.moly.checkAccounts())
  }, [found])
  useEffect(() => {
    window.addEventListener('focus', lookAgain)
    return () => window.removeEventListener('focus', lookAgain)
  }, [])
  if (!space) return null
  return (
    <div className="mx-auto mt-8 w-full max-w-[480px] px-4 pb-8">
      <RowGroup title={t('board.firstRunAgents')} lead={t('board.firstRunAgentsLead')}>
        {AGENT_KINDS.map((agent) => (
          <AgentRow key={agent} agent={agent} identity={space.identity} />
        ))}
      </RowGroup>
    </div>
  )
}

// An agent may have been installed or signed in from a terminal meanwhile. The logins come last,
// because an agent not found yet cannot tell whether it is signed in.
function lookAgain(): void {
  const current = useMoly.getState().cliCheck?.current
  const missing = AGENT_KINDS.filter((agent) => current?.[agent] === null)
  run(
    Promise.all(missing.map((agent) => window.moly.refreshCli(agent))).then(() =>
      window.moly.checkAccounts()
    )
  )
}

function AgentRow({
  agent,
  identity
}: {
  agent: AgentKind
  identity: SpaceIdentity
}): React.JSX.Element {
  const installed = useMoly((store) => store.cliCheck?.current[agent] != null)
  const health = useMoly((store) => store.accountHealth)
  const signIn = installed ? signInState(agent, identity, health) : null
  return (
    <div className="flex items-start gap-2.5 px-3.5 py-2.5 text-[13px]">
      <span className="flex h-5 items-center">
        <AgentLogo agent={agent} decorative />
      </span>
      <div className="min-w-0 flex-1">
        <span className="block font-medium">{t(`accountsPage.vendor.${agent}`)}</span>
        <CliInstallControl agent={agent} />
        {signIn === 'terminal-signed-out' && (
          <p className="text-xs leading-[18px] text-muted">
            {t('accounts.defaultSignedOut', { vendor: agentName(agent) })}
          </p>
        )}
        {signIn === 'no-account' && (
          <p className="text-xs leading-[18px] text-muted">
            {t('newTask.noAccount', { agent: agentName(agent) })}
          </p>
        )}
      </div>
      {signIn === 'signed-in' && (
        <span className="flex items-center gap-1.5 text-xs text-fg-2">
          <StatusGlyph state="done" />
          {t('accounts.signedIn')}
        </span>
      )}
    </div>
  )
}
