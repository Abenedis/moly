import { z } from 'zod'
import type { StopKind } from '../../shared/orchestrator/state'
import type {
  SessionSkillFlow,
  SessionWork,
  WorkItem,
  WorkRecheck,
  WorkStepChecks
} from '../../shared/types'
import { stepName, TESTS_ONLY_STEP } from '../../shared/work-step'
import { shorten } from '../../shared/latest-sentence'
import { t, tEnglish } from '../../renderer/src/strings/t'
import { LocalizedError } from '../../shared/localized-error'

export const MAX_FINDINGS = 50
export const MAX_DECISIONS = 50
export const MAX_TEXT = 1000
const MAX_REASON = 300
const RECHECK_STEP = 'recheck'

const text = z
  .string()
  .trim()
  .min(1)
  .max(MAX_TEXT, tEnglish('work.textTooLong', { max: MAX_TEXT }))
const MAX_KEY = 200
const MAX_TICKET = 100
const key = z
  .string()
  .trim()
  .min(1)
  .max(MAX_KEY, tEnglish('work.textTooLong', { max: MAX_KEY }))

export const findingSchema = z
  .object({
    where: text,
    finding: text,
    severity: z.enum(['blocker', 'major', 'minor']),
    scope: z.enum(['item', 'repo'])
  })
  .strict()

const verdictSchema = z.object({ id: key, fixed: z.boolean() }).strict()

export const decisionBase = z.object({
  finding: key,
  outcome: z.enum(['applied', 'rejected']),
  change: text.optional(),
  reason: text.optional()
})

const decisionSchema = decisionBase.strict().superRefine((decision, ctx) => {
  if (decision.outcome === 'applied' && !decision.change)
    ctx.addIssue({ code: 'custom', path: ['change'], message: tEnglish('work.needsChange') })
  if (decision.outcome === 'rejected' && !decision.reason)
    ctx.addIssue({ code: 'custom', path: ['reason'], message: tEnglish('work.needsReason') })
})

export const workInput = {
  start: {
    title: key,
    recheck: key.optional(),
    ticket: z
      .string()
      .trim()
      .min(1)
      .max(MAX_TICKET, tEnglish('work.textTooLong', { max: MAX_TICKET }))
      .optional()
  },
  built: { item: key },
  check: {
    item: key,
    step: key,
    fresh: z.boolean(),
    findings: z
      .array(findingSchema)
      .max(MAX_FINDINGS, tEnglish('work.tooManyFindings', { max: MAX_FINDINGS })),
    earlier: z.array(verdictSchema).max(MAX_FINDINGS).optional(),
    couldNotRun: z
      .string()
      .trim()
      .min(1)
      .max(MAX_REASON, tEnglish('work.textTooLong', { max: MAX_REASON }))
      .optional()
  },
  fixes: {
    item: key,
    decisions: z
      .array(decisionSchema)
      .min(1)
      .max(MAX_DECISIONS, tEnglish('work.tooManyDecisions', { max: MAX_DECISIONS }))
  },
  status: { item: key.optional() }
}

export type Finding = z.output<typeof findingSchema> & { id: string }
// dismissed: the user has dealt with this decision, so it no longer needs a look.
// carried: copied from a decided remark that still stands, so it is not counted a second time.
export type Decision = Omit<z.output<typeof decisionSchema>, 'finding'> & {
  dismissed?: true
  carried?: true
}

// Everything a work item's checks and fixes reported; kept out of state.json.
export interface ItemChecks {
  // skipped: the author skipped the step; a later report of the step replaces it.
  reports: Record<
    string,
    { fresh: boolean; findings: Finding[]; confirmed?: number; skipped?: true }
  >
  decisions: Record<string, Decision>
  nextFinding: number
  // The day the item was counted in the skill totals; set once, when it first reaches done.
  counted?: string
  // Remarks whose declined count Fix it anyway has already moved to fixed.
  moved?: string[]
}

export function emptyChecks(): ItemChecks {
  return { reports: {}, decisions: {}, nextFinding: 1 }
}

export function startWork(
  work: SessionWork | undefined,
  chain: string,
  flow: SessionSkillFlow,
  input: { title: string; ticket?: string; recheck?: WorkRecheck }
): { work: SessionWork; item: WorkItem } {
  const current = work ?? { chain, items: [], unchecked: [] }
  const opened = current.items.find(
    (entry) =>
      !input.recheck &&
      entry.forTicket &&
      entry.state === 'building' &&
      (!input.ticket || input.ticket === entry.ticket)
  )
  if (opened) {
    const item: WorkItem = { ...opened, title: input.title }
    delete item.forTicket
    return {
      work: {
        ...current,
        items: current.items.map((entry) => (entry.id === item.id ? item : entry))
      },
      item
    }
  }
  const item: WorkItem = {
    id: `W${current.items.length + 1}`,
    title: input.title,
    ...(input.ticket ? { ticket: input.ticket } : {}),
    state: 'building',
    steps: stepsOf(input.recheck ? [RECHECK_STEP] : flow.skills),
    ...(input.recheck ? { recheck: input.recheck } : {}),
    fixes: 'none',
    counts: { found: 0, outside: 0, applied: 0, rejected: 0 },
    nudges: 0
  }
  // The new item takes over the changes noted while none was open.
  return { work: { ...current, items: [...current.items, item], unchecked: [] }, item }
}

function stepsOf(skills: readonly string[]): WorkItem['steps'] {
  return skills.map((skill) => ({ skill, status: 'waiting', findings: 0 }))
}

// The earlier remarks the builder fixed, to be ruled on again by a checker that sees only the changes
// made since the earlier item's checks came in.
export function recheckOf(source: WorkItem, checks: ItemChecks): WorkRecheck {
  if (!source.checkedAt) throw new Error(tEnglish('work.recheck.notChecked', { item: source.id }))
  const remarks = appliedRemarks(checks)
  if (!remarks.length) throw new Error(tEnglish('work.recheck.nothing', { item: source.id }))
  return { commit: source.checkedAt, remarks }
}

// Only a flow whose checkers see the changes apart, not a document, can re-check fixes.
export function canRecheck(flow: SessionSkillFlow): boolean {
  return !!flow.fresh && !flow.fresh.document
}

export function recheckInput(
  input: { title: string; ticket?: string },
  recheck: WorkRecheck
): { title: string; ticket?: string; recheck: WorkRecheck } {
  const title = tEnglish(recheck.merge ? 'work.recheck.resolutionTitle' : 'work.recheck.title', {
    title: input.title
  })
  return { ...input, title, recheck }
}

// The commit the last checked item of the session was at when its last check came in.
export function lastChecked(work: SessionWork | undefined): WorkItem | undefined {
  return work?.items.findLast(({ checkedAt }) => checkedAt)
}

export function appliedRemarks(checks: ItemChecks): WorkRecheck['remarks'] {
  return allFindings(checks).flatMap(({ id, where, finding, severity, scope }) =>
    scope === 'item' && checks.decisions[id]?.outcome === 'applied'
      ? [{ id, where, finding, severity }]
      : []
  )
}

// A session made for a ticket starts with an item for it, so the task has its work item before the
// builder speaks. The builder's first start_work for that ticket, or for none, takes this item.
export function ticketWork(
  chain: string,
  flow: SessionSkillFlow,
  ticket: { id: string; title: string }
): SessionWork {
  const { work, item } = startWork(undefined, chain, flow, {
    title: ticket.title,
    ticket: ticket.id
  })
  return { ...work, items: [{ ...item, forTicket: true }] }
}

export function findItem(work: SessionWork | undefined, id: string): WorkItem {
  const item = work?.items.find((entry) => entry.id === id)
  if (item) return item
  const ids = work?.items.map((entry) => entry.id) ?? []
  throw new LocalizedError('work.unknownItem', {
    item: id,
    items: ids.length ? ids.join(', ') : tEnglish('work.noItems')
  })
}

// Only the move out of building counts: saying built again is no report, so it leaves nudges be.
// Work that changes only tests is checked by the tests-only step in place of the flow's skills; a
// re-check keeps its own step.
export function markBuilt(item: WorkItem, checks: ItemChecks, testsOnly = false): WorkItem {
  if (item.state !== 'building') return item
  const steps = testsOnly && !item.recheck ? stepsOf([TESTS_ONLY_STEP]) : item.steps
  return settle({ ...item, state: 'checking', steps }, checks)
}

// others: the checks of the session's other items, whose decided remarks a repeat takes over.
export function reportCheck(
  item: WorkItem,
  checks: ItemChecks,
  input: {
    step: string
    fresh: boolean
    findings: z.output<typeof findingSchema>[]
    earlier?: z.output<typeof verdictSchema>[]
  },
  others: ItemChecks[]
): { item: WorkItem; checks: ItemChecks; findings: Finding[] } {
  assertStep(item, input.step)
  const verdicts = earlierVerdicts(item, input.earlier)
  let next = checks.nextFinding
  const findings = [...verdicts.notFixed, ...input.findings].map((finding) => ({
    id: `F${next++}`,
    ...finding
  }))
  const replaced = new Set(checks.reports[input.step]?.findings.map(({ id }) => id))
  const inherited = inheritedDecisions(findings, checks, replaced, others)
  const updated: ItemChecks = {
    ...checks,
    reports: {
      ...checks.reports,
      [input.step]: {
        fresh: input.fresh,
        findings,
        ...(verdicts.confirmed === undefined ? {} : { confirmed: verdicts.confirmed })
      }
    },
    decisions: {
      ...Object.fromEntries(Object.entries(checks.decisions).filter(([id]) => !replaced.has(id))),
      ...inherited.decisions
    },
    ...(checks.moved ? { moved: checks.moved.map((id) => inherited.renamed.get(id) ?? id) } : {}),
    nextFinding: next
  }
  return { item: settle(item, updated), checks: updated, findings }
}

// The check could not do its job: the item is stuck with the reason, and the step stays waiting.
export function stopCheck(item: WorkItem, step: string, reason: string): WorkItem {
  assertStep(item, step)
  return stuck(
    item,
    t('work.checker.couldNotRun', { skill: stepName(step), reason }),
    'check-could-not-run'
  )
}

export function stuck(item: WorkItem, reason: string, kind: StopKind): WorkItem {
  return item.state === 'checking'
    ? { ...item, state: 'stuck', stuckReason: reason, stuckKind: kind }
    : item
}

// A re-check rules on every earlier remark. One not confirmed fixed comes back as a remark of the
// item, worded apart from the earlier one so the earlier decision is never taken over for it.
function earlierVerdicts(
  item: WorkItem,
  earlier: z.output<typeof verdictSchema>[] = []
): { notFixed: z.output<typeof findingSchema>[]; confirmed?: number } {
  if (!item.recheck) {
    if (earlier.length) throw new Error(tEnglish('work.recheck.notARecheck', { item: item.id }))
    return { notFixed: [] }
  }
  const asked = item.recheck.remarks
  const ruled = new Map(earlier.map(({ id, fixed }) => [id, fixed]))
  if (
    ruled.size !== earlier.length ||
    ruled.size !== asked.length ||
    asked.some(({ id }) => !ruled.has(id))
  )
    throw new Error(
      tEnglish('work.recheck.verdicts', {
        ids: asked.map(({ id }) => id).join(', '),
        item: item.id
      })
    )
  return {
    confirmed: asked.filter(({ id }) => ruled.get(id)).length,
    notFixed: asked
      .filter(({ id }) => !ruled.get(id))
      .map(({ where, finding, severity }) => ({
        where,
        finding: shorten(tEnglish('work.recheck.notFixed', { finding }), MAX_TEXT),
        severity,
        scope: 'item' as const
      }))
  }
}

export function reportFixes(
  item: WorkItem,
  checks: ItemChecks,
  decisions: z.output<typeof decisionSchema>[]
): { item: WorkItem; checks: ItemChecks } {
  assertBuilt(item)
  const unreported = item.steps.filter(({ skill }) => !checks.reports[skill])
  if (unreported.length)
    throw new Error(
      tEnglish('work.checksLeft', {
        item: item.id,
        steps: unreported.map(({ skill }) => skill).join(', ')
      })
    )
  const known = new Set(allFindings(checks).map(({ id }) => id))
  const unknown = [...new Set(decisions.map(({ finding }) => finding))].filter(
    (id) => !known.has(id)
  )
  if (unknown.length)
    throw new Error(tEnglish('work.unknownFindings', { item: item.id, ids: unknown.join(', ') }))
  const updated: ItemChecks = {
    ...checks,
    decisions: {
      ...checks.decisions,
      ...Object.fromEntries(decisions.map(({ finding, ...decision }) => [finding, decision]))
    }
  }
  return { item: settle(item, updated), checks: updated }
}

// The author skipped a step no report came for. The skip is kept as a report in the checks file,
// since settle rebuilds the steps from the reports.
export function skipStep(
  item: WorkItem,
  checks: ItemChecks,
  step: string
): { item: WorkItem; checks: ItemChecks } {
  assertAuthorStep(item, step)
  if (checks.reports[step]?.skipped)
    throw new Error(t('work.skip.skipped', { step: stepName(step) }))
  if (checks.reports[step]) throw new Error(t('work.skip.reported', { step: stepName(step) }))
  const updated: ItemChecks = {
    ...checks,
    reports: { ...checks.reports, [step]: { fresh: false, findings: [], skipped: true } }
  }
  return { item: settle(reopened(item), updated), checks: updated }
}

export function unskipStep(
  item: WorkItem,
  checks: ItemChecks,
  step: string
): { item: WorkItem; checks: ItemChecks } {
  assertAuthorStep(item, step)
  if (!checks.reports[step]?.skipped)
    throw new Error(t('work.skip.notSkipped', { step: stepName(step) }))
  const reports = { ...checks.reports }
  delete reports[step]
  const updated: ItemChecks = { ...checks, reports }
  return { item: settle(reopened(item), updated), checks: updated }
}

// The author runs again a step no report came for: the item carries on checking with it waiting.
export function runAgain(item: WorkItem, checks: ItemChecks, step: string): WorkItem {
  assertAuthorStep(item, step)
  if (item.state === 'done') throw new Error(t('work.runAgain.done', { item: item.id }))
  if (checks.reports[step]) throw new Error(t('work.runAgain.notWaiting', { step: stepName(step) }))
  return reopened(item)
}

// The author closed the item with the findings it has so far: it counts as done, though not in the
// skill totals, and reports that still come in are kept without opening it again.
export function closeItem(item: WorkItem): WorkItem {
  assertAuthorBuilt(item)
  if (item.state === 'done') throw new Error(t('work.close.done', { item: item.id }))
  return { ...reopened(item), state: 'done', closed: true }
}

export function reopenItem(item: WorkItem, checks: ItemChecks): WorkItem {
  if (!item.closed) throw new Error(t('work.close.notClosed', { item: item.id }))
  const next = reopened(item)
  delete next.closed
  return settle(next, checks)
}

// An item counts in the skill totals only once every check of it ran: never while the author has
// closed it or skipped one of its steps, since both can be undone and the checks finished.
export function countable(item: Pick<WorkItem, 'state' | 'closed' | 'steps'>): boolean {
  return (
    item.state === 'done' && !item.closed && !item.steps.some(({ status }) => status === 'skipped')
  )
}

// The item carries on checking: what stopped it, and the nudges since, are dropped.
export function reopened(item: WorkItem): WorkItem {
  const next: WorkItem = { ...item, state: 'checking', nudges: 0 }
  delete next.dismissed
  delete next.stuckReason
  delete next.stuckKind
  return next
}

// The user has seen what needs a look on the item: its declined blockers, or its stuck state.
export function dismissLook(
  item: WorkItem,
  checks: ItemChecks
): { item: WorkItem; checks: ItemChecks } {
  const decisions = Object.fromEntries(
    Object.entries(checks.decisions).map(([id, decision]) => [
      id,
      isImportantDeclined(checks, id) ? { ...decision, dismissed: true as const } : decision
    ])
  )
  const updated: ItemChecks = { ...checks, decisions }
  return {
    item: recount({ ...item, ...(item.state === 'stuck' ? { dismissed: true } : {}) }, updated),
    checks: updated
  }
}

// Fix it anyway: the user acted on one declined remark. The agent's new decision for it replaces
// the old one, which brings the remark back if it is declined again.
export function dismissRemark(
  item: WorkItem,
  checks: ItemChecks,
  finding: string
): { item: WorkItem; checks: ItemChecks } {
  const decision = checks.decisions[finding]
  if (decision?.outcome !== 'rejected') throw new Error(t('work.notDeclined', { finding }))
  const updated: ItemChecks = {
    ...checks,
    decisions: { ...checks.decisions, [finding]: { ...decision, dismissed: true } }
  }
  return { item: recount(item, updated), checks: updated }
}

// Fix it anyway also names the declined count to move to fixed: once per remark, and only on a counted item.
export function fixRemarkAnyway(
  item: WorkItem,
  checks: ItemChecks,
  finding: string
): { item: WorkItem; checks: ItemChecks; move?: { day: string; skill: string } } {
  const dismissed = dismissRemark(item, checks, finding)
  const skill = remarksOf(checks, item).find((step) =>
    step.remarks.some(({ id }) => id === finding)
  )?.skill
  if (
    !checks.counted ||
    !skill ||
    checks.moved?.includes(finding) ||
    !countedDecision(checks, finding)
  )
    return dismissed
  return {
    item: dismissed.item,
    checks: { ...dismissed.checks, moved: [...(checks.moved ?? []), finding] },
    move: { day: checks.counted, skill }
  }
}

// Each reported step's remarks in plain terms: fixed or declined, never severity or location.
export function remarksOf(checks: ItemChecks, item: Pick<WorkItem, 'steps'>): WorkStepChecks[] {
  return item.steps.flatMap(({ skill }) => {
    const report = checks.reports[skill]
    if (!report) return []
    return [
      {
        skill,
        ...(report.confirmed === undefined ? {} : { confirmed: report.confirmed }),
        remarks: report.findings.map(({ id, finding, severity, scope }) => {
          const decision = checks.decisions[id]
          return {
            id,
            text: finding,
            important: severity === 'blocker',
            outside: scope === 'repo',
            outcome: decision ? (decision.outcome === 'applied' ? 'fixed' : 'declined') : null,
            ...(decision?.reason ? { reason: decision.reason } : {}),
            dismissed: decision?.dismissed === true
          } as const
        })
      }
    ]
  })
}

// The fix step is a step left only once it has findings waiting for a decision.
export function fixesLeft(item: WorkItem): string[] {
  return item.fixes === 'waiting' ? [tEnglish('skillFlows.fixesStep')] : []
}

export function stepsLeft(item: WorkItem): string[] {
  return [
    ...item.steps.filter(({ status }) => status === 'waiting').map(({ skill }) => skill),
    ...fixesLeft(item)
  ]
}

export function isOpen(item: WorkItem): boolean {
  return item.state === 'building' || item.state === 'checking'
}

export function itemStatus(
  item: WorkItem,
  checks: ItemChecks
): Pick<WorkItem, 'id' | 'title' | 'ticket' | 'state' | 'steps' | 'fixes' | 'counts'> & {
  stepsLeft: string[]
  undecided: Pick<Finding, 'id' | 'where' | 'finding' | 'severity'>[]
} {
  const { id, title, ticket, state, steps, fixes, counts } = item
  return {
    id,
    title,
    ...(ticket ? { ticket } : {}),
    state,
    steps,
    fixes,
    counts,
    stepsLeft: stepsLeft(item),
    undecided: undecided(checks).map(({ id, where, finding, severity }) => ({
      id,
      where,
      finding,
      severity
    }))
  }
}

function assertBuilt(item: WorkItem): void {
  if (item.state === 'building') throw new Error(tEnglish('work.notBuilt', { item: item.id }))
}

// The author's own actions refuse in the author's language; an agent never calls them.
function assertAuthorBuilt(item: WorkItem): void {
  if (item.state === 'building') throw new Error(t('work.skip.building', { item: item.id }))
}

function assertAuthorStep(item: WorkItem, step: string): void {
  assertAuthorBuilt(item)
  assertStep(item, step)
}

function assertStep(item: WorkItem, step: string): void {
  assertBuilt(item)
  if (!item.steps.some(({ skill }) => skill === step))
    throw new Error(
      tEnglish('work.unknownStep', {
        step,
        item: item.id,
        steps: item.steps.map(({ skill }) => skill).join(', ')
      })
    )
}

function allFindings(checks: ItemChecks): Finding[] {
  return Object.values(checks.reports).flatMap(({ findings }) => findings)
}

// A remark repeats when the checks name it at the same place in the same words; nothing looser,
// so a new remark never hides behind an old decision. A repeat of a remark in the report it replaces
// takes that decision over, renamed to the new id; a repeat of any other decided remark gets a
// carried copy.
function inheritedDecisions(
  findings: Finding[],
  checks: ItemChecks,
  replaced: Set<string>,
  others: ItemChecks[]
): { decisions: Record<string, Decision>; renamed: Map<string, string> } {
  const decided = [
    { source: checks, own: true },
    ...others.map((source) => ({ source, own: false }))
  ].flatMap(({ source, own }) =>
    allFindings(source).flatMap((found) =>
      Object.hasOwn(source.decisions, found.id)
        ? [{ found, decision: source.decisions[found.id], own }]
        : []
    )
  )
  const repeats = (found: Finding, finding: Finding): boolean =>
    found.where === finding.where && found.finding === finding.finding
  const renamed = new Map<string, string>()
  const decisions = Object.fromEntries(
    findings.flatMap((finding) => {
      const replacing = decided.find(
        ({ found, own }) =>
          own && replaced.has(found.id) && !renamed.has(found.id) && repeats(found, finding)
      )
      if (replacing) {
        renamed.set(replacing.found.id, finding.id)
        return [[finding.id, replacing.decision]]
      }
      const earlier = decided.find(({ found }) => repeats(found, finding))
      if (!earlier) return []
      const carried: Decision = { ...earlier.decision, carried: true }
      delete carried.dismissed
      return [[finding.id, carried]]
    })
  )
  return { decisions, renamed }
}

// The decision a finding counts with: a carried one is counted on the remark it was copied from.
export function countedDecision(checks: ItemChecks, id: string): Decision | undefined {
  const decision = Object.hasOwn(checks.decisions, id) ? checks.decisions[id] : undefined
  return decision?.carried ? undefined : decision
}

function isImportantDeclined(checks: ItemChecks, id: string): boolean {
  const decision = countedDecision(checks, id)
  return (
    decision?.outcome === 'rejected' &&
    !decision.dismissed &&
    allFindings(checks).some((found) => found.id === id && found.severity === 'blocker')
  )
}

// importantDeclined is kept only while it is above zero, so an item with nothing to look at is unchanged.
function recount(item: WorkItem, checks: ItemChecks): WorkItem {
  const count = Object.keys(checks.decisions).filter((id) => isImportantDeclined(checks, id)).length
  const next = { ...item }
  if (count > 0) next.importantDeclined = count
  else delete next.importantDeclined
  return next
}

function undecided(checks: ItemChecks): Finding[] {
  return allFindings(checks).filter(
    ({ id, scope }) => scope === 'item' && !Object.hasOwn(checks.decisions, id)
  )
}

// Recomputes what a report changes; every accepted report is progress, so the nudge count resets.
function settle(item: WorkItem, checks: ItemChecks): WorkItem {
  const steps = item.steps.map(({ skill }) => {
    const report = checks.reports[skill]
    if (!report) return { skill, status: 'waiting' as const, findings: 0 }
    const status: WorkItem['steps'][number]['status'] = report.skipped
      ? 'skipped'
      : report.fresh
        ? 'passed'
        : 'self-check'
    return { skill, status, findings: report.findings.length }
  })
  const findings = allFindings(checks)
  const inItem = findings.filter(({ scope }) => scope === 'item')
  const counted = findings.flatMap(({ id }) => countedDecision(checks, id) ?? [])
  const fixes = inItem.length === 0 ? 'none' : undecided(checks).length === 0 ? 'passed' : 'waiting'
  const complete = steps.every(({ status }) => status !== 'waiting') && fixes !== 'waiting'
  const open = { ...item }
  delete open.dismissed
  delete open.stuckReason
  delete open.stuckKind
  return recount(
    {
      ...open,
      steps,
      fixes,
      counts: {
        found: findings.length,
        outside: findings.length - inItem.length,
        applied: counted.filter(({ outcome }) => outcome === 'applied').length,
        rejected: counted.filter(({ outcome }) => outcome === 'rejected').length
      },
      state: item.state === 'building' ? 'building' : complete || item.closed ? 'done' : 'checking',
      nudges: 0
    },
    checks
  )
}
