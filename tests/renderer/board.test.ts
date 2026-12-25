// @vitest-environment jsdom
import { createElement } from 'react'
import { beforeEach, expect, it, vi } from 'vitest'
import { defaultState } from '../../src/main/store'
import { Board } from '../../src/renderer/src/components/Board'
import { currentPlatform } from '../../src/renderer/src/platform'
import { useMoly } from '../../src/renderer/src/store'
import { t } from '../../src/renderer/src/strings/t'
import { shortcutLabel } from '../../src/shared/shortcuts'
import { NO_READ_ERRORS } from '../fixtures/cli-check'
import { button, click, flush, render, mockMoly } from '../fixtures/dom'
import { sessionOf, taskOf } from '../fixtures/session'

const initial = useMoly.getState()
beforeEach(() => {
  useMoly.setState(initial, true)
  localStorage.clear()
  mockMoly({
    openSession: vi.fn(async () => {}),
    getOptions: vi.fn(async () => []),
    getSessionIdentity: vi.fn(async () => null),
    respondPermission: vi.fn(async () => {}),
    sendQuickReply: vi.fn(async () => ({})),
    getCliCheck: vi.fn(async () => ({
      state: 'verified',
      results: [],
      current: { claude: '2.0', codex: null, grok: null },
      readErrors: NO_READ_ERRORS,
      verified: { claude: '2.0', codex: null }
    }))
  })
})

function setup(): ReturnType<typeof defaultState> {
  const state = defaultState()
  state.spaces[0].name = 'Personal'
  state.spaces.push({
    ...structuredClone(state.spaces[0]),
    id: 'work',
    name: 'Work',
    color: 1,
    icon: 'paw'
  })
  state.spaces.push({ ...structuredClone(state.spaces[0]), id: 'empty', name: 'Empty', color: 2 })
  state.projects = state.spaces.slice(0, 2).map((space) => ({
    id: space.id,
    spaceId: space.id,
    name: space.name,
    slug: space.id,
    repoPath: `/repos/${space.id}`,
    secrets: [],
    overrides: {}
  }))
  state.tasks = state.projects.flatMap((project) => [
    taskOf(`${project.id}-active`, { projectId: project.id }),
    taskOf(`${project.id}-quiet`, { projectId: project.id })
  ])
  state.sessions = state.tasks.map((task) =>
    sessionOf(task.id, {
      status: task.id.endsWith('active') ? 'running' : 'idle',
      lastActiveAt: '2000-01-01T00:00:00Z'
    })
  )
  state.spaces[0].identity.claudeAccountIds = ['personal-account']
  state.spaces[1].identity.claudeAccountIds = ['work-account']
  state.aiAccounts = ['personal', 'work'].map((id) => ({
    id: `${id}-account`,
    vendor: 'claude',
    label: id,
    configDir: `/${id}`,
    email: null,
    createdAt: ''
  }))
  useMoly.setState({
    state,
    limits: ['personal', 'work'].map((id, index) => ({
      accountId: `${id}-account`,
      fiveHour: { usedPct: 20 + index * 70, resetsAt: null },
      weekly: null,
      fetchedAt: new Date().toISOString(),
      source: 'oauth-usage',
      stale: false
    }))
  })
  return state
}

function section(container: ParentNode, name: string): HTMLElement {
  const element = [...container.querySelectorAll('section')].find(
    (item) => item.getAttribute('aria-label') === name
  )
  if (!element) throw new Error(`Missing section ${name}`)
  return element
}

it('Now shows Needs you from every space and nothing else', async () => {
  const state = setup()
  state.sessions
    .filter((session) => session.id.endsWith('active'))
    .forEach((session) => {
      session.status = 'error'
    })
  const { container } = render(createElement(Board, { state }))
  await flush()
  const attention = section(container, t('board.needsYou'))
  expect(attention.querySelectorAll('li')).toHaveLength(2)
  expect(attention.textContent).toContain('Personal')
  expect(attention.textContent).toContain('Work')
  expect(container.querySelectorAll('[role="meter"]')).toHaveLength(0)
  expect(container.textContent).not.toContain(t('board.newTask'))
  const paletteKey = shortcutLabel(state.settings.shortcuts.palette, currentPlatform())
  const [before, after] = t('board.nothingRunning', { key: '\0' }).split('\0')
  expect(section(container, t('board.runningTitle')).textContent).toContain(before + paletteKey + after)
})

it('Running groups sessions by worktree with its space and opens a session from its row', async () => {
  const state = setup()
  const active = state.sessions[0].id
  state.sessions[0].modelName = 'Hidden model'
  useMoly.setState({
    lastLine: { [active]: 'Editing the login form' },
    liveActivities: {
      [active]: { turnStartedAt: new Date(Date.now() - 4 * 60_000).toISOString() }
    }
  })
  const { container } = render(createElement(Board, { state }))
  await flush()
  const running = section(container, t('board.runningTitle'))
  expect(running.querySelector('header')?.textContent).toBe(`${t('board.runningTitle')}2`)
  const group = section(running, active)
  expect(group.querySelector('h4')?.textContent).toBe(`${active}Personal`)
  const row = group.querySelector('li')
  expect(row?.textContent).toContain('Editing the login form')
  expect(row?.textContent).toContain('4m')
  expect(row?.textContent).not.toContain('Hidden model')
  expect(row?.textContent).not.toContain('moly/')
  await click(button(group, t('board.openSession', { agent: 'Claude' })))
  expect(useMoly.getState().selectedSessionId).toBe(active)
})

it('a space filter narrows Now and drops the space from group headers', async () => {
  const state = setup()
  state.sessions[0].status = 'error'
  useMoly.setState({ boardView: { page: 'now', spaceId: 'work' } })
  const { container } = render(createElement(Board, { state }))
  await flush()
  expect(section(container, t('board.needsYou')).querySelectorAll('li')).toHaveLength(0)
  const running = section(container, t('board.runningTitle'))
  expect(running.querySelector('h4')?.textContent).toBe('work-active')
  useMoly.setState({ boardView: { page: 'now', spaceId: 'empty' } })
  await flush()
  const paletteKey = shortcutLabel(state.settings.shortcuts.palette, currentPlatform())
  const [before, after] = t('board.nothingRunningIn', { space: 'Empty', key: '\0' }).split('\0')
  expect(section(container, t('board.runningTitle')).textContent).toContain(
    before + paletteKey + after
  )
})

it('first run keeps Add a project folder and shows the wizard', async () => {
  const state = setup()
  state.projects = []
  state.tasks = []
  state.sessions = []
  useMoly.setState({
    cliCheck: {
      state: 'verified',
      results: [],
      current: { claude: '2.0', codex: null, grok: null },
      readErrors: NO_READ_ERRORS,
      verified: { claude: '2.0', codex: null }
    }
  })
  const { container } = render(createElement(Board, { state }))
  await flush()
  expect(container.textContent).toContain(t('board.firstRunTitle'))
  expect(container.textContent).toContain(t('board.firstRunBody'))
  expect(container.textContent).toContain(t('board.firstRunWizard.step.agents'))
  await click(button(container, t('board.addProjectFolder')))
  expect(useMoly.getState().newProject).toEqual({})
})

it('first-run wizard advances to account when an agent CLI is present', async () => {
  const state = setup()
  state.projects = []
  state.tasks = []
  state.sessions = []
  useMoly.setState({
    cliCheck: {
      state: 'verified',
      results: [],
      current: { claude: '2.0', codex: null, grok: null },
      readErrors: NO_READ_ERRORS,
      verified: { claude: '2.0', codex: null }
    }
  })
  const { container } = render(createElement(Board, { state }))
  await flush()
  expect(container.textContent).toContain(t('board.firstRunWizard.agents.title'))
  await click(button(container, t('board.firstRunWizard.next')))
  expect(container.textContent).toContain(t('board.firstRunWizard.account.title'))
})

it('Idle lists finished worktrees and Remove asks before cleaning up', async () => {
  const state = setup()
  state.projects[0].overrides = { mergePolicy: 'manual' }
  state.projects[1].overrides = { mergePolicy: 'pr' }
  const cleanupTask = vi.fn(async () => ({ removed: false, reason: 'PR is OPEN, not merged' }))
  mockMoly({ ...window.moly, cleanupTask })
  useMoly.setState({ boardView: { page: 'idle', spaceId: null } })
  const { container } = render(createElement(Board, { state }))
  await flush()
  const finished = section(container, t('idle.finished'))
  const rows = [...finished.querySelectorAll('li')]
  expect(rows.map((row) => row.querySelector('span span')?.textContent)).toEqual([
    state.tasks[1].title,
    'work-quiet'
  ])
  expect(rows[0].textContent).not.toContain(t('idle.remove'))
  await click(button(rows[1], t('idle.remove')))
  const dialog = container.querySelector('dialog')
  expect(dialog?.textContent).toContain(t('idle.removeBody'))
  expect(cleanupTask).not.toHaveBeenCalled()
  await click(button(container, t('idle.removeConfirm')))
  expect(cleanupTask).toHaveBeenCalledWith('work-quiet')
  expect(dialog?.textContent).toContain('PR is OPEN, not merged')
  await click(button(rows[0], t('idle.open')))
  expect(useMoly.getState().selectedSpaceId).toBe(state.spaces[0].id)
})

it('a permission card says what the command does and asks for a reason before denying', async () => {
  const state = setup()
  state.sessions[0].name = 'Ada'
  state.sessions[2].operatorWait = { count: 1, signalled: true, reason: 'Choose blue or green' }
  useMoly.setState({
    requests: [
      {
        type: 'permission-request',
        askedAt: '2026-01-01T00:00:00.000Z',
        toolKind: 'execute',
        acpSessionId: 'acp',
        sessionId: state.sessions[0].id,
        requestId: 'permission',
        title: 'git push --force origin main',
        toolCall: { toolCallId: 'call', kind: 'execute', title: 'git push --force origin main' },
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'always', name: 'Always', kind: 'allow_always' },
          { optionId: 'reject', name: 'Reject', kind: 'reject_once' }
        ]
      }
    ]
  })
  const { container } = render(createElement(Board, { state }))
  await flush()
  const attention = section(container, t('board.needsYou'))
  const [permission, waiting] = [...attention.querySelectorAll('article')]
  expect(permission.textContent).toContain(t('risk.outside', { what: t('risk.reasons.publishes') }))
  expect(permission.textContent).toContain('git push --force origin main')
  const allow = button(permission, `${t('permission.allow')}${t('needsYou.allowKey')}`)
  expect(allow.className).not.toContain('btn-primary')
  expect(
    button(
      permission,
      t('permission.alwaysAllow.claude', { title: 'git push --force origin main' })
    )
  ).toBeDefined()
  await click(button(permission, `${t('permission.deny')}${t('needsYou.denyKey')}`))
  const reason = permission.querySelector('input')
  expect(reason?.placeholder).toBe(t('chat.denyPlaceholder', { agent: 'Ada' }))
  expect(window.moly.respondPermission).not.toHaveBeenCalled()

  expect(waiting.textContent).toContain('Choose blue or green')
  await click(button(waiting, t('needsYou.openChat')))
  expect(window.moly.openSession).toHaveBeenCalledWith(state.sessions[2].id)
})

it('a question card offers its choices above the reply field', async () => {
  const state = setup()
  const sessionId = state.sessions[0].id
  useMoly.setState({
    quickReplies: {
      [sessionId]: {
        kind: 'generated',
        id: 'question',
        question: 'Which colour?',
        loading: false,
        replies: [
          { text: 'Blue', recommended: true },
          { text: 'Green', recommended: false }
        ]
      }
    }
  })
  const { container } = render(createElement(Board, { state }))
  await flush()
  const card = section(container, t('board.needsYou')).querySelector('article')
  if (!card) throw new Error('Missing question card')
  expect(card.textContent).toContain('Which colour?')
  await click(button(card, 'Green'))
  expect(window.moly.sendQuickReply).toHaveBeenCalledWith(sessionId, 'question', [1])
  expect(card.querySelector('input')?.placeholder).toBe(
    t('needsYou.replyOwnPlaceholder', { agent: state.sessions[0].name })
  )
})

it('Hide moves finished and stopped work to Idle, Not reviewed yet', async () => {
  const state = setup()
  state.sessions[1].unread = true
  state.sessions[2].status = 'error'
  const { container } = render(createElement(Board, { state }))
  await flush()
  const attention = section(container, t('board.needsYou'))
  const rows = [...attention.querySelectorAll('li')]
  expect(rows.map((row) => row.querySelector('b')?.textContent)).toEqual([
    state.tasks[2].title,
    state.tasks[1].title
  ])
  expect(button(rows[0], t('needsYou.seeWhatWentWrong'))).toBeDefined()
  expect(button(rows[1], t('needsYou.seeResult'))).toBeDefined()
  for (const row of rows) {
    const hide = button(row, t('needsYou.hide'))
    expect(hide.title).toBe(t('needsYou.hideHint'))
    await click(hide)
  }
  expect(attention.textContent).toContain(t('board.nothingNeedsYou'))
  useMoly.setState({ boardView: { page: 'idle', spaceId: null } })
  await flush()
  const review = section(container, t('idle.review'))
  expect(review.textContent).toContain(state.tasks[1].title)
  expect(review.textContent).toContain(state.tasks[2].title)
})

function card(container: ParentNode, text: string): HTMLElement {
  const found = [...section(container, t('board.needsYou')).querySelectorAll('article')].find(
    (article) => article.textContent?.includes(text)
  )
  if (!found) throw new Error(`Missing card ${text}`)
  return found
}

function buttonNames(element: ParentNode): string[] {
  return [...element.querySelectorAll('button:not([role="checkbox"])')].map(
    (item) => item.textContent?.trim() ?? ''
  )
}

it('a question card shows the agent question over its wait, and never takes a secret or one of several choices', async () => {
  const state = setup()
  const [asks, secret, several] = state.sessions.map(({ id }) => id)
  state.sessions[0].operatorWait = { count: 1, signalled: true, reason: 'AskUserQuestion' }
  const native = { kind: 'native', loading: false, multiple: false, secret: false } as const
  useMoly.setState({
    quickReplies: {
      [asks]: {
        ...native,
        id: 'file',
        question: 'File the issue?',
        replies: [
          { text: 'Yes, file it', recommended: true },
          { text: 'No', recommended: false }
        ]
      },
      [secret]: {
        ...native,
        secret: true,
        id: 'token',
        question: 'Paste the API token',
        replies: []
      },
      [several]: {
        ...native,
        multiple: true,
        id: 'pick',
        question: 'Which pages?',
        replies: [
          { text: 'Home', recommended: false },
          { text: 'Pricing', recommended: false }
        ]
      }
    }
  })
  const { container } = render(createElement(Board, { state }))
  await flush()

  const asking = card(container, 'File the issue?')
  expect(asking.textContent).not.toContain('AskUserQuestion')
  await click(button(asking, 'Yes, file it'))
  expect(window.moly.sendQuickReply).toHaveBeenCalledWith(asks, 'file', [0])

  const secretCard = card(container, 'Paste the API token')
  expect(secretCard.textContent).toContain(t('needsYou.secret'))
  expect(secretCard.querySelector('input')).toBeNull()
  expect(buttonNames(secretCard)).toEqual([t('needsYou.openChat')])

  const severalCard = card(container, 'Which pages?')
  expect(buttonNames(severalCard)).not.toContain('Home')
  expect(severalCard.querySelector('input')?.placeholder).toBe(
    t('needsYou.replyPlaceholder', { agent: state.sessions[2].name })
  )
  expect(localStorage.length).toBe(0)
})

it('Y does not allow while the card asks why it is denied', async () => {
  const state = setup()
  useMoly.setState({
    requests: [
      {
        type: 'permission-request',
        askedAt: '2026-01-01T00:00:00.000Z',
        toolKind: 'execute',
        acpSessionId: 'acp',
        sessionId: state.sessions[0].id,
        requestId: 'permission',
        title: 'npm test',
        toolCall: { toolCallId: 'call', kind: 'execute', title: 'npm test' },
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'reject', name: 'Reject', kind: 'reject_once' }
        ]
      }
    ]
  })
  const { container } = render(createElement(Board, { state }))
  await flush()
  const permission = card(container, 'npm test')
  const press = async (key: string): Promise<void> => {
    permission.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
    await flush()
  }
  await press('n')
  expect(permission.querySelector('input')).not.toBeNull()
  permission.focus()
  await press('y')
  expect(window.moly.respondPermission).not.toHaveBeenCalled()
})

it('a file edit shows a short diff that opens in full', async () => {
  const state = setup()
  const session = state.sessions[0]
  const task = state.tasks.find(({ id }) => id === session.taskId)
  if (!task) throw new Error('Missing task')
  const before = Array.from({ length: 5 }, (_, index) => `line ${index}`)
  useMoly.setState({
    requests: [
      {
        type: 'permission-request',
        askedAt: '2026-01-01T00:00:00.000Z',
        toolKind: 'edit',
        acpSessionId: 'acp',
        sessionId: session.id,
        requestId: 'edit',
        title: 'Edit board.ts',
        toolCall: {
          toolCallId: 'call',
          kind: 'edit',
          title: 'Edit board.ts',
          content: [
            {
              type: 'diff',
              path: `${task.worktreePath}/src/board.ts`,
              oldText: before.join('\n'),
              newText: before.map((line) => line.toUpperCase()).join('\n')
            }
          ]
        },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }]
      }
    ]
  })
  const { container } = render(createElement(Board, { state }))
  await flush()
  const edit = card(container, 'src/board.ts')
  expect(edit.querySelectorAll('.diff-line')).toHaveLength(6)
  await click(button(edit, t('needsYou.showAll')))
  expect(edit.querySelectorAll('.diff-line')).toHaveLength(10)
  await click(button(edit, t('needsYou.showLess')))
  expect(edit.querySelectorAll('.diff-line')).toHaveLength(6)
})
