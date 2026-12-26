// @vitest-environment jsdom
import { act, createElement } from 'react'
import { beforeEach, expect, it, vi } from 'vitest'
import { defaultState } from '../../src/main/store'
import { FirstRunAgents } from '../../src/renderer/src/components/FirstRunAgents'
import { apply, useMoly } from '../../src/renderer/src/store'
import { t } from '../../src/renderer/src/strings/t'
import {
  defaultLimitId,
  type AccountHealth,
  type AgentKind,
  type CliVersions
} from '../../src/shared/types'
import { NO_READ_ERRORS } from '../fixtures/cli-check'
import { flush, mockMoly, render } from '../fixtures/dom'

const checkAccounts = vi.fn(async () => [])

beforeEach(() => {
  checkAccounts.mockClear()
  useMoly.setState(useMoly.getInitialState(), true)
})

function installed(current: CliVersions): void {
  const verified = { claude: null, codex: null }
  apply({
    type: 'cli-check',
    check: { current, readErrors: NO_READ_ERRORS, verified, state: 'unverified', results: [] }
  })
}

function defaultLogin(kind: 'claude' | 'codex', state: AccountHealth['state']): AccountHealth {
  return { kind, id: defaultLimitId(kind), state, detail: null, checkedAt: '2026-12-26T08:00:00Z' }
}

function rowText(container: HTMLElement, agent: AgentKind): string {
  const name = t(`accountsPage.vendor.${agent}`)
  const row = [...container.querySelectorAll('.card > *')].find((element) =>
    element.textContent?.startsWith(name)
  )
  return row?.textContent?.slice(name.length) ?? ''
}

it('says for each installed agent whether it is signed in, or what is missing', async () => {
  mockMoly({ checkAccounts })
  act(() => {
    installed({ claude: '2.1.357', codex: '0.165.0', grok: '1.0.77' })
    apply({
      type: 'accounts-health',
      health: [defaultLogin('claude', 'ok'), defaultLogin('codex', 'signed-out')]
    })
  })
  const { container } = render(createElement(FirstRunAgents, { state: defaultState() }))
  await flush()
  expect(rowText(container, 'claude')).toBe(`2.1.357${t('accounts.signedIn')}`)
  expect(rowText(container, 'codex')).toBe(
    `0.165.0${t('accounts.defaultSignedOut', { vendor: 'Codex' })}`
  )
  expect(rowText(container, 'grok')).toBe(`1.0.77${t('newTask.noAccount', { agent: 'Grok' })}`)
})

it('asks for an account in a space that never uses the login of the terminal', async () => {
  mockMoly({ checkAccounts })
  act(() => {
    installed({ claude: '2.1.357', codex: null, grok: null })
    apply({ type: 'accounts-health', health: [defaultLogin('claude', 'ok')] })
  })
  const state = defaultState()
  state.spaces[0].strictMode = true
  const { container } = render(createElement(FirstRunAgents, { state }))
  await flush()
  expect(rowText(container, 'claude')).toBe(`2.1.357${t('newTask.noAccount', { agent: 'Claude' })}`)
})

it('says nothing about signing in while that is not known', async () => {
  mockMoly({ checkAccounts })
  act(() => {
    installed({ claude: null, codex: '0.165.0', grok: null })
    apply({
      type: 'accounts-health',
      health: [defaultLogin('claude', 'unknown'), defaultLogin('codex', 'unknown')]
    })
  })
  const { container } = render(createElement(FirstRunAgents, { state: defaultState() }))
  await flush()
  expect(rowText(container, 'claude')).toBe(t('settings.cliMissing'))
  expect(rowText(container, 'codex')).toBe('0.165.0')
  expect(rowText(container, 'grok')).toBe(t('settings.cliMissing'))
})

it('looks again when the person is back from a terminal, at the logins last', async () => {
  const { promise, resolve } = Promise.withResolvers<void>()
  const refreshCli = vi.fn(() => promise)
  mockMoly({ checkAccounts, refreshCli })
  act(() => installed({ claude: null, codex: '0.165.0', grok: null }))
  const { unmount } = render(createElement(FirstRunAgents, { state: defaultState() }))
  await flush()
  checkAccounts.mockClear()
  window.dispatchEvent(new Event('focus'))
  expect(refreshCli.mock.calls).toEqual([['claude'], ['grok']])
  expect(checkAccounts).not.toHaveBeenCalled()
  resolve()
  await flush()
  expect(checkAccounts).toHaveBeenCalledOnce()
  unmount()
  window.dispatchEvent(new Event('focus'))
  expect(refreshCli).toHaveBeenCalledTimes(2)
})

it('reads the logins once an agent is found, so its sign-in shows without leaving the window', async () => {
  mockMoly({ checkAccounts })
  act(() => installed({ claude: null, codex: null, grok: null }))
  render(createElement(FirstRunAgents, { state: defaultState() }))
  await flush()
  expect(checkAccounts).not.toHaveBeenCalled()
  act(() => installed({ claude: '2.1.357', codex: null, grok: null }))
  expect(checkAccounts).toHaveBeenCalledOnce()
})
