// @vitest-environment jsdom
import { act, createElement } from 'react'
import { beforeEach, expect, it, vi } from 'vitest'
import { defaultState } from '../../src/main/store'
import { ChatView } from '../../src/renderer/src/components/ChatView'
import { apply, useMoly } from '../../src/renderer/src/store'
import { t } from '../../src/renderer/src/strings/t'
import type { AgentKind, CliUpdateStatus } from '../../src/shared/types'
import { button, click, mockMoly, render, stubResizeObserver } from '../fixtures/dom'
import { sessionOf, taskOf } from '../fixtures/session'

const updates = defaultState().cliUpdates
const idle: CliUpdateStatus = { updates, running: [], updating: [] }

beforeEach(() => {
  stubResizeObserver()
  useMoly.setState(useMoly.getInitialState(), true)
})

async function stoppedChat(agent: AgentKind, message: string): Promise<HTMLDivElement> {
  const state = {
    ...defaultState(),
    tasks: [taskOf('task')],
    sessions: [sessionOf('s1', { taskId: 'task', agent, status: 'error' })]
  }
  act(() => useMoly.setState({ state, errors: { s1: message } }))
  const { container } = render(createElement(ChatView, { state, sessionId: 's1' }))
  await act(async () => {})
  return container
}

function mockUpdate(updateCli: () => Promise<CliUpdateStatus>): void {
  mockMoly({
    platform: 'mac',
    updateCli,
    openSession: async () => {},
    getOptions: async () => [],
    getSessionIdentity: async () => null
  })
}

const tooOld = (bin: string): string => t('errors.cliTooOld', { bin, minimum: '0.165.0' })

it('updates the outdated CLI from the chat it stopped and shows the work until it ends', async () => {
  const update = Promise.withResolvers<CliUpdateStatus>()
  const updateCli = vi.fn(() => update.promise)
  mockUpdate(updateCli)
  const container = await stoppedChat('codex', tooOld('codex'))
  const updating = t('updateCard.updating', { name: 'Codex' })
  await click(button(container, t('updateCard.update')))
  expect(updateCli).toHaveBeenCalledExactlyOnceWith('codex')
  expect(container.textContent).toContain(updating)
  expect(() => button(container, t('updateCard.update'))).toThrow()
  await act(async () => update.resolve(idle))
  act(() => apply({ type: 'cli-updates', status: { ...idle, updating: ['codex'] } }))
  expect(container.textContent).toContain(updating)
  act(() => apply({ type: 'cli-updates', status: idle }))
  expect(container.textContent).not.toContain(updating)
})

it('says why the update failed and offers another try', async () => {
  const updateCli = vi.fn(async () => idle)
  mockUpdate(updateCli)
  const container = await stoppedChat('codex', tooOld('codex'))
  const failure = { at: '2026-12-26T08:00:00Z', reason: 'EACCES', duringUpdate: true }
  act(() =>
    apply({
      type: 'cli-updates',
      status: { ...idle, updates: { ...updates, codex: { ...updates.codex, failure } } }
    })
  )
  expect(container.textContent).toContain(t('settings.cliUpdates.failed', { reason: 'EACCES' }))
  await click(button(container, t('updateCard.tryAgain')))
  expect(updateCli).toHaveBeenCalledExactlyOnceWith('codex')
})

it('offers no update for another failure, another program or an agent Moly does not update', async () => {
  mockUpdate(async () => idle)
  for (const [agent, message] of [
    ['codex', 'Not signed in'],
    ['codex', tooOld('gh')],
    ['grok', tooOld('grok')]
  ] as const) {
    const container = await stoppedChat(agent, message)
    expect(() => button(container, t('updateCard.update'))).toThrow()
  }
})
