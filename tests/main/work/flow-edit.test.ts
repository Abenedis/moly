import { describe, expect, it } from 'vitest'
import type { SessionWork, WorkItem } from '../../../src/shared/types'
import { describeFlowChange, editFlow } from '../../../src/main/work/flow-edit'
import { startWork } from '../../../src/main/work/work-items'

const FLOW = {
  name: 'Build flow',
  skills: ['lean-audit', 'lean-review', 'clarity-review']
}

function itemOf(id: string, state: WorkItem['state']): WorkItem {
  return {
    id,
    title: id,
    state,
    steps: FLOW.skills.map((skill) => ({ skill, status: 'waiting', findings: 0 })),
    fixes: 'none',
    counts: { found: 0, outside: 0, applied: 0, rejected: 0 },
    nudges: 0
  }
}

const work: SessionWork = {
  chain: 'flow',
  unchecked: [],
  items: [itemOf('W1', 'checking'), itemOf('W2', 'building'), itemOf('W3', 'done')]
}

describe('which items take the new steps', () => {
  const next = ['lean-review', 'clarity-review', 'security-review']
  const edit = editFlow(FLOW, work, next)

  it('gives the new steps to an item still being built', () => {
    expect(edit.work?.items[1].steps.map(({ skill }) => skill)).toEqual(next)
    expect(edit.work?.items[1].steps.every(({ status }) => status === 'waiting')).toBe(true)
  })

  it('keeps a single re-check step while reordering the other item still being built', () => {
    const flow = { name: 'Build flow', skills: ['review', 'audit'], fresh: {} }
    const recheck = startWork(undefined, 'flow', flow, {
      title: 'Re-check fixes',
      recheck: {
        commit: 'abc',
        remarks: [{ id: 'F1', where: 'search.ts:1', finding: 'Empty query', severity: 'major' }]
      }
    })
    const { work: pending } = startWork(recheck.work, 'flow', flow, { title: 'Add filters' })
    const reordered = ['audit', 'review']
    const edited = editFlow(flow, pending, reordered)

    expect(edited.work?.items[0].steps.map(({ skill }) => skill)).toEqual(['recheck'])
    expect(edited.work?.items[1].steps.map(({ skill }) => skill)).toEqual(reordered)
  })

  it('keeps the steps of an item already being checked, stuck or done', () => {
    expect(edit.work?.items[0]).toBe(work.items[0])
    expect(edit.work?.items[2]).toBe(work.items[2])
  })

  it('replaces the flow skills and keeps its name', () => {
    expect(edit.flow).toEqual({ name: 'Build flow', skills: next })
  })

  it('leaves a session without work items without work', () => {
    expect(editFlow(FLOW, undefined, next).work).toBeUndefined()
  })
})

describe('the change line', () => {
  it('names what was added after which skill, and what was removed', () => {
    expect(
      describeFlowChange(FLOW.skills, ['lean-review', 'clarity-review', 'security-review'])
    ).toBe('security-review added after clarity-review; lean-audit removed')
  })

  it('names a skill added first', () => {
    expect(describeFlowChange(['a'], ['b', 'a'])).toBe('b added first')
  })

  it('notes a new order', () => {
    expect(describeFlowChange(['a', 'b'], ['b', 'a'])).toBe('order changed')
  })

  it('is empty when nothing changed', () => {
    expect(describeFlowChange(['a', 'b'], ['a', 'b'])).toBe('')
  })

  it('carries the new steps to the agent and never mentions accounts, switches or limits', () => {
    const line = editFlow(FLOW, work, ['lean-review', 'security-review']).line
    expect(line).toBe(
      'The skill flow for this session changed: security-review added after lean-review; lean-audit and clarity-review removed. Steps now: lean-review, security-review, fixes. Work items whose checks have started keep their steps.'
    )
    expect(line).not.toMatch(/account|switch|limit/i)
  })

  it('has no line when the skills did not change', () => {
    expect(editFlow(FLOW, work, FLOW.skills).line).toBeNull()
  })
})

describe('refusing a bad flow', () => {
  it('refuses an empty list and a repeated skill', () => {
    expect(() => editFlow(FLOW, work, [])).toThrow('at least one skill')
    expect(() => editFlow(FLOW, work, ['a', 'a'])).toThrow('at least one skill')
  })
})
