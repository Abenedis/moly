import { t, tAround } from '../renderer/src/strings/t'
import type {
  AccountKind,
  AgentKind,
  CliReadErrors,
  CliUpdate,
  CliVersions,
  SelfCheckResult,
  VerifiedCliVersions
} from './types'

const VERIFIED_AGENTS = ['claude', 'codex'] as const

export function selfCheckFailed(results: SelfCheckResult[], agent?: AccountKind): boolean {
  return results.some(
    (result) => result.state === 'failed' && (agent === undefined || result.agent === agent)
  )
}

// The Grok version a live check last ran.
export const GROK_CHECKED_VERSION = '1.0.77'

export function grokUncheckedNotice({ grok }: CliVersions): string | null {
  return grok === null || grok === GROK_CHECKED_VERSION
    ? null
    : t('cliCheck.grokUnchecked', { version: grok, checked: GROK_CHECKED_VERSION })
}

export function cliCheckState(
  current: CliVersions,
  verified: VerifiedCliVersions,
  readErrors: CliReadErrors,
  results: SelfCheckResult[] = []
): 'verified' | 'unverified' {
  // A version saved by an earlier run can fail now, so a failure outweighs equal versions.
  return !selfCheckFailed(results) &&
    VERIFIED_AGENTS.every(
      (agent) => readErrors[agent] === null && current[agent] === verified[agent]
    )
    ? 'verified'
    : 'unverified'
}

/** Both are x.y.z. */
export function compareVersions(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true })
}

/** Whether `message` says that the agent's CLI is older than Moly needs, which stops every session it starts. */
export function saysCliTooOld(agent: AgentKind, message: string): boolean {
  const [before, between, after] = tAround('errors.cliTooOld', ['bin', 'minimum'])
  return message.startsWith(before + agent + between) && message.endsWith(after)
}

/** A newer version was found and is not installed. */
export function newerFound({ installed, latest }: CliUpdate): boolean {
  return installed !== null && latest !== null && compareVersions(installed, latest) < 0
}

/** The version Later is saved for: the newest known, or the installed one when the channel names none. */
export function offeredVersion({
  installed,
  latest
}: Pick<CliUpdate, 'installed' | 'latest'>): string | null {
  return latest ?? installed
}
