import { AGENT_KINDS, type AgentKind, type CliVersions } from './types'

export const FIRST_RUN_WIZARD_STEPS = ['agents', 'account', 'project'] as const
export type FirstRunWizardStep = (typeof FIRST_RUN_WIZARD_STEPS)[number]

export function firstRunStepIndex(step: FirstRunWizardStep): number {
  return FIRST_RUN_WIZARD_STEPS.indexOf(step)
}

export function hasAnyAgentCli(current: CliVersions): boolean {
  return AGENT_KINDS.some((agent) => current[agent] != null)
}

export function agentCliCoverage(current: CliVersions): 'none' | 'some' | 'all' {
  const found = AGENT_KINDS.filter((agent) => current[agent] != null).length
  if (found === 0) return 'none'
  if (found === AGENT_KINDS.length) return 'all'
  return 'some'
}

export function canReachFirstRunStep(
  target: FirstRunWizardStep,
  current: CliVersions,
  account: { skipped: boolean; signedIn: boolean }
): boolean {
  const idx = firstRunStepIndex(target)
  if (idx <= firstRunStepIndex('agents')) return true
  if (idx > firstRunStepIndex('agents') && !hasAnyAgentCli(current)) return false
  if (idx >= firstRunStepIndex('project') && !account.signedIn && !account.skipped) return false
  return true
}

export function nextFirstRunStep(
  step: FirstRunWizardStep,
  current: CliVersions,
  account: { skipped: boolean; signedIn: boolean }
): FirstRunWizardStep | null {
  const idx = firstRunStepIndex(step) + 1
  if (idx >= FIRST_RUN_WIZARD_STEPS.length) return null
  const next = FIRST_RUN_WIZARD_STEPS[idx]
  return canReachFirstRunStep(next, current, account) ? next : null
}

export function priorFirstRunStep(step: FirstRunWizardStep): FirstRunWizardStep | null {
  const idx = firstRunStepIndex(step) - 1
  return idx >= 0 ? FIRST_RUN_WIZARD_STEPS[idx] : null
}

export type FirstRunAccountVendor = AgentKind
