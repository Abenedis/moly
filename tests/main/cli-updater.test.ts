import { mkdir, mkdtemp, readdir, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ChannelRun, ChannelRunner } from '../../src/main/agents/channel-runner'
import type { CliCommand } from '../../src/main/agents/cli-command'
import { CliUpdater, pausedAgent, type CliUpdaterDeps } from '../../src/main/agents/cli-updater'
import { takeUpdateLock } from '../../src/main/agents/cli-update-lock'
import { StateStore } from '../../src/main/store'
import type { MolyEvent } from '../../src/shared/types'
import { t } from '../../src/renderer/src/strings/t'

const DAY_MS = 24 * 60 * 60_000
const STALE_MS = 60_000
const LATEST = '2.1.352'

let root: string
let store: StateStore
let installed: string
let claude: CliCommand
const updaters: CliUpdater[] = []

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'moly-cli-updater-'))
  const cliFile = join(root, 'lib/node_modules/@anthropic-ai/claude-code/cli.js')
  await mkdir(join(cliFile, '..'), { recursive: true })
  await mkdir(join(root, 'bin'))
  await mkdir(join(root, 'locks'))
  await writeFile(cliFile, '')
  await symlink(cliFile, join(root, 'bin/claude'))
  claude = { command: join(root, 'bin/claude'), args: [] }
  store = new StateStore(join(root, 'state.json'))
  installed = '2.1.321'
})

afterEach(async () => {
  vi.useRealTimers()
  await Promise.all(updaters.splice(0).map((updater) => updater.dispose()))
  await store.flush()
  await rm(root, { recursive: true, force: true })
})

function setAuto(on: boolean): void {
  store.update((draft) => {
    draft.settings.keepAgentsUpdated = on
  })
}

async function nativeClaude(): Promise<CliCommand> {
  const binary = join(root, 'claude/versions/2.1.321')
  await mkdir(join(binary, '..'), { recursive: true })
  await writeFile(binary, '')
  return { command: binary, args: [] }
}

/** Plays npm: `view` answers LATEST; `install` moves the installed version there unless told to fail. */
type RunCall = Parameters<ChannelRunner['run']>

function fakeNpm(install: () => ChannelRun = () => ({ code: 0, stdout: '', stderr: '' })): {
  run: ReturnType<typeof vi.fn<ChannelRunner['run']>>
  runner: ChannelRunner
  installs: () => RunCall[]
} {
  const run = vi.fn<ChannelRunner['run']>(async (_cli, args) => {
    if (args[0] === 'view') return { code: 0, stdout: `${LATEST}\n`, stderr: '' }
    const end = install()
    if ('code' in end && end.code === 0) installed = LATEST
    return end
  })
  const runner: ChannelRunner = { run, dispose: vi.fn(async () => {}) }
  return { run, runner, installs: () => run.mock.calls.filter(([, args]) => args[0] === 'install') }
}

function updaterWith(
  runner: ChannelRunner,
  overrides: Partial<CliUpdaterDeps> = {}
): { updater: CliUpdater; deps: CliUpdaterDeps } {
  const deps: CliUpdaterDeps = {
    platform: 'mac',
    store,
    runner,
    shellEnv: async () => ({ PATH: '/bin', DISABLE_AUTOUPDATER: '1' }),
    findCli: async (bin) =>
      bin === 'claude' ? claude : bin === 'npm' ? { command: 'npm', args: [] } : null,
    readVersion: async () => installed,
    installedVersion: async (agent) => (agent === 'claude' ? installed : null),
    minimumVersion: () => '2.1.319',
    busy: () => false,
    whenCliFree: async () => {},
    restartSessions: vi.fn(async (_agent, install) => void (await install())),
    holdStarts: vi.fn(),
    refresh: vi.fn(async () => {}),
    releaseAtIdle: vi.fn(),
    resumeOutdated: vi.fn(),
    lockFolder: join(root, 'locks'),
    publish: vi.fn(),
    ...overrides
  }
  const updater = new CliUpdater(deps)
  updaters.push(updater)
  return { updater, deps }
}

it('updates an npm-installed CLI through npm while idle and moves its sessions at their next idle', async () => {
  const npm = fakeNpm()
  const { updater, deps } = updaterWith(npm.runner)

  await updater.start()

  expect(npm.installs()).toEqual([
    [
      { command: 'npm', args: [] },
      [
        'install',
        '-g',
        '--prefix',
        expect.stringMatching(/moly-cli-updater-/),
        '@anthropic-ai/claude-code@latest'
      ],
      { PATH: '/bin' }
    ]
  ])
  expect(store.get().cliUpdates.claude).toEqual({
    checkedAt: expect.any(String),
    installed: LATEST,
    latest: LATEST,
    later: null,
    untried: false,
    updatedAt: expect.any(String),
    failure: null
  })
  expect(deps.holdStarts).toHaveBeenCalledWith('claude', expect.any(Promise), expect.any(Number))
  expect(deps.releaseAtIdle).toHaveBeenCalledWith('claude')
  expect(deps.resumeOutdated).toHaveBeenCalledWith('claude')
  expect(deps.refresh).toHaveBeenCalledWith('claude')
})

it('waits while a Claude session is mid-turn and updates once none is', async () => {
  const npm = fakeNpm()
  let busy = true
  const { updater } = updaterWith(npm.runner, { busy: () => busy })

  await updater.start()
  expect(npm.installs()).toEqual([])
  expect(store.get().cliUpdates.claude).toMatchObject({ latest: LATEST, updatedAt: null })

  updater.sessionsChanged()
  expect(npm.installs()).toEqual([])
  busy = false
  updater.sessionsChanged()
  await vi.waitFor(() => expect(store.get().cliUpdates.claude.updatedAt).not.toBeNull())
  expect(npm.installs()).toHaveLength(1)
  expect(installed).toBe(LATEST)
})

it('keeps the old version, records the reason and tries again the next day', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
  let fail = true
  const stderr =
    'npm error code EACCES\nnpm error syscall mkdir\nnpm error path /opt/homebrew/lib/node_modules\n'
  const npm = fakeNpm(() =>
    fail ? { code: 243, stdout: '', stderr } : { code: 0, stdout: '', stderr: '' }
  )
  const { updater, deps } = updaterWith(npm.runner)

  await updater.start()
  expect(store.get().cliUpdates.claude.failure?.reason).toBe(
    t('cliUpdate.npmPermission', { folder: '/opt/homebrew/lib/node_modules' })
  )
  expect(installed).toBe('2.1.321')
  expect(deps.releaseAtIdle).not.toHaveBeenCalled()

  fail = false
  await vi.advanceTimersByTimeAsync(DAY_MS - 60 * 60_000)
  expect(npm.installs()).toHaveLength(1)
  // The tick at the full day can land a moment early; the hour after it is due.
  await vi.advanceTimersByTimeAsync(2 * 60 * 60_000)
  await vi.waitFor(() => expect(store.get().cliUpdates.claude.updatedAt).not.toBeNull())
  expect(store.get().cliUpdates.claude.failure).toBeNull()
  expect(npm.installs()).toHaveLength(2)
  expect(installed).toBe(LATEST)
})

it('records a failure when the updated CLI is still below the minimum version', async () => {
  const npm = fakeNpm()
  const { updater, deps } = updaterWith(npm.runner, { minimumVersion: () => '9.0.0' })

  await updater.start()

  expect(store.get().cliUpdates.claude.failure?.reason).toBe(
    t('cliUpdate.belowMinimum', { version: LATEST, minimum: '9.0.0' })
  )
  expect(deps.releaseAtIdle).not.toHaveBeenCalled()
  expect(deps.resumeOutdated).not.toHaveBeenCalled()
})

it('with auto-update off still checks and saves what it found, installing nothing', async () => {
  setAuto(false)
  const npm = fakeNpm()
  const { updater } = updaterWith(npm.runner)

  await updater.start()
  updater.sessionsChanged()
  const status = await updater.checkNow()

  expect(npm.installs()).toEqual([])
  expect(status.updates.claude).toMatchObject({
    checkedAt: expect.any(String),
    installed: '2.1.321',
    latest: LATEST
  })
})

it('takes up an update found before a restart at once, though the day has not passed', async () => {
  const npm = fakeNpm()
  const before = updaterWith(npm.runner, { busy: () => true }).updater
  await before.start()
  await before.dispose()
  await store.flush()
  store = new StateStore(join(root, 'state.json'))

  await updaterWith(npm.runner).updater.start()

  expect(npm.installs()).toHaveLength(1)
  expect(store.get().cliUpdates.claude.installed).toBe(LATEST)
})

it('re-checks an offered update at launch with auto-update off, then installs once it is on', async () => {
  setAuto(false)
  const npm = fakeNpm()
  const before = updaterWith(npm.runner).updater
  await before.start()
  await before.dispose()
  npm.run.mockClear()

  const { updater } = updaterWith(npm.runner)
  await updater.start()
  expect(npm.run).toHaveBeenCalledTimes(1)
  expect(npm.installs()).toEqual([])

  setAuto(true)
  updater.sessionsChanged()
  await vi.waitFor(() => expect(installed).toBe(LATEST))
})

it('keeps Later for the version it was given for until Moly starts again', async () => {
  setAuto(false)
  const npm = fakeNpm()
  const { updater } = updaterWith(npm.runner)
  await updater.start()

  updater.postpone('claude')
  await updater.checkNow()
  expect(store.get().cliUpdates.claude.later).toBe(LATEST)
  await updater.dispose()

  await updaterWith(npm.runner).updater.start()
  expect(store.get().cliUpdates.claude).toMatchObject({ later: null, latest: LATEST })
})

it('does not repeat an install that failed or changed nothing when sessions change', async () => {
  const npm = fakeNpm()
  const { updater } = updaterWith(npm.runner, { readVersion: async () => '2.1.321' })

  await updater.start()
  expect(store.get().cliUpdates.claude.failure?.reason).toBe(
    t('cliUpdate.unchanged', { version: '2.1.321' })
  )
  updater.sessionsChanged()

  expect(updater.status().running).toEqual([])
  expect(npm.installs()).toHaveLength(1)
})

it.each([
  ['its sessions go idle', { auto: true, busy: true }],
  ['auto-update is switched on', { auto: false, busy: false }]
])(
  'runs the update of a native install, which names no latest version, once %s',
  async (_when, { auto, busy }) => {
    setAuto(auto)
    const native = await nativeClaude()
    const run = vi.fn<ChannelRunner['run']>(async () => ({ code: 0, stdout: '', stderr: '' }))
    const { updater } = updaterWith(
      { run, dispose: async () => {} },
      { busy: () => busy, findCli: async (bin) => (bin === 'claude' ? native : null) }
    )

    await updater.start()
    updater.sessionsChanged()
    expect(run).not.toHaveBeenCalled()
    expect(store.get().cliUpdates.claude).toMatchObject({ installed: '2.1.321', latest: null })

    setAuto(true)
    busy = false
    updater.sessionsChanged()
    await vi.waitFor(() => expect(store.get().cliUpdates.claude.latest).toBe('2.1.321'))
    await vi.waitFor(() => expect(updater.status().running).toEqual([]))
    updater.sessionsChanged()
    expect(updater.status().running).toEqual([])
    expect(run.mock.calls.map(([, args]) => args)).toEqual([['update']])
  }
)

it('runs a native install cut short by quitting at the next launch', async () => {
  const native = await nativeClaude()
  const findCli: CliUpdaterDeps['findCli'] = async (bin) => (bin === 'claude' ? native : null)
  const stopped = Promise.withResolvers<ChannelRun>()
  const run = vi.fn<ChannelRunner['run']>(() => stopped.promise)
  const dispose = async (): Promise<void> => stopped.resolve({ reason: t('cliUpdate.stopped') })
  const { updater } = updaterWith({ run, dispose }, { findCli })
  const started = updater.start()
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))
  await updater.dispose()
  await started

  run.mockResolvedValue({ code: 0, stdout: '', stderr: '' })
  await updaterWith({ run, dispose }, { findCli }).updater.start()

  expect(run).toHaveBeenCalledTimes(2)
})

it('keeps a found update due at the next tick when a later lookup fails', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
  const npm = fakeNpm()
  let busy = true
  const { updater } = updaterWith(npm.runner, { busy: () => busy })
  await updater.start()

  busy = false
  npm.run.mockResolvedValueOnce({ code: 1, stdout: '', stderr: 'offline' })
  updater.sessionsChanged()
  await vi.waitFor(() => expect(updater.status().running).toEqual([]))
  expect(store.get().cliUpdates.claude.failure).toMatchObject({
    reason: 'offline',
    duringUpdate: false
  })
  updater.sessionsChanged()
  expect(updater.status().running).toEqual([])

  await vi.advanceTimersByTimeAsync(60 * 60_000)
  await vi.waitFor(() => expect(installed).toBe(LATEST))
})

it('leaves the update to another Moly run that holds the lock and looks again at the next tick', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
  const real = await realpath(claude.command)
  const held = await takeUpdateLock(join(root, 'locks'), real, STALE_MS)
  const npm = fakeNpm()
  const { updater } = updaterWith(npm.runner)

  await updater.start()
  updater.sessionsChanged()

  expect(held).not.toBeNull()
  expect(updater.status().running).toEqual([])
  expect(npm.installs()).toEqual([])
  await held?.()

  await vi.advanceTimersByTimeAsync(60 * 60_000)
  await vi.waitFor(() => expect(installed).toBe(LATEST))
})

it('saves a done update as done when moving the sessions to it fails', async () => {
  const npm = fakeNpm()
  const { updater } = updaterWith(npm.runner, {
    refresh: vi.fn(async () => Promise.reject(new Error('read failed')))
  })
  vi.spyOn(console, 'error').mockImplementation(() => {})

  await updater.start()

  expect(store.get().cliUpdates.claude).toMatchObject({
    updatedAt: expect.any(String),
    failure: null
  })
})

it('releases only its own lock', async () => {
  const folder = join(root, 'locks')
  const release = await takeUpdateLock(folder, '/cli', STALE_MS)
  const [lock = ''] = await readdir(folder)
  await writeFile(join(folder, lock), 'another run')
  await release?.()
  expect(await readdir(folder)).toEqual([lock])
})

it('takes over a lock left by a crash once it is older than the update deadline', async () => {
  const folder = join(root, 'locks')
  expect(await takeUpdateLock(folder, '/cli', STALE_MS)).not.toBeNull()
  expect(await takeUpdateLock(folder, '/cli', STALE_MS)).toBeNull()

  const old = (Date.now() - STALE_MS - 1000) / 1000
  const [lock = ''] = await readdir(folder)
  await utimes(join(folder, lock), old, old)

  expect(await takeUpdateLock(folder, '/cli', STALE_MS)).not.toBeNull()
})

it('checks now even when today was already checked, and reports the status', async () => {
  const npm = fakeNpm()
  installed = LATEST
  const { updater } = updaterWith(npm.runner)
  await updater.start()
  installed = '2.1.330'

  const status = await updater.checkNow()

  expect(npm.installs()).toHaveLength(1)
  expect(status.running).toEqual([])
  expect(status.updates.claude.updatedAt).not.toBeNull()
})

it('publishes the agents it is working on, then none', async () => {
  const npm = fakeNpm()
  const { updater, deps } = updaterWith(npm.runner)

  await updater.start()

  const published = vi.mocked(deps.publish).mock.calls.map(([status]) => status.running)
  expect(published[0]).toEqual(['claude'])
  expect(published.at(-1)).toEqual([])
  const updating = vi.mocked(deps.publish).mock.calls.map(([status]) => status.updating)
  expect(updating[0]).toEqual([])
  expect(updating).toContainEqual(['claude'])
  expect(updating.at(-1)).toEqual([])
})

it('puts off a failed update of a native install, whose channel names no version', async () => {
  const native = await nativeClaude()
  const run = vi.fn<ChannelRunner['run']>(async () => ({ code: 1, stdout: '', stderr: 'no disk' }))
  const { updater } = updaterWith(
    { run, dispose: async () => {} },
    { findCli: async (bin) => (bin === 'claude' ? native : null) }
  )
  await updater.start()
  updater.postpone('claude')
  expect(updater.status().updates.claude).toMatchObject({ latest: null, later: '2.1.321' })
})

it('does not update while its CLI is held, then updates at the next tick', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
  const npm = fakeNpm()
  let held = true
  const { updater } = updaterWith(npm.runner, { busy: () => held })

  await updater.start()
  expect(npm.installs()).toEqual([])

  held = false
  await vi.advanceTimersByTimeAsync(60 * 60_000)
  await vi.waitFor(() => expect(store.get().cliUpdates.claude.updatedAt).not.toBeNull())
  expect(npm.installs()).toHaveLength(1)
})

it('runs a forced check after one already running, never joining it', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
  const npm = fakeNpm()
  installed = LATEST
  const { updater } = updaterWith(npm.runner)
  await updater.start()
  installed = '2.1.330'
  await vi.advanceTimersByTimeAsync(24 * 60 * 60_000)

  await updater.checkNow()

  expect(npm.installs()).toHaveLength(1)
})

it('publishes nothing on a tick with no check due', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
  const npm = fakeNpm()
  installed = LATEST
  const { updater, deps } = updaterWith(npm.runner)
  await updater.start()
  vi.mocked(deps.publish).mockClear()

  await vi.advanceTimersByTimeAsync(60 * 60_000)

  expect(deps.publish).not.toHaveBeenCalled()
})

it('updates on a click though sessions work and auto-update is off, restarting them around the install', async () => {
  setAuto(false)
  const npm = fakeNpm()
  const { updater, deps } = updaterWith(npm.runner, { busy: () => true })
  await updater.start()

  const status = await updater.updateNow('claude')

  expect(deps.restartSessions).toHaveBeenCalledTimes(1)
  expect(npm.installs()).toHaveLength(1)
  expect(status.updates.claude).toMatchObject({
    installed: LATEST,
    updatedAt: expect.any(String),
    failure: null
  })
  expect(deps.holdStarts).not.toHaveBeenCalled()
  expect(deps.releaseAtIdle).not.toHaveBeenCalled()
  expect(deps.resumeOutdated).toHaveBeenCalledWith('claude')
  expect(deps.refresh).toHaveBeenCalledWith('claude')
})

it.each([
  ['a click', true],
  ['an automatic update', false]
])('joins a click to %s whose install runs, even when that install fails', async (_by, busy) => {
  const installing = Promise.withResolvers<void>()
  const proceed = Promise.withResolvers<ChannelRun>()
  const npm = fakeNpm()
  npm.run.mockImplementation(async (_cli, args) => {
    if (args[0] === 'view') return { code: 0, stdout: `${LATEST}\n`, stderr: '' }
    installing.resolve()
    return proceed.promise
  })
  const { updater } = updaterWith(npm.runner, { busy: () => busy })
  const first = busy ? updater.updateNow('claude') : updater.start()
  await installing.promise

  const second = updater.updateNow('claude')
  proceed.resolve({ code: 1, stdout: '', stderr: 'npm failed' })
  await first

  expect((await second).updates.claude.failure).toMatchObject({
    reason: expect.stringContaining('npm failed'),
    duringUpdate: true
  })
  expect(npm.installs()).toHaveLength(1)
})

it('installs once for two clicks made during a check that installs nothing', async () => {
  const npm = fakeNpm()
  const { updater, deps } = updaterWith(npm.runner, { busy: () => true })
  const checking = updater.start()

  await Promise.all([updater.updateNow('claude'), updater.updateNow('claude'), checking])

  expect(deps.restartSessions).toHaveBeenCalledTimes(1)
  expect(npm.installs()).toHaveLength(1)
})

it('waits for a self-check or installer before the lookup, the session stops and the install', async () => {
  const steps: string[] = []
  const npm = fakeNpm(() => {
    steps.push('install')
    return { code: 0, stdout: '', stderr: '' }
  })
  const { updater } = updaterWith(npm.runner, {
    whenCliFree: async () => {
      await Promise.resolve()
      steps.push('free')
    },
    readVersion: async () => {
      steps.push('read')
      return installed
    },
    restartSessions: async (_agent, install) => {
      steps.push('stop')
      await install()
    }
  })

  await updater.updateNow('claude')

  expect(steps).toEqual(['free', 'read', 'free', 'stop', 'free', 'install', 'read'])
})

it('leaves a version put off alone until the next launch, though auto-update is on', async () => {
  const npm = fakeNpm()
  let busy = true
  const { updater } = updaterWith(npm.runner, { busy: () => busy })
  await updater.start()
  updater.postpone('claude')

  busy = false
  updater.sessionsChanged()
  await updater.checkNow()
  expect(npm.installs()).toEqual([])
  await updater.dispose()

  await updaterWith(npm.runner).updater.start()
  expect(npm.installs()).toHaveLength(1)
})

it('leaves a put-off update of a native install alone until the next launch', async () => {
  const native = await nativeClaude()
  const run = vi.fn<ChannelRunner['run']>(async () => ({ code: 0, stdout: '', stderr: '' }))
  const runner: ChannelRunner = { run, dispose: async () => {} }
  const findCli: CliUpdaterDeps['findCli'] = async (bin) => (bin === 'claude' ? native : null)
  let busy = true
  const { updater } = updaterWith(runner, { busy: () => busy, findCli })
  await updater.start()
  updater.postpone('claude')

  busy = false
  updater.sessionsChanged()
  await updater.checkNow()
  expect(run).not.toHaveBeenCalled()
  await updater.dispose()

  await updaterWith(runner, { findCli }).updater.start()
  expect(run).toHaveBeenCalledOnce()
})

it('says a CLI below the minimum has nothing newer to update to', async () => {
  installed = LATEST
  const { updater } = updaterWith(fakeNpm().runner, { minimumVersion: () => '9.0.0' })

  const status = await updater.updateNow('claude')

  expect(status.updates.claude.failure?.reason).toBe(
    t('cliUpdate.nothingNewer', { agent: 'Claude Code', version: LATEST, minimum: '9.0.0' })
  )
})

it('ends a click with a clear reason while another Moly run holds the update lock', async () => {
  const held = await takeUpdateLock(join(root, 'locks'), await realpath(claude.command), STALE_MS)
  const npm = fakeNpm()
  const { updater, deps } = updaterWith(npm.runner)

  const blocked = await updater.updateNow('claude')
  expect(blocked.updates.claude.failure?.reason).toBe(t('cliUpdate.lockedOut'))
  expect(deps.restartSessions).not.toHaveBeenCalled()

  await held?.()
  const retried = await updater.updateNow('claude')
  expect(retried.updates.claude).toMatchObject({ installed: LATEST, failure: null })
})

it('says why a click cannot update a CLI that is gone or came from an unknown channel', async () => {
  const npm = fakeNpm()
  const other = join(root, 'claude-by-hand')
  await writeFile(other, '')
  let found: CliCommand | null = null
  const { updater, deps } = updaterWith(npm.runner, { findCli: async () => found })

  const gone = await updater.updateNow('claude')
  expect(gone.updates.claude.failure?.reason).toBe(t('cliUpdate.toolMissing', { tool: 'claude' }))

  found = { command: other, args: [] }
  const unknown = await updater.updateNow('claude')
  expect(unknown.updates.claude.failure?.reason).toBe(
    t('cliUpdate.unsupported', { agent: 'Claude Code' })
  )
  expect(deps.restartSessions).not.toHaveBeenCalled()
})

it('moves sessions off a CLI installed outside Moly once, asking no channel', async () => {
  setAuto(false)
  const npm = fakeNpm()
  const { updater, deps } = updaterWith(npm.runner)
  await updater.start()
  npm.run.mockClear()
  vi.mocked(deps.publish).mockClear()

  await updater.lookAtInstalled('claude')
  expect(deps.releaseAtIdle).not.toHaveBeenCalled()
  expect(deps.publish).not.toHaveBeenCalled()

  installed = '2.1.330'
  await updater.lookAtInstalled('claude')
  await updater.lookAtInstalled('claude')

  expect(deps.releaseAtIdle).toHaveBeenCalledExactlyOnceWith('claude')
  expect(deps.resumeOutdated).toHaveBeenCalledExactlyOnceWith('claude')
  expect(deps.refresh).toHaveBeenCalledExactlyOnceWith('claude')
  expect(deps.publish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ running: [] }))
  expect(store.get().cliUpdates.claude.installed).toBe('2.1.330')
  expect(npm.run).not.toHaveBeenCalled()
})

it('lets no stopped session go on with a CLI installed outside Moly that is still too old', async () => {
  setAuto(false)
  const { updater, deps } = updaterWith(fakeNpm().runner, { minimumVersion: () => '2.1.330' })
  await updater.start()
  installed = '2.1.329'
  await updater.lookAtInstalled('claude')
  expect(deps.releaseAtIdle).toHaveBeenCalledExactlyOnceWith('claude')
  expect(deps.resumeOutdated).not.toHaveBeenCalled()
})

it('keeps the saved version and says nothing when the look cannot read one', async () => {
  setAuto(false)
  let version: string | null = null
  const { updater, deps } = updaterWith(fakeNpm().runner, {
    installedVersion: async () => version
  })
  await updater.start()

  await updater.lookAtInstalled('claude')

  expect(store.get().cliUpdates.claude).toMatchObject({ installed: '2.1.321', failure: null })
  expect(deps.releaseAtIdle).not.toHaveBeenCalled()
  version = '2.1.330'
  await updater.lookAtInstalled('claude')
  expect(deps.releaseAtIdle).toHaveBeenCalledWith('claude')
})

it('looks at launch and at each tick, saving a change made while closed before any answer', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
  setAuto(false)
  store.update((draft) => {
    draft.cliUpdates.claude.checkedAt = new Date().toISOString()
    draft.cliUpdates.claude.installed = '2.1.321'
  })
  installed = '2.1.330'
  const { updater, deps } = updaterWith(fakeNpm().runner)

  await updater.start()
  expect(store.get().cliUpdates.claude.installed).toBe('2.1.330')
  vi.mocked(deps.releaseAtIdle).mockClear()
  await updater.lookAtInstalled('claude')
  expect(deps.releaseAtIdle).not.toHaveBeenCalled()

  installed = '2.1.340'
  await vi.advanceTimersByTimeAsync(60 * 60_000)
  await vi.waitFor(() => expect(deps.releaseAtIdle).toHaveBeenCalledExactlyOnceWith('claude'))
})

it('drops the card of a failed update once another version is installed by hand', async () => {
  const npm = fakeNpm(() => ({ code: 1, stdout: '', stderr: 'npm failed' }))
  const { updater } = updaterWith(npm.runner)
  await updater.start()
  expect(store.get().cliUpdates.claude.failure).toMatchObject({ duringUpdate: true })

  installed = LATEST
  await updater.lookAtInstalled('claude')

  expect(store.get().cliUpdates.claude).toMatchObject({ installed: LATEST, failure: null })
})

it('releases sessions when a CLI that a check found missing is installed again', async () => {
  setAuto(false)
  let found: CliCommand | null = claude
  const { updater, deps } = updaterWith(fakeNpm().runner, { findCli: async () => found })
  await updater.start()
  found = null
  await updater.checkNow()

  installed = '2.1.330'
  await updater.lookAtInstalled('claude')

  expect(deps.releaseAtIdle).toHaveBeenCalledExactlyOnceWith('claude')
})

it('waits for a look under way when disposed', async () => {
  const read = Promise.withResolvers<string>()
  const { updater } = updaterWith(fakeNpm().runner, { installedVersion: () => read.promise })
  const looking = updater.lookAtInstalled('claude')
  let disposed = false
  const disposing = updater.dispose().then(() => {
    disposed = true
  })

  await new Promise((resolve) => setImmediate(resolve))
  expect(disposed).toBe(false)
  read.resolve('2.1.330')
  await Promise.all([looking, disposing])
})

it('looks at the agent of a session that left running, and of no other event', () => {
  const sessions = [
    { id: 'a', agent: 'claude' },
    { id: 'b', agent: 'grok' }
  ] as const
  const status = (sessionId: string, status: 'idle' | 'running'): MolyEvent => ({
    type: 'session-status',
    sessionId,
    status
  })

  expect(pausedAgent(status('a', 'idle'), sessions)).toBe('claude')
  expect(pausedAgent(status('a', 'running'), sessions)).toBeNull()
  expect(pausedAgent(status('b', 'idle'), sessions)).toBeNull()
  expect(pausedAgent(status('gone', 'idle'), sessions)).toBeNull()
  expect(pausedAgent({ type: 'background', sessionId: 'a', items: [] }, sessions)).toBeNull()
})

it('releases sessions at a daily check that finds another version, though its lookup fails', async () => {
  setAuto(false)
  const npm = fakeNpm()
  const { updater, deps } = updaterWith(npm.runner)
  await updater.start()
  installed = '2.1.330'
  npm.run.mockResolvedValue({ code: 1, stdout: '', stderr: 'offline' })

  const status = await updater.checkNow()

  expect(deps.releaseAtIdle).toHaveBeenCalledExactlyOnceWith('claude')
  expect(status.updates.claude).toMatchObject({
    installed: '2.1.330',
    failure: { reason: 'offline' }
  })
})

it('drops a look that Moly’s own update overtook', async () => {
  const read = Promise.withResolvers<string>()
  const { updater, deps } = updaterWith(fakeNpm().runner, {
    installedVersion: () => read.promise,
    busy: () => true
  })
  await updater.checkNow()
  const looking = updater.lookAtInstalled('claude')

  await updater.updateNow('claude')
  read.resolve('2.1.321')
  await looking

  expect(store.get().cliUpdates.claude.installed).toBe(LATEST)
  expect(deps.releaseAtIdle).not.toHaveBeenCalled()
})
