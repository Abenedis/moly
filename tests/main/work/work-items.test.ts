import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { changeItem } from '../../../src/main/work/save-item'
import type { Stats } from '../../../src/main/work/stats'
import {
  closeItem,
  dismissLook,
  dismissRemark,
  emptyChecks,
  findItem,
  itemStatus,
  markBuilt,
  MAX_FINDINGS,
  MAX_TEXT,
  recheckOf,
  reportCheck,
  remarksOf,
  reopenItem,
  reportFixes,
  skipStep,
  startWork,
  stepsLeft,
  ticketWork,
  workInput,
  type Finding,
  unskipStep,
  type ItemChecks
} from '../../../src/main/work/work-items'
import type { WorkItem } from '../../../src/shared/types'
import { TESTS_ONLY_STEP } from '../../../src/shared/work-step'

const FLOW = { name: 'Build', skills: ['review', 'audit'] }
const TICKET = { id: 'ENG-7', title: 'Ticket title' }
const finding = (scope: 'item' | 'repo' = 'item'): Omit<Finding, 'id'> => ({
  where: 'src/a.ts:1',
  finding: 'Missing check',
  severity: 'major',
  scope
})

function built(): { item: WorkItem; checks: ItemChecks } {
  const { item } = startWork(undefined, 'root', FLOW, { title: 'Add a dark theme' })
  const checks = emptyChecks()
  return { item: markBuilt(item, checks), checks }
}

describe('work items', () => {
  it('numbers items per chain and starts them building with every step waiting', () => {
    const first = startWork(undefined, 'root', FLOW, { title: 'One', ticket: 'ENG-20' })
    const second = startWork(first.work, 'other', FLOW, { title: 'Two' })
    expect(second.work.chain).toBe('root')
    expect(second.work.items.map(({ id, state }) => [id, state])).toEqual([
      ['W1', 'building'],
      ['W2', 'building']
    ])
    expect(first.item).toMatchObject({
      ticket: 'ENG-20',
      fixes: 'none',
      nudges: 0,
      steps: [
        { skill: 'review', status: 'waiting', findings: 0 },
        { skill: 'audit', status: 'waiting', findings: 0 }
      ]
    })
    expect(stepsLeft(second.item)).toEqual(['review', 'audit'])
  })

  it("gives the builder's first start_work the item a ticket session opened, under its title", () => {
    const work = ticketWork('root', FLOW, TICKET)
    const { work: taken, item } = startWork(work, 'root', FLOW, { title: 'Task title' })
    expect(taken.items).toEqual([item])
    expect(item).toEqual({ ...work.items[0], title: 'Task title', forTicket: undefined })
    expect(item).not.toHaveProperty('forTicket')
  })

  it("opens a new item when start_work names a ticket other than the session's", () => {
    const work = ticketWork('root', FLOW, TICKET)
    const { work: next, item } = startWork(work, 'root', FLOW, { title: 'X', ticket: 'ENG-8' })
    expect(item).toMatchObject({ id: 'W2', ticket: 'ENG-8' })
    expect(next.items[0]).toEqual(work.items[0])
    expect(startWork(work, 'root', FLOW, { title: 'X', ticket: 'ENG-7' }).item.id).toBe('W1')
  })

  it("opens a new item once the ticket's item is taken or built", () => {
    const taken = startWork(ticketWork('root', FLOW, TICKET), 'root', FLOW, { title: 'A' }).work
    expect(startWork(taken, 'root', FLOW, { title: 'B' }).item.id).toBe('W2')
    const work = ticketWork('root', FLOW, TICKET)
    const built = { ...work, items: [markBuilt(work.items[0], emptyChecks())] }
    expect(startWork(built, 'root', FLOW, { title: 'B' }).item.id).toBe('W2')
  })

  it('names the known items when an id is unknown', () => {
    const { work } = startWork(undefined, 'root', FLOW, { title: 'One' })
    expect(() => findItem(work, 'W9')).toThrow('There is no work item W9. Work items: W1.')
    expect(() => findItem(undefined, 'W1')).toThrow('Work items: none.')
  })

  it('moves to checking when built, and straight to done with no steps', () => {
    expect(built().item.state).toBe('checking')
    const { item } = startWork(undefined, 'root', { name: 'Empty', skills: [] }, { title: 'X' })
    expect(markBuilt(item, emptyChecks()).state).toBe('done')
  })

  it('refuses checks and fixes while the item is being built', () => {
    const { item } = startWork(undefined, 'root', FLOW, { title: 'X' })
    expect(() =>
      reportCheck(item, emptyChecks(), { step: 'review', fresh: true, findings: [] }, [])
    ).toThrow('W1 is still being built. Call work_built')
    expect(() =>
      reportFixes(item, emptyChecks(), [{ finding: 'F1', outcome: 'applied', change: 'x' }])
    ).toThrow('W1 is still being built')
  })

  it('refuses a step that is not in the flow, naming the steps', () => {
    const { item, checks } = built()
    expect(() =>
      reportCheck(item, checks, { step: 'lint', fresh: true, findings: [] }, [])
    ).toThrow('lint is not a step of W1. Its steps: review, audit.')
  })

  it('takes an empty report as a passed step and marks a stale-context check as a self-check', () => {
    const { item, checks } = built()
    const first = reportCheck(item, checks, { step: 'review', fresh: true, findings: [] }, [])
    const second = reportCheck(
      first.item,
      first.checks,
      {
        step: 'audit',
        fresh: false,
        findings: []
      },
      []
    )
    expect(second.item.steps.map(({ status }) => status)).toEqual(['passed', 'self-check'])
    expect(second.item).toMatchObject({ state: 'done', fixes: 'none' })
  })

  it('gives every finding an id and replaces a re-reported step, dropping its decisions', () => {
    let { item, checks } = built()
    const first = reportCheck(
      item,
      checks,
      {
        step: 'review',
        fresh: true,
        findings: [finding(), finding('repo')]
      },
      []
    )
    expect(first.findings.map(({ id }) => id)).toEqual(['F1', 'F2'])
    ;({ item, checks } = reportCheck(
      first.item,
      first.checks,
      {
        step: 'audit',
        fresh: true,
        findings: []
      },
      []
    ))
    ;({ item, checks } = reportFixes(item, checks, [
      { finding: 'F1', outcome: 'applied', change: 'Added the check' }
    ]))
    expect(item.state).toBe('done')
    const again = reportCheck(
      item,
      checks,
      {
        step: 'review',
        fresh: true,
        findings: [{ ...finding(), finding: 'Another check missing' }]
      },
      []
    )
    expect(again.findings.map(({ id }) => id)).toEqual(['F3'])
    expect(again.checks.decisions).toEqual({})
    expect(again.item).toMatchObject({
      state: 'checking',
      fixes: 'waiting',
      counts: { found: 1, outside: 0, applied: 0, rejected: 0 }
    })
  })

  it('refuses fixes while a check is unreported and for unknown finding ids', () => {
    const { item, checks } = built()
    const reviewed = reportCheck(
      item,
      checks,
      {
        step: 'review',
        fresh: true,
        findings: [finding()]
      },
      []
    )
    expect(() =>
      reportFixes(reviewed.item, reviewed.checks, [
        { finding: 'F1', outcome: 'applied', change: 'x' }
      ])
    ).toThrow('Report every check of W1 before its fixes. Not reported yet: audit.')
    const audited = reportCheck(
      reviewed.item,
      reviewed.checks,
      {
        step: 'audit',
        fresh: true,
        findings: []
      },
      []
    )
    expect(() =>
      reportFixes(audited.item, audited.checks, [
        { finding: 'F1', outcome: 'applied', change: 'x' },
        { finding: 'F7', outcome: 'rejected', reason: 'y' }
      ])
    ).toThrow('W1 has no findings F7.')
  })

  it('passes the fix step once every item finding has a decision; repo findings need none', () => {
    let { item, checks } = built()
    ;({ item, checks } = reportCheck(
      item,
      checks,
      {
        step: 'review',
        fresh: true,
        findings: [finding(), finding(), finding('repo')]
      },
      []
    ))
    ;({ item, checks } = reportCheck(
      item,
      checks,
      { step: 'audit', fresh: true, findings: [] },
      []
    ))
    expect(stepsLeft(item)).toEqual(['fixes'])
    ;({ item, checks } = reportFixes(item, checks, [
      { finding: 'F1', outcome: 'applied', change: 'Added it' }
    ]))
    expect(item).toMatchObject({ state: 'checking', fixes: 'waiting' })
    expect(itemStatus(item, checks).undecided.map(({ id }) => id)).toEqual(['F2'])
    ;({ item } = reportFixes(item, checks, [
      { finding: 'F2', outcome: 'rejected', reason: 'Covered by the caller' }
    ]))
    expect(item).toMatchObject({
      state: 'done',
      fixes: 'passed',
      counts: { found: 3, outside: 1, applied: 1, rejected: 1 }
    })
  })

  it('lets a later decision replace an earlier one', () => {
    let { item, checks } = built()
    ;({ item, checks } = reportCheck(
      item,
      checks,
      {
        step: 'review',
        fresh: true,
        findings: [finding()]
      },
      []
    ))
    ;({ item, checks } = reportCheck(
      item,
      checks,
      { step: 'audit', fresh: true, findings: [] },
      []
    ))
    ;({ item, checks } = reportFixes(item, checks, [
      { finding: 'F1', outcome: 'rejected', reason: 'Not needed' }
    ]))
    ;({ item, checks } = reportFixes(item, checks, [
      { finding: 'F1', outcome: 'applied', change: 'Fixed after all' }
    ]))
    expect(item.counts).toEqual({ found: 1, outside: 0, applied: 1, rejected: 0 })
    expect(checks.decisions['F1']).toEqual({ outcome: 'applied', change: 'Fixed after all' })
  })

  it('a remark repeated in a re-reported step keeps its decision, its count and its move to fixed', () => {
    let { item, checks } = built()
    ;({ item, checks } = reportCheck(
      item,
      checks,
      {
        step: 'review',
        fresh: true,
        findings: [finding()]
      },
      []
    ))
    ;({ item, checks } = reportCheck(
      item,
      checks,
      { step: 'audit', fresh: true, findings: [] },
      []
    ))
    ;({ item, checks } = reportFixes(item, checks, [
      { finding: 'F1', outcome: 'applied', change: 'Added the check' }
    ]))
    const again = reportCheck(
      item,
      { ...checks, moved: ['F1'] },
      {
        step: 'review',
        fresh: true,
        findings: [finding(), { ...finding(), where: 'src/a.ts:2' }]
      },
      []
    )
    expect(again.checks.decisions).toEqual({
      F2: { outcome: 'applied', change: 'Added the check' }
    })
    expect(again.checks.moved).toEqual(['F2'])
    expect(itemStatus(again.item, again.checks).undecided.map(({ id }) => id)).toEqual(['F3'])
    expect(again.item.counts).toEqual({ found: 2, outside: 0, applied: 1, rejected: 0 })
  })

  it("a remark another item already decided is carried over and not counted twice: the night's case", () => {
    const decided = (title: string): { item: WorkItem; checks: ItemChecks } => {
      let { item, checks } = built()
      item = { ...item, title }
      ;({ item, checks } = reportCheck(
        item,
        checks,
        {
          step: 'review',
          fresh: true,
          findings: [finding(), { ...finding('item'), where: 'src/b.ts:4', severity: 'blocker' }]
        },
        []
      ))
      ;({ item, checks } = reportCheck(
        item,
        checks,
        { step: 'audit', fresh: true, findings: [] },
        []
      ))
      return reportFixes(item, checks, [
        { finding: 'F1', outcome: 'applied', change: 'Added the check' },
        { finding: 'F2', outcome: 'rejected', reason: 'Out of scope' }
      ])
    }
    const second = decided('Task title')
    expect(second.item).toMatchObject({ state: 'done', importantDeclined: 1 })
    let { item, checks } = built()
    ;({ item, checks } = reportCheck(
      item,
      checks,
      {
        step: 'review',
        fresh: true,
        findings: [
          finding(),
          { ...finding(), where: 'src/b.ts:4', severity: 'blocker' },
          { ...finding(), finding: 'Missing check on retry' }
        ]
      },
      [second.checks]
    ))
    ;({ item, checks } = reportCheck(
      item,
      checks,
      { step: 'audit', fresh: true, findings: [] },
      []
    ))
    expect(checks.decisions).toEqual({
      F1: { outcome: 'applied', change: 'Added the check', carried: true },
      F2: { outcome: 'rejected', reason: 'Out of scope', carried: true }
    })
    expect(itemStatus(item, checks).undecided.map(({ id }) => id)).toEqual(['F3'])
    expect(item).toMatchObject({
      fixes: 'waiting',
      counts: { found: 3, outside: 0, applied: 0, rejected: 0 }
    })
    expect(item.importantDeclined).toBeUndefined()
    ;({ item } = reportFixes(item, checks, [
      { finding: 'F3', outcome: 'applied', change: 'Retried' }
    ]))
    expect(item).toMatchObject({
      state: 'done',
      counts: { found: 3, outside: 0, applied: 1, rejected: 0 }
    })
  })

  it('resets the nudge count and leaves stuck on any accepted report', () => {
    const { item, checks } = built()
    const stuck: WorkItem = { ...item, state: 'stuck', nudges: 3 }
    const after = reportCheck(stuck, checks, { step: 'review', fresh: true, findings: [] }, [])
    expect(after.item).toMatchObject({ state: 'checking', nudges: 0 })
  })

  it('does not count saying built again as progress', () => {
    const { item, checks } = built()
    const nudged: WorkItem = { ...item, nudges: 2 }
    expect(markBuilt(nudged, checks)).toBe(nudged)
    const stuck: WorkItem = { ...item, state: 'stuck', nudges: 3 }
    expect(markBuilt(stuck, checks)).toBe(stuck)
  })
})

describe('a re-check of fixes', () => {
  function fixedItem(): { source: WorkItem; checks: ItemChecks } {
    const { item, checks } = built()
    const reported = reportCheck(
      item,
      checks,
      { step: 'review', fresh: true, findings: [finding(), { ...finding(), finding: 'Other' }] },
      []
    )
    const fixed = reportFixes(
      reported.item,
      reportCheck(reported.item, reported.checks, { step: 'audit', fresh: true, findings: [] }, [])
        .checks,
      [
        { finding: 'F1', outcome: 'applied', change: 'done' },
        { finding: 'F2', outcome: 'rejected', reason: 'fine' }
      ]
    )
    return { source: { ...fixed.item, checkedAt: 'abc' }, checks: fixed.checks }
  }

  function opened(): WorkItem {
    const { source, checks } = fixedItem()
    const { item } = startWork(undefined, 'root', FLOW, {
      title: 'Re-check',
      recheck: recheckOf(source, checks)
    })
    return markBuilt(item, emptyChecks())
  }

  it('holds the commit the earlier checks were over and only the fixed remarks, in one step', () => {
    const item = opened()
    expect(item.steps.map(({ skill }) => skill)).toEqual(['recheck'])
    expect(item.recheck).toEqual({
      commit: 'abc',
      remarks: [{ id: 'F1', where: 'src/a.ts:1', finding: 'Missing check', severity: 'major' }]
    })
  })

  it('cannot start before the earlier checks have a commit or without applied fixes', () => {
    const { source, checks } = fixedItem()
    expect(() => recheckOf({ ...source, checkedAt: undefined }, checks)).toThrow(
      /no recorded commit/
    )
    expect(() => recheckOf(source, { ...checks, decisions: {} })).toThrow(/no applied fixes/)
  })

  it('keeps how many earlier remarks were confirmed fixed with the report', () => {
    const item = opened()
    const { checks, item: done } = reportCheck(
      item,
      emptyChecks(),
      { step: 'recheck', fresh: true, findings: [], earlier: [{ id: 'F1', fixed: true }] },
      []
    )
    expect(checks.reports.recheck?.confirmed).toBe(1)
    expect(done.state).toBe('done')
    expect(remarksOf(checks, done)[0]?.confirmed).toBe(1)
  })

  it('sends a remark not confirmed fixed back to the builder like a new one, even after it was decided', () => {
    const { source, checks: earlierChecks } = fixedItem()
    const item = opened()
    const { item: after, findings } = reportCheck(
      item,
      emptyChecks(),
      { step: 'recheck', fresh: true, findings: [], earlier: [{ id: 'F1', fixed: false }] },
      [earlierChecks]
    )
    expect(source.id).toBe('W1')
    expect(findings).toEqual([
      expect.objectContaining({
        where: 'src/a.ts:1',
        finding: 'Not fixed yet: Missing check',
        scope: 'item'
      })
    ])
    expect(after.fixes).toBe('waiting')
    expect(after.state).toBe('checking')
  })

  it('needs a verdict for every earlier remark, and none on a full check', () => {
    const item = opened()
    const report = { step: 'recheck', fresh: true, findings: [] }
    expect(() => reportCheck(item, emptyChecks(), report, [])).toThrow(/exactly one verdict/)
    expect(() =>
      reportCheck(
        item,
        emptyChecks(),
        {
          ...report,
          earlier: [
            { id: 'F1', fixed: true },
            { id: 'F9', fixed: true }
          ]
        },
        []
      )
    ).toThrow(/exactly one verdict/)
    const { item: full, checks } = built()
    expect(() =>
      reportCheck(
        full,
        checks,
        { ...report, step: 'review', earlier: [{ id: 'F1', fixed: true }] },
        []
      )
    ).toThrow(/not a re-check/)
  })

  it.each([
    [true, true],
    [false, false],
    [true, false],
    [false, true]
  ])('rejects two verdicts for the same remark (%s then %s)', (first, second) => {
    const item = opened()
    const earlier = [first, second].map((fixed) => ({ id: 'F1', fixed }))
    const report = { step: 'recheck', fresh: true, findings: [], earlier }
    expect(() => reportCheck(item, emptyChecks(), report, [])).toThrow(/exactly one verdict/)
  })

  it('leaves a full check report as it was', () => {
    const { item, checks } = built()
    const { checks: after } = reportCheck(
      item,
      checks,
      { step: 'review', fresh: true, findings: [] },
      []
    )
    expect(after.reports.review).toEqual({ fresh: true, findings: [] })
  })
})

describe('a tests-only item', () => {
  const skills = (item: WorkItem): string[] => item.steps.map(({ skill }) => skill)

  it('is checked by one tests-only step in place of the skills once built, a re-check by its own', () => {
    const builtSteps = (input: Parameters<typeof startWork>[3]): string[] =>
      skills(markBuilt(startWork(undefined, 'root', FLOW, input).item, emptyChecks(), true))
    expect(builtSteps({ title: 'X' })).toEqual([TESTS_ONLY_STEP])
    expect(builtSteps({ title: 'X', recheck: { commit: 'abc', remarks: [] } })).toEqual(['recheck'])
  })

  it('turns the item opened for the ticket into a tests-only one', () => {
    const [opened] = ticketWork('root', FLOW, TICKET).items
    const item = markBuilt(opened, emptyChecks(), true)
    expect(item).toMatchObject({ id: 'W1', ticket: 'ENG-7', state: 'checking' })
    expect(skills(item)).toEqual([TESTS_ONLY_STEP])
  })

  it('keeps the skills of work that changes code', () => {
    const { item } = startWork(undefined, 'root', FLOW, { title: 'X' })
    expect(skills(markBuilt(item, emptyChecks()))).toEqual(FLOW.skills)
  })

  it('takes a report and decisions on that step like any other', () => {
    const { item } = startWork(undefined, 'root', FLOW, { title: 'X' })
    const reported = reportCheck(
      markBuilt(item, emptyChecks(), true),
      emptyChecks(),
      { step: TESTS_ONLY_STEP, fresh: true, findings: [finding()] },
      []
    )
    expect(itemStatus(reported.item, reported.checks)).toMatchObject({
      state: 'checking',
      stepsLeft: ['fixes'],
      undecided: [{ id: 'F1' }]
    })
    const fixed = reportFixes(reported.item, reported.checks, [
      { finding: 'F1', outcome: 'applied', change: 'Put the assertion back' }
    ])
    expect(fixed.item.state).toBe('done')
  })
})

describe('tool input limits', () => {
  const check = z.object(workInput.check)
  const fixes = z.object(workInput.fixes)

  it(`refuses more than ${MAX_FINDINGS} findings and texts over ${MAX_TEXT} characters, saying what to do`, () => {
    const many = check.safeParse({
      step: 'review',
      fresh: true,
      findings: Array.from({ length: MAX_FINDINGS + 1 }, () => finding())
    })
    expect(many.success).toBe(false)
    expect(z.prettifyError(many.error as z.ZodError)).toContain(
      'Report at most 50 findings at a time'
    )
    const long = check.safeParse({
      step: 'review',
      fresh: true,
      findings: [{ ...finding(), finding: 'x'.repeat(MAX_TEXT + 1) }]
    })
    expect(z.prettifyError(long.error as z.ZodError)).toContain(
      'Keep each text to at most 1000 characters'
    )
    expect(
      check.safeParse({
        item: 'W1',
        step: 'review',
        fresh: true,
        findings: Array.from({ length: MAX_FINDINGS }, () => ({
          ...finding(),
          finding: 'x'.repeat(MAX_TEXT)
        }))
      }).success
    ).toBe(true)
  })

  it('refuses an over-long id, step or ticket with the same message', () => {
    const start = z.object(workInput.start).safeParse({ title: 'x', ticket: 'T'.repeat(101) })
    expect(z.prettifyError(start.error as z.ZodError)).toContain(
      'Keep each text to at most 100 characters'
    )
    const step = check.safeParse({ item: 'W1', step: 's'.repeat(201), fresh: true, findings: [] })
    expect(z.prettifyError(step.error as z.ZodError)).toContain(
      'Keep each text to at most 200 characters'
    )
  })

  it('needs a change for an applied decision and a reason for a rejected one', () => {
    const applied = fixes.safeParse({
      decisions: [{ finding: 'F1', outcome: 'applied' }]
    })
    expect(z.prettifyError(applied.error as z.ZodError)).toContain(
      'An applied decision needs change'
    )
    const rejected = fixes.safeParse({
      decisions: [{ finding: 'F1', outcome: 'rejected', change: 'x' }]
    })
    expect(z.prettifyError(rejected.error as z.ZodError)).toContain(
      'A rejected decision needs reason'
    )
  })
})

describe('what needs a look', () => {
  const blocker = { ...finding(), severity: 'blocker' as const }
  const declined = (): { item: WorkItem; checks: ItemChecks } => {
    const { item, checks } = built()
    const reported = reportCheck(
      item,
      checks,
      {
        step: 'review',
        fresh: true,
        findings: [blocker, finding()]
      },
      []
    )
    const second = reportCheck(
      reported.item,
      reported.checks,
      {
        step: 'audit',
        fresh: true,
        findings: []
      },
      []
    )
    return reportFixes(second.item, second.checks, [
      { finding: 'F1', outcome: 'rejected', reason: 'Spaces are never deleted yet' },
      { finding: 'F2', outcome: 'rejected', reason: 'Not worth it' }
    ])
  }

  it('counts rejected blockers only, and leaves the field out when there are none', () => {
    expect(declined().item.importantDeclined).toBe(1)
    expect(built().item).not.toHaveProperty('importantDeclined')
  })

  it('dismissing clears the count and keeps the decisions', () => {
    const { item, checks } = declined()
    const dismissed = dismissLook(item, checks)
    expect(dismissed.item).not.toHaveProperty('importantDeclined')
    expect(dismissed.item.counts.rejected).toBe(2)
    expect(dismissed.item.nudges).toBe(item.nudges)
  })

  it('fixing a remark anyway dismisses only that remark, and a new decision shows it again', () => {
    const { item, checks } = declined()
    const fixed = dismissRemark(item, checks, 'F1')
    expect(fixed.item).not.toHaveProperty('importantDeclined')
    const again = reportFixes(fixed.item, fixed.checks, [
      { finding: 'F1', outcome: 'rejected', reason: 'Still not needed' }
    ])
    expect(again.item.importantDeclined).toBe(1)
    const applied = reportFixes(again.item, again.checks, [
      { finding: 'F1', outcome: 'applied', change: 'Checked the space' }
    ])
    expect(applied.item).not.toHaveProperty('importantDeclined')
  })

  it('refuses to dismiss a remark that was not declined', () => {
    const { item, checks } = built()
    expect(() => dismissRemark(item, checks, 'F1')).toThrow('F1 was not declined')
  })

  it('dismisses a stuck item until it makes progress', () => {
    const { item, checks } = built()
    const stuck: WorkItem = { ...item, state: 'stuck', nudges: 3 }
    const dismissed = dismissLook(stuck, checks)
    expect(dismissed.item.dismissed).toBe(true)
    const progressed = reportCheck(
      dismissed.item,
      checks,
      {
        step: 'review',
        fresh: true,
        findings: []
      },
      []
    )
    expect(progressed.item.state).toBe('checking')
    expect(progressed.item).not.toHaveProperty('dismissed')
  })

  it("lists each step's remarks with their outcome in plain terms", () => {
    const { item, checks } = declined()
    const afterRepo = reportCheck(
      item,
      checks,
      {
        step: 'audit',
        fresh: false,
        findings: [{ ...finding('repo'), where: 'src/b.ts:1' }]
      },
      []
    )
    expect(remarksOf(afterRepo.checks, item)).toEqual([
      {
        skill: 'review',
        remarks: [
          {
            id: 'F1',
            text: 'Missing check',
            important: true,
            outside: false,
            outcome: 'declined',
            reason: 'Spaces are never deleted yet',
            dismissed: false
          },
          {
            id: 'F2',
            text: 'Missing check',
            important: false,
            outside: false,
            outcome: 'declined',
            reason: 'Not worth it',
            dismissed: false
          }
        ]
      },
      {
        skill: 'audit',
        remarks: [
          {
            id: 'F3',
            text: 'Missing check',
            important: false,
            outside: true,
            outcome: null,
            dismissed: false
          }
        ]
      }
    ])
  })

  it('takes over the unchecked changes when a work item starts', () => {
    const { work } = startWork(
      { chain: 'root', items: [], unchecked: ['a.ts'], landed: true },
      'root',
      FLOW,
      {
        title: 'One'
      }
    )
    expect(work.unchecked).toEqual([])
    expect(work.landed).toBe(true)
  })
})

describe('skipping a step and closing an item', () => {
  it('keeps a skip as a report, so the fixes stop waiting on it and a later report survives it', () => {
    const { item, checks } = built()
    const reviewed = reportCheck(item, checks, { step: 'review', fresh: true, findings: [] }, [])
    const skipped = skipStep(reviewed.item, reviewed.checks, 'audit')
    expect(skipped.item.steps.map(({ status }) => status)).toEqual(['passed', 'skipped'])
    expect(skipped.item.state).toBe('done')
    expect(skipped.checks.reports.audit).toEqual({ fresh: false, findings: [], skipped: true })
    const again = reportCheck(
      skipped.item,
      skipped.checks,
      { step: 'review', fresh: true, findings: [finding()] },
      []
    )
    expect(again.item.steps[1].status).toBe('skipped')
    expect(() => reportFixes(again.item, again.checks, [])).not.toThrow(/checks left/i)
    const late = reportCheck(
      again.item,
      again.checks,
      { step: 'audit', fresh: true, findings: [] },
      []
    )
    expect(late.item.steps[1].status).toBe('passed')
  })

  it('takes a stuck item back to checking, and refuses a step that already reported', () => {
    const { item, checks } = built()
    const stuck: WorkItem = { ...item, state: 'stuck', stuckReason: 'gone', nudges: 2 }
    const skipped = skipStep(stuck, checks, 'review')
    expect(skipped.item).toMatchObject({ state: 'checking', nudges: 0 })
    expect(skipped.item).not.toHaveProperty('stuckReason')
    expect(() => skipStep(skipped.item, skipped.checks, 'review')).toThrow(/already skipped/)
    const reported = reportCheck(item, checks, { step: 'review', fresh: true, findings: [] }, [])
    expect(() => skipStep(reported.item, reported.checks, 'review')).toThrow(/already reported/)
  })

  it('refuses to skip or close an item still being built', () => {
    const { item } = startWork(undefined, 'root', FLOW, { title: 'Add a dark theme' })
    expect(() => skipStep(item, emptyChecks(), 'review')).toThrow(/still being built, so/)
    expect(() => closeItem(item)).toThrow(/still being built, so/)
  })

  it('undoes a skip back to waiting, and only a skip', () => {
    const { item, checks } = built()
    const skipped = skipStep(item, checks, 'review')
    const undone = unskipStep(skipped.item, skipped.checks, 'review')
    expect(undone.item.steps[0].status).toBe('waiting')
    expect(undone.checks.reports).toEqual({})
    expect(() => unskipStep(undone.item, undone.checks, 'review')).toThrow(/not skipped/)
  })

  it('closes an item as done with its findings, keeps it done on late reports, and reopens it', () => {
    const { item, checks } = built()
    const stuck: WorkItem = { ...item, state: 'stuck', stuckReason: 'gone' }
    const closed = closeItem(stuck)
    expect(closed).toMatchObject({ state: 'done', closed: true })
    expect(closed).not.toHaveProperty('stuckReason')
    expect(() => closeItem(closed)).toThrow(/already done/)
    const late = reportCheck(
      closed,
      checks,
      { step: 'review', fresh: true, findings: [finding()] },
      []
    )
    expect(late.item).toMatchObject({ state: 'done', closed: true, fixes: 'waiting' })
    const reopened = reopenItem(late.item, late.checks)
    expect(reopened.state).toBe('checking')
    expect(reopened).not.toHaveProperty('closed')
    expect(() => reopenItem(reopened, late.checks)).toThrow(/not closed/)
  })

  it('counts an item only once it is done with no skip and not closed, with every step', async () => {
    const { item, checks } = built()
    let current = closeItem(item)
    let file: { items: Record<string, ItemChecks> } = { items: { W1: checks } }
    let totals: Stats = { days: {} }
    const d = {
      store: { update: vi.fn() },
      checks: {
        update: async <T>(
          _chain: string,
          change: (held: typeof file) => { file: typeof file; result: T },
          saved: (result: T) => void
        ): Promise<T> => {
          const next = change(file)
          file = next.file
          saved(next.result)
          return next.result
        }
      },
      stats: {
        today: () => '2026-12-21',
        update: async (change: (held: Stats) => Stats): Promise<void> => {
          totals = change(totals)
        }
      }
    }
    const run = async (
      apply: (item: WorkItem, checks: ItemChecks) => { item: WorkItem; checks: ItemChecks }
    ): Promise<void> => {
      current = (
        await changeItem(
          d,
          'S',
          'root',
          () => ({ chain: 'root', items: [current], unchecked: [] }),
          'W1',
          apply
        )
      ).item
    }
    await run((open, held) =>
      reportCheck(open, held, { step: 'review', fresh: true, findings: [] }, [])
    )
    await run((open, held) => skipStep(open, held, 'audit'))
    expect(totals.days).toEqual({})
    expect(file.items.W1.counted).toBeUndefined()
    await run((open, held) => ({ item: reopenItem(open, held), checks: held }))
    expect(current.state).toBe('done')
    expect(totals.days).toEqual({})
    await run((open, held) => unskipStep(open, held, 'audit'))
    await run((open, held) =>
      reportCheck(open, held, { step: 'audit', fresh: true, findings: [] }, [])
    )
    expect(Object.keys(totals.days['2026-12-21'])).toEqual(['review', 'audit'])
  })
})
