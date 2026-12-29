import { describe, expect, it } from 'vitest'
import {
  builderWorks,
  claimedTaskIds,
  foreignRows,
  goalHeadline,
  keepInView,
  orchestratorRows,
  orchestratorWorking,
  taskWord,
  type BuilderWorks
} from '../../src/renderer/src/orchestrator-rows'
import {
  newOrchestrator,
  type GoalPlan,
  type OrchestratorGoal,
  type OrchestratorState,
  type OrchestratorTask
} from '../../src/shared/orchestrator/state'
import type { Task } from '../../src/shared/types'
import { TASK_PLAN } from '../fixtures/orchestrator'
import { sessionOf } from '../fixtures/session'
import { doneItem, workItem, workOf } from '../fixtures/work-item'

const NOW = new Date('2026-11-16T15:00:00')
const NO_WORK: BuilderWorks = new Map()
const NO_FOLDED = { queued: 0, putAside: 0, onHold: 0, tasks: [] }

function task(overrides: Partial<OrchestratorTask>): OrchestratorTask {
  return {
    id: 't',
    goalId: 'g',
    title: 'Task',
    dependsOn: [],
    ...TASK_PLAN,
    molyTaskId: null,
    step: 'building',
    status: 'running',
    waitsUntil: null,
    ...overrides
  }
}

function goal(id: string, plan: GoalPlan = { state: 'planned' }): OrchestratorGoal {
  return {
    id,
    text: id,
    source: { kind: 'words' },
    urgent: false,
    addedAt: '2026-11-16T09:00:00Z',
    plan
  }
}

function orchestrator(
  tasks: OrchestratorTask[],
  extra: Partial<OrchestratorState> = {}
): OrchestratorState {
  return { ...newOrchestrator('p', []), tasks, ...extra }
}

function molyTask(id: string, projectId: string): Task {
  return {
    id,
    projectId,
    title: id,
    branch: id,
    worktreePath: `/w/${id}`,
    baseRef: 'main',
    baseCommit: null,
    createdAt: '2026-11-16T09:00:00Z',
    ticket: null,
    adopted: false
  }
}

describe('goalHeadline', () => {
  const ticketGoal: OrchestratorGoal = {
    ...goal('g'),
    source: {
      kind: 'ticket',
      ticket: {
        provider: 'linear',
        id: 'ENG-601',
        title: 'An older copy throws away data',
        url: 'https://x/601'
      }
    }
  }

  it('names a goal by its plain sentence', () => {
    const summarized = {
      ...ticketGoal,
      plainSummary: { line: 'An old copy no longer throws data away', details: 'More.' }
    }
    expect(goalHeadline(summarized)).toEqual({
      key: 'ENG-601',
      headline: 'An old copy no longer throws data away'
    })
  })

  it('falls back to the ticket title for a goal planned before summaries', () => {
    expect(goalHeadline(ticketGoal)).toEqual({
      key: 'ENG-601',
      headline: 'An older copy throws away data'
    })
  })
})

describe('orchestratorRows', () => {
  it('is one quiet row when there is nothing to do', () => {
    const quiet = { badge: null, tasks: [], folded: NO_FOLDED, finished: 0 }
    expect(orchestratorRows(orchestrator([]), NO_WORK, NOW)).toEqual(quiet)
    expect(orchestratorRows(undefined, NO_WORK, NOW)).toEqual(quiet)
  })

  it('counts the tasks at work', () => {
    const rows = orchestratorRows(
      orchestrator([
        task({ id: 'a' }),
        task({ id: 'b', step: 'checking' }),
        task({ id: 'c', step: 'planning', status: 'queued' }),
        task({ id: 'd', status: 'put-aside' })
      ]),
      NO_WORK,
      NOW
    )
    expect(rows.badge).toEqual({ kind: 'working', count: 2 })
  })

  it('shows what needs the author instead of the work count', () => {
    const rows = orchestratorRows(
      orchestrator([
        task({ id: 'a' }),
        task({ id: 'b', status: 'needs-you' }),
        task({ id: 'c', step: 'ready', status: 'idle' }),
        task({ id: 'd', step: 'checking', status: 'stuck' })
      ]),
      NO_WORK,
      NOW
    )
    expect(rows.badge).toEqual({ kind: 'needs-you', count: 3 })
  })

  it('counts a task put aside as needing the author, and one put aside by the author as not', () => {
    const rows = orchestratorRows(
      orchestrator([
        task({ id: 'a', status: 'put-aside', putAside: { reason: 'ask-why' } }),
        task({ id: 'b', step: 'ready', status: 'put-aside', putAside: 'author' }),
        task({
          id: 'c',
          step: 'ready',
          status: 'put-aside',
          putAside: { reason: 'restart-checks' }
        })
      ]),
      NO_WORK,
      NOW
    )
    expect(rows.badge).toEqual({ kind: 'needs-you', count: 2 })
  })

  it('counts a plan that waits for Approve as needing the author, and a planner as work', () => {
    const planning = goal('a', { state: 'planning', plannerSessionId: 's' })
    const proposed = goal('b', { state: 'proposed', plannerSessionId: 's', tasks: [] })
    const failed = goal('c', { state: 'failed', reason: 'no-plan' })
    expect(
      orchestratorRows(orchestrator([], { goals: [planning, failed] }), NO_WORK, NOW).badge
    ).toEqual({
      kind: 'working',
      count: 1
    })
    expect(
      orchestratorRows(orchestrator([], { goals: [planning, proposed] }), NO_WORK, NOW).badge
    ).toEqual({
      kind: 'needs-you',
      count: 1
    })
  })

  it('asks for an accept only of a task without tests when the orchestrator merges on its own', () => {
    const state = orchestrator([task({ step: 'ready', status: 'idle' })])
    state.settings.mergeOnItsOwn = true
    expect(orchestratorRows(state, NO_WORK, NOW).badge).toBeNull()
    state.tasks.push(task({ id: 'u', step: 'ready', status: 'idle', untested: true }))
    expect(orchestratorRows(state, NO_WORK, NOW).badge).toEqual({ kind: 'needs-you', count: 1 })
  })

  it('asks for an accept on Ask me autopilot even with merging on its own switched on', () => {
    const state = orchestrator([task({ step: 'ready', status: 'idle' })])
    state.settings = { ...state.settings, autopilot: 'ask-me', mergeOnItsOwn: true }
    expect(orchestratorRows(state, NO_WORK, NOW).badge).toEqual({ kind: 'needs-you', count: 1 })
  })

  it.each([
    [{ step: 'planning', status: 'queued' }, 'queued', 'queued'],
    [{ step: 'planning', status: 'running' }, 'planning', 'running'],
    [{ step: 'building', status: 'running' }, 'building', 'running'],
    [{ step: 'checking', status: 'running' }, 'checking', 'running'],
    [{ step: 'ready', status: 'idle' }, 'ready', 'done'],
    [{ step: 'building', status: 'stuck' }, 'stuck', 'error'],
    [{ step: 'building', status: 'put-aside' }, 'putAside', 'idle'],
    [{ step: 'building', status: 'needs-you' }, 'needsYou', 'waiting'],
    [{ step: 'building', status: 'waits-until' }, 'waits', 'paused'],
    [{ step: 'building', status: 'idle' }, 'idle', 'idle']
  ] as const)('shows %j as %s with the %s glyph', (state, word, glyph) => {
    const { tasks, folded } = orchestratorRows(orchestrator([task(state)]), NO_WORK, NOW)
    const [row] = [...tasks, ...folded.tasks]
    expect([row.word, row.glyph]).toEqual([word, glyph])
  })

  it('lists tasks in plan order and drops merged ones', () => {
    const rows = orchestratorRows(
      orchestrator([
        task({ id: 'a', title: 'First' }),
        task({ id: 'b', title: 'Done', step: 'merged', status: 'idle' }),
        task({ id: 'c', title: 'Second', molyTaskId: 'm' })
      ]),
      NO_WORK,
      NOW
    )
    expect(rows.tasks.map(({ id, title, molyTaskId }) => [id, title, molyTaskId])).toEqual([
      ['a', 'First', null],
      ['c', 'Second', 'm']
    ])
  })

  it('gives a row to tasks at work or waiting for the author and folds queued and then backlog ones', () => {
    const rows = orchestratorRows(
      orchestrator([
        task({ id: 'build' }),
        task({ id: 'wait', step: 'planning', status: 'queued' }),
        task({ id: 'check', step: 'checking' }),
        task({ id: 'later', step: 'planning', status: 'put-aside' }),
        task({ id: 'ask', status: 'needs-you' }),
        task({ id: 'accept', step: 'ready', status: 'idle' }),
        task({ id: 'next', step: 'planning', status: 'queued' })
      ]),
      NO_WORK,
      NOW
    )
    expect(rows.tasks.map(({ id }) => id)).toEqual(['build', 'check', 'ask', 'accept'])
    expect(rows.folded.queued).toBe(2)
    expect(rows.folded.putAside).toBe(1)
    expect(rows.folded.tasks.map(({ id }) => id)).toEqual(['wait', 'next', 'later'])
  })

  it("folds a held goal's tasks as on hold, a resumed goal's stopped ones as queued and a dropped one's as put aside", () => {
    const heldAt = '2026-11-16T10:42:00Z'
    const board = orchestrator(
      [
        task({ id: 'stopped', goalId: 'held', status: 'put-aside', putAside: 'held' }),
        task({ id: 'stuck', goalId: 'held', status: 'stuck' }),
        task({ id: 'slot', goalId: 'resumed', status: 'put-aside', putAside: 'held' }),
        task({ id: 'left', goalId: 'gone', status: 'put-aside', putAside: 'held' })
      ],
      {
        goals: [
          { ...goal('held'), heldAt },
          goal('resumed'),
          { ...goal('gone'), heldAt, dropped: { at: heldAt, reason: 'ticket-closed', detail: '' } }
        ]
      }
    )
    const rows = orchestratorRows(board, NO_WORK, NOW)
    expect(rows.tasks).toEqual([])
    expect(rows.folded).toMatchObject({ queued: 1, putAside: 1, onHold: 2 })
    expect(rows.folded.tasks.map(({ id, word, glyph }) => [id, word, glyph])).toEqual([
      ['slot', 'queued', 'queued'],
      ['left', 'putAside', 'idle'],
      ['stopped', 'onHold', 'paused'],
      ['stuck', 'onHold', 'paused']
    ])
    expect(taskWord(board.tasks[0], board)).toEqual(['onHold', 'paused'])
  })

  it('keeps folded tasks in the order of the Tasks panel: goal by goal, in plan order', () => {
    const queued = (id: string, goalId: string): OrchestratorTask =>
      task({ id, goalId, step: 'planning', status: 'queued' })
    const state = orchestrator([queued('b1', 'b'), queued('a1', 'a'), queued('b2', 'b')], {
      goals: [goal('a'), goal('b')]
    })
    expect(orchestratorRows(state, NO_WORK, NOW).folded.tasks.map(({ id }) => id)).toEqual([
      'a1',
      'b1',
      'b2'
    ])
  })

  it('counts the finished checks of a task from its builder session work', () => {
    const molyTasks = [{ ...molyTask('m', 'p'), builderSessionId: 's' }]
    const sessions = new Map([['s', sessionOf('s', { work: workOf([workItem()]) })]])
    const state = orchestrator([
      task({ id: 'check', molyTaskId: 'm', step: 'checking' }),
      task({ id: 'build', molyTaskId: 'm' })
    ])
    const rows = orchestratorRows(state, builderWorks(molyTasks, sessions), NOW)
    expect(rows.tasks.map(({ id, checks }) => [id, checks])).toEqual([
      ['check', { done: 2, total: 5 }],
      ['build', null]
    ])
  })

  it('counts the checks of the latest round only', () => {
    const molyTasks = [{ ...molyTask('m', 'p'), builderSessionId: 's' }]
    const work = workOf([doneItem(), workItem({ id: 'W2' })])
    const sessions = new Map([['s', sessionOf('s', { work })]])
    const state = orchestrator([task({ id: 'check', molyTaskId: 'm', step: 'checking' })])
    const rows = orchestratorRows(state, builderWorks(molyTasks, sessions), NOW)
    expect(rows.tasks.map(({ checks }) => checks)).toEqual([{ done: 2, total: 5 }])
  })

  it('keeps one quiet line for tasks merged today, not on other days', () => {
    const merged = (id: string): OrchestratorTask => task({ id, step: 'merged', status: 'idle' })
    const state = orchestrator([merged('a'), merged('b'), merged('c')], {
      log: [
        { at: '2026-11-16T09:00:00', type: 'task-step-reached', taskId: 'a', step: 'merged' },
        { at: '2026-11-16T10:00:00', type: 'task-found-merged', taskId: 'b' },
        { at: '2026-11-15T10:00:00', type: 'task-step-reached', taskId: 'c', step: 'merged' }
      ]
    })
    const rows = orchestratorRows(state, NO_WORK, NOW)
    expect(rows.finished).toBe(2)
    expect(rows.tasks).toEqual([])
  })
})

describe('tasks across projects', () => {
  const home = orchestrator([
    task({ id: 'own', molyTaskId: 'm-own' }),
    task({ id: 'far', molyTaskId: 'm-far' }),
    task({ id: 'new' })
  ])
  const tasks = [molyTask('m-own', 'p'), molyTask('m-far', 'q'), molyTask('m-plain', 'q')]

  it('shows a task under another project when its worktree lives there', () => {
    expect(
      foreignRows([home], tasks, NO_WORK, 'q').tasks.map(({ id, orchestratorProjectId }) => [
        id,
        orchestratorProjectId
      ])
    ).toEqual([['far', 'p']])
    expect(foreignRows([home], tasks, NO_WORK, 'p')).toEqual({ tasks: [], folded: NO_FOLDED })
  })

  it('folds the queued and backlog tasks of another project by the same rules', () => {
    const far = orchestrator([
      task({ id: 'at-work', molyTaskId: 'm-far' }),
      task({ id: 'waiting', molyTaskId: 'm-far', step: 'planning', status: 'queued' }),
      task({ id: 'later', molyTaskId: 'm-far', step: 'planning', status: 'put-aside' })
    ])
    const rows = foreignRows([far], tasks, NO_WORK, 'q')
    expect(rows.tasks.map(({ id }) => id)).toEqual(['at-work'])
    expect(rows.folded).toMatchObject({ queued: 1, putAside: 1 })
    expect(rows.folded.tasks.map(({ id }) => id)).toEqual(['waiting', 'later'])
  })

  it('claims every worktree an orchestrator task works in', () => {
    expect([...claimedTaskIds([home])].sort()).toEqual(['m-far', 'm-own'])
  })

  it('releases the worktree of a merged task', () => {
    const merged = orchestrator([task({ molyTaskId: 'm-own', step: 'merged', status: 'idle' })])
    expect(claimedTaskIds([merged]).size).toBe(0)
  })
})

describe('orchestratorWorking', () => {
  it('is true while a task is being built or checked', () => {
    expect(orchestratorWorking(orchestrator([task({ step: 'building' })]))).toBe(true)
    expect(orchestratorWorking(orchestrator([task({ step: 'checking' })]))).toBe(true)
  })

  it('is false when tasks wait, are put aside, stopped, planned, or there are none', () => {
    const idle = [
      task({ step: 'building', status: 'queued' }),
      task({ step: 'building', status: 'put-aside' }),
      task({ step: 'checking', status: 'stuck' }),
      task({ step: 'checking', status: 'needs-you' }),
      task({ step: 'planning', status: 'running' }),
      task({ step: 'ready', status: 'idle' })
    ]
    expect(orchestratorWorking(orchestrator(idle))).toBe(false)
    expect(orchestratorWorking(orchestrator([]))).toBe(false)
    expect(orchestratorWorking(undefined)).toBe(false)
  })
})

describe('keepInView', () => {
  it('lifts the waiting task the author is in out of the fold and leaves the rest folded', () => {
    const state = orchestrator([
      task({ id: 'q1', status: 'queued', step: 'planning' }),
      task({ id: 'q2', status: 'queued', step: 'planning', molyTaskId: 'm' }),
      task({ id: 'b', status: 'put-aside', step: 'planning' })
    ])
    const rows = orchestratorRows(state, NO_WORK, NOW)
    const kept = keepInView(rows, 'm')
    expect(kept.tasks.map(({ id }) => id)).toEqual(['q2'])
    expect(kept.folded).toMatchObject({ queued: 1, putAside: 1 })
    expect(kept.folded.tasks.map(({ id }) => id)).toEqual(['q1', 'b'])
    expect(keepInView(rows, null)).toBe(rows)
  })
})
