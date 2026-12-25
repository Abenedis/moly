import { describe, expect, it } from 'vitest'
import {
  canReachFirstRunStep,
  hasAnyAgentCli,
  nextFirstRunStep
} from '../../src/shared/first-run-wizard'

const emptyCli = { claude: null, codex: null, grok: null }
const claudeOnly = { claude: '1.0', codex: null, grok: null }

describe('first-run wizard', () => {
  it('requires at least one CLI before account', () => {
    expect(hasAnyAgentCli(emptyCli)).toBe(false)
    expect(hasAnyAgentCli(claudeOnly)).toBe(true)
    expect(canReachFirstRunStep('account', emptyCli, { skipped: false, signedIn: false })).toBe(
      false
    )
    expect(canReachFirstRunStep('account', claudeOnly, { skipped: false, signedIn: false })).toBe(
      true
    )
  })

  it('requires sign-in or skip before project', () => {
    expect(canReachFirstRunStep('project', claudeOnly, { skipped: false, signedIn: false })).toBe(
      false
    )
    expect(canReachFirstRunStep('project', claudeOnly, { skipped: true, signedIn: false })).toBe(
      true
    )
    expect(canReachFirstRunStep('project', claudeOnly, { skipped: false, signedIn: true })).toBe(
      true
    )
  })

  it('advances only when the next step is reachable', () => {
    expect(nextFirstRunStep('agents', emptyCli, { skipped: false, signedIn: false })).toBe(null)
    expect(nextFirstRunStep('agents', claudeOnly, { skipped: false, signedIn: false })).toBe(
      'account'
    )
  })
})
