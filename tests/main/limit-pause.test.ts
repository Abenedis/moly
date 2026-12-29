import { readFile, writeFile, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { execFile } from 'node:child_process'
import { SessionManager } from '../../src/main/agents/session-manager'
import { PromptImageStash } from '../../src/main/agents/prompt-images'
import {
  exhaustedWindow,
  LimitPause,
  STILL_EXHAUSTED_RETRY_MS
} from '../../src/main/limits/limit-pause'
import { LimitService } from '../../src/main/limits/limit-service'
import { Notifier } from '../../src/main/notifier'
import { StateStore } from '../../src/main/store'
import { ControlledAgent } from '../fixtures/controlled-agent'
import { sessionOf, taskOf } from '../fixtures/session'
import type { ChatItem, LimitSnapshot, MolyEvent, TurnEnd } from '../../src/shared/types'
import type { LiveRateLimit } from '../../src/main/limits/live-event'
vi.mock('electron', () => ({ app: { getPath: () => '/unused' } }))
vi.mock('../../src/main/agents/acp-session', async () => ({
  AcpSession: (await import('../fixtures/controlled-agent')).ControlledAgent
}))
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  execFile: vi.fn(() => {
    throw new Error('Unexpected host command')
  })
}))
let root: string
let store: StateStore
let manager: SessionManager
let events: MolyEvent[]
let pauseService: LimitPause
let limits: LimitService
let now: number
const show = vi.fn()
const read = vi.fn()
const managers: SessionManager[] = []
function makeManager(): SessionManager {
  const notifier = new Notifier({ store, show, setBadge: () => {}, isFocused: () => false })
  const result = new SessionManager({
    nodeRunner: process.execPath,
    agentLogs: { target: async () => null, remove: async () => {} },
    images: new PromptImageStash(join(root, 'prompt-images')),
    isOnline: () => true,
    memoryUsedPct: async () => 0,
    limits,
    store,
    worktreeRoot: root,
    notifier,
    handoffsDir: join(root, 'handoffs'),
    pathValue: async () => '',
    emit: (event) => {
      events.push(event)
      notifier.observe(event)
    },
    gitEnv: async () => ({}),
    launchDeps: {
      baseEnv: {},
      provision: async () => {},
      hasRemote: async () => true,
      worktreeGitDirs: async () => null,
      repoBaseRef: async () => 'refs/heads/main'
    }
  })
  pauseService = new LimitPause({ store, sessions: result, limits, notifier, now: () => now })
  result.onTurnEnd((event) => pauseService.onTurnEnd(event))
  managers.push(result)
  return result
}
function texts(items: ChatItem[]): string[] {
  return items.flatMap((item) =>
    item.kind === 'user' || item.kind === 'agent'
      ? item.content.flatMap((block) => (block.type === 'text' ? [block.text] : []))
      : []
  )
}
function ended(id = 's'): Promise<void> {
  return new Promise((resolve) => {
    const off = manager.onTurnEnd((e) => {
      if (e.sessionId === id) {
        off()
        resolve()
      }
    })
  })
}
async function reply(text: string, id = 's'): Promise<void> {
  const done = ended(id)
  await manager.sendPrompt(id, text)
  await done
  await manager.transition(id, async () => {})
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'limit-pause-'))
  vi.stubEnv('MOLY_CLAUDE_BASE', join(root, 'base'))
  events = []
  ControlledAgent.reset()
  store = new StateStore(join(root, 'state.json'))
  for (const id of ['A', 'B', 'X']) await mkdir(join(root, id))
  store.update((d) => {
    d.projects.push({
      id: 'project',
      spaceId: d.spaces[0].id,
      name: 'Repo',
      slug: 'repo',
      repoPath: root,
      secrets: [],
      overrides: {}
    })
    d.tasks.push(taskOf('task', { title: 'Fix bug', worktreePath: root }))
    d.sessions.push(sessionOf('s', { taskId: 'task', accountId: 'A' }))
    d.spaces[0].identity.claudeAccountIds = ['A', 'B']
    d.spaces[0].identity.codexAccountIds = ['X']
    for (const id of ['A', 'B', 'X'])
      d.aiAccounts.push({
        id,
        label: id,
        vendor: id === 'X' ? 'codex' : 'claude',
        configDir: join(root, id),
        email: null,
        createdAt: ''
      })
  })
  now = Date.parse('2030-01-01T00:00:00Z')
  show.mockClear()
  read
    .mockReset()
    .mockResolvedValue({ ok: true, fiveHour: { usedPct: 0, resetsAt: null }, weekly: null })
  limits = new LimitService({
    store,
    emit: () => {},
    readClaude: read,
    readCodex: read,
    now: () => now
  })
  manager = makeManager()
})
afterEach(async () => {
  for (const item of managers.splice(0)) await item.shutdown()
  limits.stop()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  await rm(root, { recursive: true, force: true })
})

async function hit(): Promise<string> {
  const reset = now + 3_600_000
  await writeFile(join(root, 'A', 'fake-limit'), String(reset / 1000))
  await reply('earlier work')
  return new Date(reset).toISOString()
}
async function grokSession(): Promise<void> {
  await mkdir(join(root, 'G'))
  store.update((d) => {
    d.aiAccounts.push({
      id: 'G',
      label: 'Grok G',
      vendor: 'grok',
      configDir: join(root, 'G'),
      email: null,
      createdAt: ''
    })
    d.spaces[0].identity.grokAccountId = 'G'
    Object.assign(d.sessions[0], { agent: 'grok', accountId: 'G' })
  })
}
it('fake-limit on a Grok session: the session pauses with limitHit.window null, estimated true, resetsAt one hour on; the account shows as reached until the reset', async () => {
  await grokSession()
  await writeFile(join(root, 'G', 'fake-limit'), '')
  await reply('earlier work')
  expect(store.get().sessions[0]).toMatchObject({
    pausedUntil: new Date(now + 3_600_000).toISOString(),
    limitHit: {
      limitId: 'G',
      window: null,
      estimated: true,
      resetsAt: new Date(now + 3_600_000).toISOString()
    }
  })
  expect(limits.snapshot('G')).toMatchObject({
    fiveHour: { usedPct: 100, resetsAt: new Date(now + 3_600_000).toISOString() }
  })
  expect(show.mock.calls.map(([n]) => n.title)).toEqual([expect.stringContaining('usage limit')])
})
it.each([true, false])(
  "fake-signed-out on a Grok session's start shows the sign-in text (queued prompt: %s)",
  async (queued) => {
    await grokSession()
    await writeFile(join(root, 'G', 'fake-signed-out'), '')
    if (queued) await manager.sendPrompt('s', 'hello').catch(() => undefined)
    else await manager.openSession('s').catch(() => undefined)
    const error = events.findLast((e) => e.type === 'session-status' && e.status === 'error')
    expect(error).toMatchObject({ error: 'Grok G needs to sign in again (Accounts).' })
    expect(store.get().pendingPrompts.map((p) => p.text)).toEqual(queued ? ['hello'] : [])
  }
)
it("fake-signed-out on a Grok session's resume shows the sign-in text and does not recover the session", async () => {
  await grokSession()
  store.update((d) => {
    d.sessions[0].acpSessionId = 'earlier'
  })
  await writeFile(join(root, 'G', 'fake-signed-out'), '')
  await manager.openSession('s').catch(() => undefined)
  const error = events.findLast((e) => e.type === 'session-status' && e.status === 'error')
  expect(error).toMatchObject({ error: 'Grok G needs to sign in again (Accounts).' })
  expect(store.get().sessions[0].acpSessionId).toBe('earlier')
})
it('stores a limit hit, sends only one limits notification and holds a queued wake', async () => {
  const reset = await hit()
  expect(limits.snapshot('A')?.weekly?.usedPct).toBe(63)
  expect(store.get().sessions[0]).toMatchObject({
    pausedUntil: reset,
    limitHit: {
      window: 'fiveHour',
      resetsAt: reset,
      estimated: false,
      error: 'Usage limit reached.',
      kind: 'exhausted'
    }
  })
  expect(show.mock.calls.map(([n]) => n.type)).toEqual(['limits'])
  await manager.enqueue('s', { origin: 'message', text: 'wake', startsTurn: true })
  expect(store.get().pendingPrompts.map((p) => p.text)).toEqual(['wake'])
})
it('honours the limits notification toggle', async () => {
  store.update((d) => {
    d.settings.notifications.limits = false
  })
  await hit()
  expect(store.get().sessions[0].limitHit).not.toBeNull()
  expect(show).not.toHaveBeenCalled()
})
it.each(['resume', 'switch', 'transfer'] as const)(
  '%s clears the pause and continues',
  async (action) => {
    await hit()
    await rm(join(root, 'A', 'fake-limit'))
    show.mockClear()
    let id = 's'
    if (action === 'resume') await pauseService.resumeNow(id)
    if (action === 'switch') await manager.switchAccount(id, 'B')
    if (action === 'transfer') id = (await manager.transferToVendor(id, 'codex')).id
    await manager.transition(id, async () => {})
    expect(store.get().sessions[0]).toMatchObject({ pausedUntil: null, limitHit: null })
    const items = await manager.openSession(id)
    const chat = texts(items).join('\n')
    const continued = items.find((item) => item.kind === 'user' && item.origin === 'continue')
    if (action === 'resume') expect(continued).not.toHaveProperty('reason')
    if (action === 'switch') expect(continued).toMatchObject({ reason: 'switch' })
    if (action === 'transfer') {
      expect(store.get().sessions.find((s) => s.id === id)?.agent).toBe('codex')
      expect(chat).toContain('earlier work')
    } else expect(chat).toContain('echo: Continue where you left off.')
    if (action === 'resume') expect(store.get().sessions[0].accountId).toBe('A')
    if (action === 'switch') {
      expect(store.get().sessions[0].accountId).toBe('B')
      expect(show.mock.calls.filter(([n]) => n.type === 'limits')).toHaveLength(1)
    }
  }
)
it('coalesces reset ticks and continues once', async () => {
  await hit()
  await rm(join(root, 'A', 'fake-limit'))
  now += 3_600_000
  show.mockClear()
  await Promise.all([pauseService.tick(), pauseService.tick()])
  await pauseService.tick()
  await manager.transition('s', async () => {})
  expect(store.get().sessions[0].pausedUntil).toBeNull()
  const items = await manager.openSession('s')
  expect(texts(items).filter((t) => t === 'echo: Continue where you left off.')).toHaveLength(1)
  expect(items.find((item) => item.kind === 'user' && item.origin === 'continue')).toMatchObject({
    reason: 'limit'
  })
  expect(show.mock.calls.filter(([n]) => n.type === 'limits')).toHaveLength(1)
})
it('sends a limit-reset continuation queued offline once the network returns', async () => {
  await hit()
  await rm(join(root, 'A', 'fake-limit'))
  now += 3_600_000
  manager.setRecoveryAvailability(false, true)
  await pauseService.tick()
  expect(store.get().sessions[0].pausedUntil).toBeNull()
  expect(store.get().pendingPrompts).toMatchObject([{ origin: 'continue', status: 'queued' }])
  expect(ControlledAgent.sent).toHaveLength(1)
  const done = ended()
  manager.setRecoveryAvailability(true, true)
  await done
  await manager.transition('s', async () => {})
  expect(ControlledAgent.sent).toHaveLength(2)
  expect(ControlledAgent.sent.at(-1)?.text).toContain('Continue where you left off.')
  expect(store.get().pendingPrompts).toEqual([])
  expect(events.filter((event) => event.type === 'sessions-continued')).toEqual([])
})
it('re-pauses for fifteen minutes while still exhausted', async () => {
  await hit()
  now += 3_600_000
  read.mockResolvedValue({ ok: true, fiveHour: { usedPct: 100, resetsAt: null }, weekly: null })
  await pauseService.tick()
  expect(store.get().sessions[0]).toMatchObject({
    pausedUntil: new Date(now + STILL_EXHAUSTED_RETRY_MS).toISOString(),
    limitHit: { estimated: true }
  })
  expect(store.get().pendingPrompts).toEqual([])
})
it('auto-continue off leaves the pause unchanged after repeated ticks', async () => {
  const reset = await hit()
  store.update((d) => {
    d.settings.switching.autoContinueAtReset = false
  })
  now += 7_200_000
  await pauseService.tick()
  await pauseService.tick()
  expect(store.get().sessions[0]).toMatchObject({
    pausedUntil: reset,
    limitHit: { resetsAt: reset }
  })
  expect(store.get().pendingPrompts).toEqual([])
  expect(texts(await manager.openSession('s')).filter((t) => t === 'working…')).toHaveLength(1)
  expect(read).not.toHaveBeenCalled()
})
it('persists the pause through relaunch and continues once after reset', async () => {
  const reset = await hit()
  const limitHit = store.get().sessions[0].limitHit
  await manager.shutdown()
  store = new StateStore(join(root, 'state.json'))
  expect(store.get().sessions[0]).toMatchObject({ pausedUntil: reset, limitHit })
  limits = new LimitService({
    store,
    emit: () => {},
    readClaude: read,
    readCodex: read,
    now: () => now
  })
  manager = makeManager()
  await manager.resumeAfterLaunch()
  await pauseService.tick()
  expect(store.get().sessions[0].pausedUntil).toBe(reset)
  await rm(join(root, 'A', 'fake-limit'))
  now += 3_600_000
  await Promise.all([pauseService.tick(), pauseService.tick()])
  await manager.transition('s', async () => {})
  expect(store.get().sessions[0].limitHit).toBeNull()
  expect(
    texts(await manager.openSession('s')).filter((t) => t === 'echo: Continue where you left off.')
  ).toHaveLength(1)
})

it('a user prompt during refresh wins over automatic continuation', async () => {
  await hit()
  await rm(join(root, 'A', 'fake-limit'))
  now += 3_600_000
  const reached = Promise.withResolvers<void>()
  const release = Promise.withResolvers<{ ok: true; fiveHour: null; weekly: null }>()
  read.mockImplementation(() => {
    reached.resolve()
    return release.promise
  })
  const tick = pauseService.tick()
  await reached.promise
  const sent = manager.sendPrompt('s', 'user wins')
  release.resolve({ ok: true, fiveHour: null, weekly: null })
  await Promise.all([tick, sent])
  await manager.transition('s', async () => {})
  const chat = texts(await manager.openSession('s'))
  expect(chat).toContain('echo: user wins')
  expect(chat).not.toContain('echo: Continue where you left off.')
})
it('an auth error posts an account notice without pausing', async () => {
  await pauseService.onTurnEnd({
    sessionId: 's',
    origins: ['user'],
    stopReason: null,
    started: true,
    finalMessage: '',
    error: { data: { errorKind: 'authentication_failed' } }
  })
  expect(store.get().sessions[0].pausedUntil).toBeNull()
  expect(events).toContainEqual(
    expect.objectContaining({
      type: 'chat',
      item: expect.objectContaining({
        kind: 'notice',
        text: 'A needs to sign in again (Accounts).'
      })
    })
  )
})

it('a held sign-in failure leaves its notice to sign-in recovery', async () => {
  store.update((d) => {
    d.sessions[0].signInWait = { accountId: d.sessions[0].accountId }
  })
  await pauseService.onTurnEnd({
    sessionId: 's',
    origins: ['user'],
    stopReason: null,
    started: true,
    finalMessage: '',
    error: { data: { errorKind: 'authentication_failed' } }
  })
  expect(events).not.toContainEqual(
    expect.objectContaining({ type: 'chat', item: expect.objectContaining({ kind: 'notice' }) })
  )
})

it('unknown reset uses an hour estimate, sanitizes the error and deduplicates the notification', async () => {
  const event: TurnEnd = {
    sessionId: 's',
    origins: ['user'],
    stopReason: null,
    started: true,
    finalMessage: '',
    error: {
      message: 'rate limited',
      data: { errorKind: 'rate_limit', detail: { token: 'secret-like-adapter-marker' } }
    }
  }
  await pauseService.onTurnEnd(event)
  await pauseService.onTurnEnd(event)
  expect(store.get().sessions[0].limitHit).toMatchObject({
    window: null,
    estimated: true,
    resetsAt: new Date(now + 3_600_000).toISOString()
  })
  expect(store.get().sessions[0].limitHit).toMatchObject({
    kind: 'exhausted',
    error: 'Usage limit reached.'
  })
  expect(JSON.stringify(store.get())).not.toContain('secret-like-adapter-marker')
  expect(await readFile(join(root, 'state.json'), 'utf8')).not.toContain(
    'secret-like-adapter-marker'
  )
  expect(show).toHaveBeenCalledOnce()
})
it('Continue now works with auto-continue disabled and concurrent clicks continue once', async () => {
  await hit()
  await rm(join(root, 'A', 'fake-limit'))
  store.update((d) => {
    d.settings.switching.autoContinueAtReset = false
  })
  await Promise.all([pauseService.resumeNow('s'), pauseService.resumeNow('s')])
  await manager.transition('s', async () => {})
  expect(
    texts(await manager.openSession('s')).filter((t) => t === 'echo: Continue where you left off.')
  ).toHaveLength(1)
})

it('treats past live resets as unknown, uses an exhausted snapshot window, and keeps a model hit off the account windows', () => {
  const past = new Date(now - 1000).toISOString()
  const future = new Date(now + 3_600_000).toISOString()
  expect(
    exhaustedWindow(
      { window: 'fiveHour', model: null, resetsAt: past, status: 'rejected', windows: {} },
      null,
      now
    )
  ).toEqual({ window: 'fiveHour', family: null, resetsAt: null })
  expect(
    exhaustedWindow(
      {
        window: null,
        model: { family: 'opus' },
        resetsAt: future,
        status: 'rejected',
        windows: {}
      },
      {
        accountId: 'A',
        fiveHour: { usedPct: 100, resetsAt: past },
        weekly: null,
        fetchedAt: new Date(now).toISOString(),
        source: 'oauth-usage',
        stale: false
      },
      now
    )
  ).toEqual({ window: null, family: 'opus', resetsAt: future })
  expect(
    exhaustedWindow(
      null,
      {
        accountId: 'A',
        fiveHour: null,
        weekly: { usedPct: 100, resetsAt: future },
        fetchedAt: new Date(now).toISOString(),
        source: 'oauth-usage',
        stale: false
      },
      now
    )
  ).toEqual({ window: 'weekly', family: null, resetsAt: future })
})

it('takes a model from a rejecting live event or a used-up row of the session model, never from a warning, and prefers that row over a warned window', () => {
  const opusReset = new Date(now + 7 * 86_400_000).toISOString()
  const fiveHourReset = new Date(now + 3_600_000).toISOString()
  const snapshot: LimitSnapshot = {
    accountId: 'A',
    fiveHour: null,
    weekly: null,
    weeklyModels: [{ family: 'opus', usedPct: 100, resetsAt: opusReset }],
    fetchedAt: new Date(now).toISOString(),
    source: 'oauth-usage',
    stale: false
  }
  const warning: LiveRateLimit = {
    window: null,
    model: { family: 'opus' },
    resetsAt: opusReset,
    status: 'allowed_warning',
    windows: {}
  }
  expect(
    exhaustedWindow(
      warning,
      { ...snapshot, fiveHour: { usedPct: 100, resetsAt: fiveHourReset } },
      now,
      'sonnet'
    )
  ).toEqual({ window: 'fiveHour', family: null, resetsAt: fiveHourReset })
  expect(exhaustedWindow(null, snapshot, now, 'opus')).toEqual({
    window: null,
    family: 'opus',
    resetsAt: opusReset
  })
  expect(exhaustedWindow(null, snapshot, now, 'sonnet')).toEqual({
    window: null,
    family: null,
    resetsAt: null
  })
  expect(
    exhaustedWindow(
      { window: 'weekly', model: null, resetsAt: null, status: 'allowed_warning', windows: {} },
      snapshot,
      now,
      'opus'
    )
  ).toEqual({ window: null, family: 'opus', resetsAt: opusReset })
  expect(exhaustedWindow(warning, snapshot, now, 'sonnet')).toEqual({
    window: null,
    family: null,
    resetsAt: null
  })
  expect(exhaustedWindow(null, snapshot, now, null)).toEqual({
    window: null,
    family: 'opus',
    resetsAt: opusReset
  })
})

it("records a model limit that names no family, or an unknown hit while the account has room, against the session's model", () => {
  const reset = new Date(now + 7 * 86_400_000).toISOString()
  const unnamed: LiveRateLimit = {
    window: null,
    model: { family: null },
    resetsAt: reset,
    status: 'rejected',
    windows: {}
  }
  expect(exhaustedWindow(unnamed, null, now, 'opus')).toEqual({
    window: null,
    family: 'opus',
    resetsAt: reset
  })
  expect(exhaustedWindow(unnamed, null, now, null)).toEqual({
    window: null,
    family: null,
    resetsAt: null
  })
  const room: LimitSnapshot = {
    accountId: 'A',
    fiveHour: { usedPct: 20, resetsAt: null },
    weekly: { usedPct: 40, resetsAt: null },
    fetchedAt: new Date(now).toISOString(),
    source: 'oauth-usage',
    stale: false
  }
  expect(exhaustedWindow(null, room, now, 'opus')).toEqual({
    window: null,
    family: 'opus',
    resetsAt: null
  })
  expect(exhaustedWindow(null, room, now, null)).toEqual({
    window: null,
    family: null,
    resetsAt: null
  })
  expect(exhaustedWindow(null, { ...room, weekly: null }, now, 'opus')).toEqual({
    window: null,
    family: null,
    resetsAt: null
  })
  expect(exhaustedWindow(null, { ...room, stale: true }, now, 'opus')).toEqual({
    window: null,
    family: null,
    resetsAt: null
  })
  expect(
    exhaustedWindow(
      { ...unnamed, model: { family: 'opus' }, status: 'allowed_warning' },
      room,
      now,
      'opus'
    )
  ).toEqual({ window: null, family: 'opus', resetsAt: reset })
})

it.each(['seven_day_opus', 'seven_day_overage_included'])(
  'an Opus session hitting %s holds only Opus on the account and names the model in the notification',
  async (type) => {
    await manager.openSession('s')
    store.update((d) => {
      d.sessions[0].modelName = 'opus'
    })
    await writeFile(join(root, 'A', 'fake-limit-type'), type)
    const reset = await hit()
    expect(store.get().sessions[0].limitHit).toMatchObject({
      window: null,
      family: 'opus',
      resetsAt: reset
    })
    expect(limits.exhaustedUntil('A', 'opus')).toBe(Date.parse(reset))
    expect(limits.exhaustedUntil('A', 'sonnet')).toBeNull()
    expect(show.mock.calls.map(([n]) => n.title)).toEqual([
      expect.stringContaining('hit its Opus weekly limit')
    ])
  }
)

it('starts with stub memory readers without consulting the host', async () => {
  vi.mocked(execFile).mockClear()
  await manager.openSession('s')
  expect(execFile).not.toHaveBeenCalled()
  expect(ControlledAgent.instances).toHaveLength(1)
})

it('a saved removing mark prevents automatic continuation at reset after relaunch', async () => {
  store.update((draft) => {
    draft.sessions[0].removing = true
    draft.sessions[0].pausedUntil = new Date(now - 1).toISOString()
  })
  const enqueue = vi.spyOn(manager, 'enqueue')
  await pauseService.tick()
  expect(enqueue).not.toHaveBeenCalled()
  expect(ControlledAgent.instances).toHaveLength(0)
  expect(store.get().sessions[0].removing).toBe(true)
})

it('an archived session stays paused when its limit resets', async () => {
  const reset = await hit()
  await manager.archiveSession('s')
  const count = ControlledAgent.instances.length
  now += 7_200_000
  await pauseService.tick()
  expect(store.get().sessions[0].pausedUntil).toBe(reset)
  expect(store.get().sessions[0].archivedAt).not.toBeNull()
  expect(store.get().pendingPrompts).toEqual([])
  expect(ControlledAgent.instances).toHaveLength(count)
})

it('carries prompts waiting on a limit to the other agent in the same order', async () => {
  await writeFile(join(root, 'A', 'fake-limit'), String((now + 3_600_000) / 1000))
  const gate = ControlledAgent.hold('prompt')
  const done = ended()
  const first = manager.sendPrompt('s', 'refactor')
  await gate.reached.promise
  await manager.sendPrompt('s', 'first waiting')
  await manager.sendPrompt('s', 'second waiting')
  gate.release.resolve()
  await first
  await done
  await manager.transition('s', async () => {})
  const next = await manager.transferToVendor('s', 'codex')
  await vi.waitFor(async () => {
    const chat = texts(await manager.openSession(next.id))
    expect(chat.filter((text) => /^echo: \w+ waiting$/.test(text))).toEqual([
      'echo: first waiting',
      'echo: second waiting'
    ])
  })
  expect(store.get().pendingPrompts.filter((p) => p.sessionId === 's')).toEqual([])
})
