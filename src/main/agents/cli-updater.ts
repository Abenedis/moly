import { realpath } from 'node:fs/promises'
import { t } from '../../renderer/src/strings/t'
import { compareVersions, newerFound, offeredVersion } from '../../shared/cli-versions'
import { messageOf } from '../../shared/errors'
import type { Platform } from '../../shared/platform'
import {
  UPDATABLE_AGENTS,
  type CliUpdate,
  type CliUpdateStatus,
  type MolyEvent,
  type Session,
  type UpdatableAgent
} from '../../shared/types'
import type { StateStore } from '../store'
import {
  detectChannel,
  latestVersionCommand,
  parseBrewVersion,
  parseVersion,
  updateCommand,
  updateFailureReason,
  type ChannelCommand,
  type CliChannel
} from './cli-channel'
import { UPDATE_DEADLINE_MS, type ChannelRunner } from './channel-runner'
import type { CliCommand } from './cli-command'
import { lastLine } from './cli-installers'
import { takeUpdateLock } from './cli-update-lock'
import {
  checkDue,
  decideUpdate,
  type LatestVersion,
  type UpdateDecision,
  type UpdateFacts
} from './cli-update-policy'

const TICK_MS = 60 * 60_000
// The lock is held through the update, stopping it at its deadline and reading the new version.
const LOCK_STALE_MS = 2 * UPDATE_DEADLINE_MS

/** What an agent's work under way turned out to be, whether or not it succeeded. */
type WorkKind = 'check' | 'update'

export interface CliUpdaterDeps {
  platform: Platform
  store: Pick<StateStore, 'read' | 'update'>
  runner: ChannelRunner
  /** The login shell's env with ambient credentials dropped, read fresh. */
  shellEnv: () => Promise<NodeJS.ProcessEnv>
  /** The first `bin` on `pathValue`, Moly's own shims skipped. */
  findCli: (bin: string, pathValue: string) => Promise<CliCommand | null>
  readVersion: (agent: UpdatableAgent, cli: CliCommand, env: NodeJS.ProcessEnv) => Promise<string>
  minimumVersion: (agent: UpdatableAgent) => string
  /** The version a new session of `agent` would start, or null when none can be read; never rejects. */
  installedVersion: (agent: UpdatableAgent) => Promise<string | null>
  /** A session of `agent` starts, works a turn or runs background work, or its CLI is being checked or installed. */
  busy: (agent: UpdatableAgent) => boolean
  /** Settles once no self-check or installer uses the CLI of `agent`. */
  whenCliFree: (agent: UpdatableAgent) => Promise<void>
  /** Stops the sessions of `agent`, runs `install`, which returns the version it left, and continues their cut work. */
  restartSessions: (
    agent: UpdatableAgent,
    install: () => Promise<string>,
    deadlineMs: number
  ) => Promise<void>
  /** New starts of `agent` wait until `settled` settles, at most `deadlineMs`. */
  holdStarts: (agent: UpdatableAgent, settled: Promise<unknown>, deadlineMs: number) => void
  /** Re-reads the CLI for the self-check notice. */
  refresh: (agent: UpdatableAgent) => Promise<unknown>
  /** Running sessions of `agent` move to the installed binary at their next idle. */
  releaseAtIdle: (agent: UpdatableAgent) => void
  /** Sessions of `agent` that its outdated CLI stopped go on with the installed one. */
  resumeOutdated: (agent: UpdatableAgent) => void
  /** Where the cross-run update locks live: the OS temp folder. */
  lockFolder: string
  /** The status after a check or update begins or ends, or a look finds another version. */
  publish: (status: CliUpdateStatus) => void
}

/** One CLI as found by a check, ready to update. */
interface Found {
  cli: CliCommand
  real: string
  channel: CliChannel
  installed: string
  latest: LatestVersion
  env: NodeJS.ProcessEnv
}

/** The agent to look at when `event` says one of its sessions has left 'running'. */
export function pausedAgent(
  event: MolyEvent,
  sessions: readonly Pick<Session, 'id' | 'agent'>[]
): UpdatableAgent | null {
  if (event.type !== 'session-status' || event.status === 'running') return null
  const agent = sessions.find(({ id }) => id === event.sessionId)?.agent
  return UPDATABLE_AGENTS.find((updatable) => updatable === agent) ?? null
}

/**
 * Keeps Claude Code and Codex current through the channel each was installed with: checks each once a day
 * and, with the setting on, updates while no session of that agent is mid-turn. What it learns is saved in
 * AppState.cliUpdates, so an update found but not installed is taken up again once the agent's sessions go
 * idle, at a tick or at the next launch. A failure is saved there too and leaves the old version; a failed
 * install is not repeated each time the agent goes idle, and a failed lookup is asked again at the next tick.
 * An update the author asks for does not wait for idle: it restarts the agent's sessions around the install.
 * A version installed outside Moly is seen by a local look or by a check, and moves the sessions too.
 */
export class CliUpdater {
  private timer: NodeJS.Timeout | null = null
  private readonly running = new Map<UpdatableAgent, Promise<WorkKind>>()
  /** Agents whose work under way was asked to update or has begun to. */
  private readonly updating = new Set<UpdatableAgent>()
  /** Agents whose last check met another Moly run's update lock. */
  private readonly lockedOut = new Set<UpdatableAgent>()
  private readonly looking = new Map<UpdatableAgent, Promise<void>>()
  private disposed = false

  constructor(private readonly deps: CliUpdaterDeps) {}

  /** Settles once the first check and looks are done; failures are saved, never thrown. */
  async start(): Promise<void> {
    for (const agent of UPDATABLE_AGENTS) {
      if (this.saved(agent).later !== null) this.save(agent, { later: null })
    }
    // A self-check or an installer can hold the CLI and ends with no turn, so ticks look for it too.
    this.timer = setInterval(() => {
      void this.check((agent) => this.due(agent))
      void this.lookAtAll()
    }, TICK_MS)
    await Promise.all([
      this.check((agent) => this.due(agent) || newerFound(this.saved(agent))),
      this.lookAtAll()
    ])
  }

  /** A session's status or background work changed; call it once `busy` answers for the change. */
  sessionsChanged(): void {
    // A failure or a held lock waits for a tick, so the channel is not asked again at every change.
    void this.check(
      (agent) =>
        this.saved(agent).failure === null &&
        !this.lockedOut.has(agent) &&
        this.due(agent) &&
        !this.deps.busy(agent)
    )
  }

  /** Reads the installed version alone: no channel is asked and nothing shows as checking. */
  lookAtInstalled(agent: UpdatableAgent): Promise<void> {
    // Work under way reads the version itself, and may be replacing the CLI.
    if (this.disposed || this.running.has(agent)) return Promise.resolve()
    const existing = this.looking.get(agent)
    if (existing) return existing
    const look = this.look(agent).finally(() => this.looking.delete(agent))
    this.looking.set(agent, look)
    return look
  }

  status(): CliUpdateStatus {
    return {
      updates: this.deps.store.read((state) => state.cliUpdates),
      running: [...this.running.keys()],
      updating: [...this.updating]
    }
  }

  /** Saves that the author put off the version now offered; a newer one is offered again. */
  postpone(agent: UpdatableAgent): void {
    this.save(agent, { later: offeredVersion(this.saved(agent)) })
    this.publish()
  }

  /** Updates now, whatever the setting and however busy the sessions; an update under way is joined. */
  async updateNow(agent: UpdatableAgent): Promise<CliUpdateStatus> {
    for (let work = this.running.get(agent); work; work = this.running.get(agent)) {
      if ((await work) === 'update') return this.status()
    }
    await this.once(agent, () => {
      this.updating.add(agent)
      return this.checkOne(agent, true)
    })
    return this.status()
  }

  /** Checks both CLIs whatever the day's last check found; settles when the checks and any update end. */
  async checkNow(): Promise<CliUpdateStatus> {
    // A check or update already running ended before this one starts, so it is never joined.
    await Promise.all(this.running.values())
    await this.check(() => true)
    return this.status()
  }

  async dispose(): Promise<void> {
    this.disposed = true
    if (this.timer) clearInterval(this.timer)
    await this.deps.runner.dispose()
    await Promise.all([...this.running.values(), ...this.looking.values()])
  }

  private async check(wanted: (agent: UpdatableAgent) => boolean): Promise<void> {
    await Promise.all(
      UPDATABLE_AGENTS.map((agent) =>
        wanted(agent) ? this.once(agent, () => this.checkOne(agent, false)) : undefined
      )
    )
  }

  private async lookAtAll(): Promise<void> {
    await Promise.all(UPDATABLE_AGENTS.map((agent) => this.lookAtInstalled(agent)))
  }

  private async look(agent: UpdatableAgent): Promise<void> {
    const before = this.saved(agent).installed
    const version = await this.deps.installedVersion(agent)
    // Work begun or ended meanwhile leaves this reading stale.
    const stale = this.running.has(agent) || this.saved(agent).installed !== before
    if (version === null || version === before || stale || this.disposed) return
    await this.recordInstalled(agent, version)
    this.publish()
  }

  // A version Moly did not install itself; a failure saved for the one before no longer applies.
  private async recordInstalled(agent: UpdatableAgent, version: string): Promise<void> {
    const { installed, checkedAt } = this.saved(agent)
    if (version === installed) return
    this.save(agent, { installed: version, failure: null })
    // Before the first check there is no earlier version. After one, none means the CLI was gone or
    // unreadable; releasing then is harmless, keeping a session on a removed CLI is not.
    if (installed !== null || checkedAt !== null) await this.followUp(agent, true)
  }

  private async followUp(agent: UpdatableAgent, release: boolean): Promise<void> {
    // The new version is saved; what follows cannot make it a failure.
    try {
      if (release) this.deps.releaseAtIdle(agent)
      const { installed } = this.saved(agent)
      if (installed !== null && compareVersions(installed, this.deps.minimumVersion(agent)) >= 0)
        this.deps.resumeOutdated(agent)
      await this.deps.refresh(agent)
    } catch (error) {
      console.error('Following up on the changed CLI failed', messageOf(error))
    }
  }

  // Decided before a check counts as running, so a tick with nothing due publishes nothing.
  private due(agent: UpdatableAgent): boolean {
    const { checkedAt, installed, latest, untried } = this.saved(agent)
    if (checkDue(checkedAt, Date.now())) return true
    if (!untried || installed === null) return false
    const known: LatestVersion =
      latest === null ? { kind: 'unreported' } : { kind: 'known', version: latest }
    return this.decide(agent, { updatable: true, installed, latest: known }, false) === 'update'
  }

  private decide(
    agent: UpdatableAgent,
    found: Pick<UpdateFacts, 'updatable' | 'installed' | 'latest'>,
    asked: boolean
  ): UpdateDecision {
    const { later } = this.saved(agent)
    const latest = found.latest.kind === 'known' ? found.latest.version : null
    const putOff =
      later !== null && later === offeredVersion({ installed: found.installed, latest })
    return decideUpdate({
      ...found,
      auto: asked || (this.auto() && !putOff),
      minimum: this.deps.minimumVersion(agent),
      busy: !asked && this.deps.busy(agent)
    })
  }

  // One check or update per agent at a time; a call while one runs joins it. A failure is saved, never thrown.
  private once(agent: UpdatableAgent, work: () => Promise<void>): Promise<WorkKind> {
    const existing = this.running.get(agent)
    if (existing) return existing
    if (this.disposed) return Promise.resolve('check')
    const run = work()
      .catch((error: unknown) => {
        if (this.disposed) return
        const at = new Date().toISOString()
        const duringUpdate = this.updating.has(agent)
        this.save(agent, {
          checkedAt: at,
          failure: { at, reason: messageOf(error), duringUpdate }
        })
      })
      .then((): WorkKind => (this.updating.delete(agent) ? 'update' : 'check'))
      .finally(() => {
        this.running.delete(agent)
        this.publish()
      })
    this.running.set(agent, run)
    this.publish()
    return run
  }

  /** `asked`: the author clicked Update, so every way it cannot happen is an error to show. */
  private async checkOne(agent: UpdatableAgent, asked: boolean): Promise<void> {
    this.lockedOut.delete(agent)
    if (asked) await this.deps.whenCliFree(agent)
    const env = updateEnv(await this.deps.shellEnv())
    const cli = await this.deps.findCli(agent, env['PATH'] ?? '')
    if (cli === null) {
      // Not installed: asked again tomorrow, not at every tick.
      this.save(agent, { checkedAt: new Date().toISOString(), installed: null })
      if (asked) throw new Error(t('cliUpdate.toolMissing', { tool: agent }))
      return
    }
    // A Windows npm launcher is read and replaced by node and the package's script; the script shows the channel.
    const found = cli.args[0] ?? cli.command
    const real = await realpath(found)
    const channel = detectChannel(agent, found, real, this.deps.platform)
    const installed = await this.deps.readVersion(agent, cli, env)
    if (this.disposed) return
    await this.recordInstalled(agent, installed)
    const latest = await this.latest(agent, channel, cli, env)
    if (this.disposed) return
    const updatable = updateCommand(agent, channel) !== null
    this.save(agent, {
      checkedAt: new Date().toISOString(),
      latest: latest.kind === 'known' ? latest.version : null,
      untried: updatable,
      failure: null
    })
    const decision = this.decide(agent, { updatable, installed, latest }, asked)
    if (decision === 'update') {
      await this.update(agent, { cli, real, channel, installed, latest, env }, asked)
    } else if (asked && decision === 'unsupported') {
      const name = t(`accountsPage.vendor.${agent}`)
      const minimum = this.deps.minimumVersion(agent)
      throw new Error(
        updatable
          ? t('cliUpdate.nothingNewer', { agent: name, version: installed, minimum })
          : t('cliUpdate.unsupported', { agent: name })
      )
    }
  }

  private async latest(
    agent: UpdatableAgent,
    channel: CliChannel,
    cli: CliCommand,
    env: NodeJS.ProcessEnv
  ): Promise<LatestVersion> {
    const command = latestVersionCommand(agent, channel)
    if (command === null) return { kind: 'unreported' }
    const end = await this.runCommand(command, cli, env)
    if ('reason' in end) throw new Error(end.reason)
    if (end.code !== 0)
      throw new Error(lastLine(end.stderr) ?? t('cliUpdate.lookupExitCode', { code: end.code }))
    const version =
      channel.kind === 'brew'
        ? parseBrewVersion(end.stdout, channel.cask)
        : parseVersion(end.stdout)
    if (version === null) throw new Error(t('cliUpdate.unreadableLatest'))
    return { kind: 'known', version }
  }

  private async update(agent: UpdatableAgent, found: Found, asked: boolean): Promise<void> {
    const command = updateCommand(agent, found.channel)
    if (command === null) return
    const release = await takeUpdateLock(this.deps.lockFolder, found.real, LOCK_STALE_MS)
    if (release === null) {
      if (asked) throw new Error(t('cliUpdate.lockedOut'))
      // Another Moly run is updating this CLI; the next tick sees what it left.
      this.lockedOut.add(agent)
      return
    }
    const install = (): Promise<string> => this.install(agent, found, command)
    try {
      await (asked ? this.installNow(agent, install) : this.installWhileIdle(agent, install))
    } finally {
      await release()
    }
    if (this.disposed || this.saved(agent).installed === found.installed) return
    await this.followUp(agent, !asked)
  }

  private async installNow(agent: UpdatableAgent, install: () => Promise<string>): Promise<void> {
    // Waited for before the sessions stop, so they are not down meanwhile, and again once they have
    // stopped, as a self-check or an installer may have started by then.
    await this.deps.whenCliFree(agent)
    if (this.disposed) return
    await this.deps.restartSessions(
      agent,
      async () => {
        await this.deps.whenCliFree(agent)
        return install()
      },
      LOCK_STALE_MS
    )
  }

  private async installWhileIdle(
    agent: UpdatableAgent,
    install: () => Promise<string>
  ): Promise<void> {
    // A session may have started while the lock was taken. Starts are held in the same tick this check
    // passes, so none lands on the CLI being replaced.
    if (this.deps.busy(agent)) return
    this.updating.add(agent)
    this.publish()
    const installing = install()
    this.deps.holdStarts(agent, installing, LOCK_STALE_MS)
    await installing
  }

  /** Runs the channel's update and saves what it left; returns the version now installed. */
  private async install(
    agent: UpdatableAgent,
    { cli, channel, installed, latest, env }: Found,
    command: ChannelCommand
  ): Promise<string> {
    const end = await this.runCommand(command, cli, env)
    // An install cut short by quitting stays untried, so the next launch runs it.
    if (!this.disposed) this.save(agent, { untried: false })
    if ('reason' in end) throw new Error(end.reason)
    if (end.code !== 0) throw new Error(updateFailureReason(channel, end.code, end.stderr))
    const version = await this.deps.readVersion(agent, cli, env)
    if (this.disposed) return version
    this.save(agent, {
      installed: version,
      latest: latest.kind === 'known' ? latest.version : version
    })
    const minimum = this.deps.minimumVersion(agent)
    if (compareVersions(version, minimum) < 0)
      throw new Error(t('cliUpdate.belowMinimum', { version, minimum }))
    if (version !== installed) this.save(agent, { updatedAt: new Date().toISOString() })
    else if (latest.kind === 'known') throw new Error(t('cliUpdate.unchanged', { version }))
    return version
  }

  private async runCommand(
    { tool, args }: ChannelCommand,
    cli: CliCommand,
    env: NodeJS.ProcessEnv
  ): ReturnType<ChannelRunner['run']> {
    const program = tool === 'cli' ? cli : await this.deps.findCli(tool, env['PATH'] ?? '')
    if (program === null) throw new Error(t('cliUpdate.toolMissing', { tool }))
    return this.deps.runner.run(program, args, env)
  }

  private publish(): void {
    if (!this.disposed) this.deps.publish(this.status())
  }

  private auto(): boolean {
    return this.deps.store.read((state) => state.settings.keepAgentsUpdated)
  }

  private saved(agent: UpdatableAgent): CliUpdate {
    return this.deps.store.read((state) => state.cliUpdates[agent])
  }

  private save(agent: UpdatableAgent, change: Partial<CliUpdate>): void {
    this.deps.store.update((draft) => {
      draft.cliUpdates[agent] = { ...draft.cliUpdates[agent], ...change }
    })
  }
}

// Agents run with the CLIs' own updater off; the update command is the one place it must run.
function updateEnv(shellEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...shellEnv }
  delete env['DISABLE_AUTOUPDATER']
  return env
}
