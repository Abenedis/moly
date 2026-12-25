import { LogIn, Plus } from 'lucide-react'
import { withTilde } from '../../../shared/home-path'
import type { Platform } from '../../../shared/platform'
import { sidebarItems } from '../../../shared/sidebar-order'
import {
  agentCliCoverage,
  canReachFirstRunStep,
  firstRunStepIndex,
  nextFirstRunStep,
  priorFirstRunStep,
  type FirstRunAccountVendor,
  type FirstRunWizardStep,
  FIRST_RUN_WIZARD_STEPS
} from '../../../shared/first-run-wizard'
import {
  AGENT_KINDS,
  defaultLimitId,
  HAS_DEFAULT_LOGIN,
  type AccountHealth,
  type AccountKind,
  type AgentKind,
  type AppState,
  type ProjectLocation
} from '../../../shared/types'
import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { needsAccountSignIn } from '../account-health'
import { errorMessage } from '../format'
import { currentPlatform } from '../platform'
import {
  accountLoginBusy,
  loginNoticeKey,
  openNewProject,
  revealProject,
  run,
  startAccountLogin,
  useMoly
} from '../store'
import { t } from '../strings/t'
import { commitChanges, type CommitEdits } from '../commit-changes'
import { AgentLogo } from './AgentLogo'
import { CliInstallControl } from './CliInstallControl'
import { LoginNotice } from './AccountsPanel'
import { CommitAuthorFields } from './CommitAuthorFields'
import { StatusGlyph } from './StatusGlyph'

function isAgentKind(kind: AccountKind): kind is AgentKind {
  return AGENT_KINDS.some((agent) => agent === kind)
}

function childPath(parent: string, name: string, platform: Platform): string {
  return platform === 'windows'
    ? `${parent.replace(/[\\/]$/, '')}\\${name}`
    : `${parent.replace(/\/$/, '')}/${name}`
}

function vendorSignedIn(
  state: AppState,
  health: Record<string, AccountHealth | undefined>,
  vendor: AgentKind
): boolean {
  for (const account of state.aiAccounts.filter(({ vendor: v }) => v === vendor)) {
    const row = health[account.id]
    if (row !== undefined && !needsAccountSignIn(row)) return true
  }
  if (HAS_DEFAULT_LOGIN[vendor]) {
    const row = health[defaultLimitId(vendor)]
    return row !== undefined && !needsAccountSignIn(row)
  }
  const account = state.aiAccounts.find(({ vendor: v }) => v === vendor)
  if (!account) return false
  const row = health[account.id]
  return row !== undefined && !needsAccountSignIn(row)
}

export function FirstRunWizard({ state }: { state: AppState }): React.JSX.Element {
  const check = useMoly((store) => store.cliCheck)
  const health = useMoly((store) => store.accountHealth)
  const login = useMoly((store) => store.accountLogin)
  const loginKind = useMoly((store) => store.accountLoginKind)
  const busyLogin = accountLoginBusy(login)
  const current = check?.current ?? { claude: null, codex: null, grok: null }

  const [step, setStep] = useState<FirstRunWizardStep>('agents')
  const [accountSkipped, setAccountSkipped] = useState(false)
  const [pickedVendor, setPickedVendor] = useState<FirstRunAccountVendor | null>(null)

  const signedIn = pickedVendor !== null && vendorSignedIn(state, health, pickedVendor)
  const account = { skipped: accountSkipped, signedIn }

  useEffect(() => {
    if (check !== null) return
    run(window.moly.getCliCheck())
  }, [check])

  const goTo = (target: FirstRunWizardStep): void => {
    if (!canReachFirstRunStep(target, current, account)) return
    setStep(target)
  }

  const goNext = (): void => {
    const next = nextFirstRunStep(step, current, account)
    if (next) setStep(next)
  }

  const goBack = (): void => {
    const prior = priorFirstRunStep(step)
    if (prior) setStep(prior)
  }

  const skipAccount = (): void => {
    setAccountSkipped(true)
    setPickedVendor(null)
    setStep('project')
  }

  const pickVendor = (vendor: FirstRunAccountVendor): void => {
    setAccountSkipped(false)
    setPickedVendor(vendor)
  }

  return (
    <div className="mx-auto mt-10 flex w-full max-w-[560px] flex-col gap-4 px-4 pb-8">
      <header className="grid justify-items-center gap-2 text-center">
        <h2 className="text-[15px] font-semibold">{t('board.firstRunTitle')}</h2>
        <p className="text-xs text-muted">{t('board.firstRunBody')}</p>
        <button type="button" className="btn btn-primary btn-lg mt-1" onClick={openNewProject}>
          <Plus />
          {t('board.addProjectFolder')}
        </button>
      </header>
      <nav
        className="flex flex-wrap justify-center gap-2"
        aria-label={t('board.firstRunWizard.stepsLabel')}
      >
        {FIRST_RUN_WIZARD_STEPS.map((id) => {
          const reachable = canReachFirstRunStep(id, current, account)
          const active = step === id
          const done = firstRunStepIndex(id) < firstRunStepIndex(step)
          return (
            <button
              key={id}
              type="button"
              className={`btn text-xs ${active ? 'btn-primary' : ''} ${!reachable && !active ? 'opacity-50' : ''}`}
              disabled={!reachable && !active}
              aria-current={active ? 'step' : undefined}
              onClick={() => goTo(id)}
            >
              {t(`board.firstRunWizard.step.${id}`)}
              {done && !active ? ' ✓' : ''}
            </button>
          )
        })}
      </nav>

      <section className="working-card grid gap-4 p-4">
        {step === 'agents' && <AgentsStep coverage={agentCliCoverage(current)} onNext={goNext} />}
        {step === 'account' && (
          <AccountStep
            pickedVendor={pickedVendor}
            signedIn={signedIn}
            accountSkipped={accountSkipped}
            login={login}
            loginKind={loginKind}
            busyLogin={busyLogin}
            onPick={pickVendor}
            onSkip={skipAccount}
            onBack={goBack}
            onNext={goNext}
          />
        )}
        {step === 'project' && <ProjectStep state={state} onBack={goBack} />}
      </section>
    </div>
  )
}

function AgentsStep({
  coverage,
  onNext
}: {
  coverage: ReturnType<typeof agentCliCoverage>
  onNext: () => void
}): React.JSX.Element {
  const ready = coverage !== 'none'
  return (
    <>
      <header className="grid gap-1">
        <h2 className="text-[15px] font-semibold">{t('board.firstRunWizard.agents.title')}</h2>
        <p className="text-xs text-muted">{t('board.firstRunWizard.agents.lead')}</p>
        <p className="text-xs text-muted">{t('board.firstRunWizard.agents.cliNote')}</p>
      </header>
      <ul className="grid gap-3">
        {AGENT_KINDS.map((agent) => (
          <li
            key={agent}
            className="flex min-h-[26px] items-start justify-between gap-3 border-b border-line pb-3 last:border-0 last:pb-0"
          >
            <div className="flex min-w-0 items-center gap-2 pt-0.5">
              <AgentLogo agent={agent} decorative />
              <span className="text-[13px] font-medium">{t(`accountsPage.vendor.${agent}`)}</span>
            </div>
            <p className="min-w-0 flex-1 text-right">
              <CliInstallControl agent={agent} />
            </p>
          </li>
        ))}
      </ul>
      <p className="text-xs text-muted">
        {t(
          `board.firstRunWizard.agents.hint${coverage === 'none' ? 'None' : coverage === 'all' ? 'All' : 'Some'}`
        )}
      </p>
      <footer className="flex justify-end border-t border-line pt-3">
        <button type="button" className="btn btn-primary" disabled={!ready} onClick={onNext}>
          {t('board.firstRunWizard.next')}
        </button>
      </footer>
    </>
  )
}

function AccountStep({
  pickedVendor,
  signedIn,
  accountSkipped,
  login,
  loginKind,
  busyLogin,
  onPick,
  onSkip,
  onBack,
  onNext
}: {
  pickedVendor: FirstRunAccountVendor | null
  signedIn: boolean
  accountSkipped: boolean
  login: ReturnType<typeof useMoly.getState>['accountLogin']
  loginKind: AccountKind | null
  busyLogin: boolean
  onPick: (vendor: FirstRunAccountVendor) => void
  onSkip: () => void
  onBack: () => void
  onNext: () => void
}): React.JSX.Element {
  const statusKey = signedIn
    ? 'signedIn'
    : accountSkipped
      ? 'skipped'
      : pickedVendor
        ? 'pickSignIn'
        : 'pickProvider'

  return (
    <>
      <header className="grid gap-1">
        <h2 className="text-[15px] font-semibold">{t('board.firstRunWizard.account.title')}</h2>
        <p className="text-xs text-muted">{t('board.firstRunWizard.account.lead')}</p>
      </header>
      <div className="grid gap-2 sm:grid-cols-3">
        {AGENT_KINDS.map((agent) => (
          <button
            key={agent}
            type="button"
            className={`flex flex-col items-start gap-1 rounded-lg border p-3 text-left ${
              pickedVendor === agent ? 'border-accent bg-sel' : 'border-line hover:bg-fill'
            }`}
            onClick={() => onPick(agent)}
          >
            <AgentLogo agent={agent} decorative />
            <span className="text-[13px] font-medium">{t(`accountsPage.vendor.${agent}`)}</span>
            <span className="text-xs text-muted">
              {t(`board.firstRunWizard.account.provider.${agent}`)}
            </span>
          </button>
        ))}
      </div>
      <p className="text-xs text-muted">{t(`board.firstRunWizard.account.status.${statusKey}`)}</p>
      {login && loginKind && isAgentKind(loginKind) && (
        <LoginNotice login={login} kind={loginKind} key={loginNoticeKey(login)} />
      )}
      <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3">
        <button type="button" className="btn" onClick={onBack}>
          {t('board.firstRunWizard.back')}
        </button>
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" className="btn btn-ghost" onClick={onSkip}>
            {t('board.firstRunWizard.account.skip')}
          </button>
          {pickedVendor && !signedIn && (
            <button
              type="button"
              className="btn btn-primary"
              disabled={busyLogin}
              onClick={() => startAccountLogin(pickedVendor, {})}
            >
              <LogIn />
              {t('board.firstRunWizard.account.signIn')}
            </button>
          )}
          {(signedIn || accountSkipped) && (
            <button type="button" className="btn btn-primary" onClick={onNext}>
              {t('board.firstRunWizard.next')}
            </button>
          )}
        </div>
      </footer>
    </>
  )
}

function ProjectStep({
  state,
  onBack
}: {
  state: AppState
  onBack: () => void
}): React.JSX.Element {
  const platform = currentPlatform()
  const [name, setName] = useState('')
  const [location, setLocation] = useState<ProjectLocation | null>(null)
  const [checked, setChecked] = useState<{ path: string; error: string | null } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const selected = useMoly((store) => store.selectedSpaceId)
  const spaceId = selected ?? sidebarItems(state.spaces)[0]?.id ?? ''
  const space = state.spaces.find((candidate) => candidate.id === spaceId)
  const [author, setAuthor] = useState<Awaited<
    ReturnType<typeof window.moly.gitCommitAuthor>
  > | null>(null)
  const [typed, setTyped] = useState<{ spaceId: string; edits: CommitEdits }>({
    spaceId,
    edits: {}
  })
  const edits = typed.spaceId === spaceId ? typed.edits : {}
  const titleId = useId()
  const pending = useRef(false)
  const target = location ? childPath(location.parentPath, name, platform) : ''
  const shownPath = location ? withTilde(target, location.homePath, platform) : ''

  useEffect(() => {
    let active = true
    window.moly.projectLocation().then(
      (value) => {
        if (active) setLocation(value)
      },
      (failure) => {
        if (active) setError(errorMessage(failure))
      }
    )
    window.moly.gitCommitAuthor().then(
      (value) => {
        if (active) setAuthor(value)
      },
      (failure) => {
        if (active) setError(errorMessage(failure))
      }
    )
    return () => {
      active = false
    }
  }, [])

  useEffect(() => {
    if (!location || !name) return
    let active = true
    window.moly.checkProjectFolder(location.parentPath, name).then(
      (folderError) => {
        if (active) setChecked({ path: target, error: folderError })
      },
      (failure) => {
        if (active) setChecked({ path: target, error: errorMessage(failure) })
      }
    )
    return () => {
      active = false
    }
  }, [location, name, target])

  const ready = !!name && checked?.path === target && !checked.error && !!spaceId

  const chooseParent = async (): Promise<void> => {
    if (!location) return
    try {
      const parentPath = await window.moly.pickProjectParent(location.parentPath)
      if (parentPath) {
        setChecked(null)
        setLocation({ ...location, parentPath })
      }
    } catch (failure) {
      setError(errorMessage(failure))
    }
  }

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (pending.current || !ready || !location || !space) return
    pending.current = true
    setBusy(true)
    setError(null)
    try {
      const project = await window.moly.createProject({
        parentPath: location.parentPath,
        name,
        spaceId,
        ...commitChanges(space.identity, edits)
      })
      revealProject(project)
    } catch (failure) {
      setError(errorMessage(failure))
      pending.current = false
      setBusy(false)
    }
  }

  return (
    <form className="grid gap-4" onSubmit={(event) => void submit(event)} aria-labelledby={titleId}>
      <header className="grid gap-1">
        <h2 id={titleId} className="text-[15px] font-semibold">
          {t('board.firstRunWizard.project.title')}
        </h2>
        <p className="text-xs text-muted">{t('board.firstRunWizard.project.lead')}</p>
      </header>
      <button type="button" className="btn btn-primary" onClick={openNewProject}>
        <Plus />
        {t('board.addProjectFolder')}
      </button>
      <p className="text-xs text-muted">{t('board.firstRunWizard.project.orCreate')}</p>
      <label className="field">
        {t('project.name')}
        <input
          autoFocus
          className="input"
          value={name}
          disabled={busy}
          onChange={(event) => {
            setChecked(null)
            setName(event.target.value)
          }}
        />
      </label>
      <div className="field">
        <span>{t('project.location')}</span>
        <div className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 flex-1 truncate text-xs text-muted" title={target}>
            {shownPath}
          </span>
          <button
            type="button"
            className="btn"
            disabled={busy || !location}
            onClick={() => void chooseParent()}
          >
            {t('project.choose')}
          </button>
        </div>
      </div>
      {checked?.path === target && checked.error && (
        <p role="alert" className="text-xs text-st-error">
          {checked.error}
        </p>
      )}
      {space && (
        <CommitAuthorFields
          space={space}
          author={author}
          edits={edits}
          disabled={busy}
          onEdit={(next) => setTyped({ spaceId, edits: next })}
        />
      )}
      {error && (
        <p role="alert" className="flex items-start gap-2 text-xs text-st-error">
          <StatusGlyph state="error" />
          <span className="min-w-0 [overflow-wrap:anywhere]">{error}</span>
        </p>
      )}
      <footer className="flex flex-wrap justify-between gap-2 border-t border-line pt-3">
        <button type="button" className="btn" disabled={busy} onClick={onBack}>
          {t('board.firstRunWizard.back')}
        </button>
        <button type="submit" className="btn btn-primary" disabled={busy || !ready}>
          {t('project.create')}
        </button>
      </footer>
    </form>
  )
}
