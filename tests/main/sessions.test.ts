import { expect, it } from 'vitest'
import {
  givesWorkToOrchestrator,
  latestSuccessor,
  openableSession,
  sidebarSessions,
  pastTaskSessions,
  continuedTo
} from '../../src/shared/sessions'
import { defaultState } from '../../src/main/store'
import { sessionOf, taskOf } from '../fixtures/session'

it('follows successors and rejects cycles and missing successors', () => {
  const a = sessionOf('a', { supersededBy: 'b' })
  const b = sessionOf('b', { supersededBy: 'c' })
  const c = sessionOf('c')
  expect(latestSuccessor([a, b, c], 'a')).toBe(c)
  expect(latestSuccessor([a, b], 'a')).toBeUndefined()
  expect(latestSuccessor([a, { ...b, supersededBy: 'a' }], 'a')).toBeUndefined()
  expect(latestSuccessor([{ ...a, supersededBy: 'a' }], 'a')).toBeUndefined()
})

it('opens a session where it was continued, and none once it is deleted or being removed', () => {
  const a = sessionOf('a', { supersededBy: 'b', name: 'Old name' })
  const b = sessionOf('b', { name: 'Renamed' })
  expect(openableSession([a, b], 'a')).toBe(b)
  expect(openableSession([a], 'a')).toBeUndefined()
  expect(openableSession([a, { ...b, removing: true }], 'a')).toBeUndefined()
  expect(openableSession([], 'gone')).toBeUndefined()
})

it('orders past sessions by when they left the live list, without mutating the input', () => {
  const sessions = [
    sessionOf('archive', { taskId: 'task', createdAt: '2026-01-01', archivedAt: '2026-06-01' }),
    sessionOf('old', { taskId: 'task', createdAt: '2026-03-01', supersededBy: 'middle' }),
    sessionOf('middle', { taskId: 'task', createdAt: '2026-04-01', supersededBy: 'live' }),
    sessionOf('live', { taskId: 'task', createdAt: '2026-05-01' }),
    sessionOf('missing', { taskId: 'task', createdAt: '2026-02-01', supersededBy: 'gone' }),
    sessionOf('both', {
      taskId: 'task',
      createdAt: '2026-01-01',
      archivedAt: '2026-07-01',
      supersededBy: 'live'
    }),
    sessionOf('foreign', { taskId: 'other', archivedAt: '2026-08-01' })
  ]
  const before = structuredClone(sessions)
  const index = sidebarSessions(sessions)
  expect(pastTaskSessions(index, 'task').map(({ id }) => id)).toEqual([
    'both',
    'archive',
    'middle',
    'old',
    'missing'
  ])
  expect(sessions).toEqual(before)
  expect(pastTaskSessions(index, 'empty')).toEqual([])
  expect(pastTaskSessions(sidebarSessions([sessions[3]]), 'task')).toEqual([])
})

it('labels the direct successor in a multi-step chain and omits missing successors', () => {
  const old = sessionOf('old', { supersededBy: 'middle' })
  const middle = sessionOf('middle', { name: 'Middle', supersededBy: 'live' })
  const live = sessionOf('live', { name: 'Live' })
  const index = sidebarSessions([old, middle, live])
  expect(continuedTo(index, old)).toBe('Middle')
  expect(continuedTo(index, middle)).toBe('Live')
  expect(continuedTo(index, live)).toBeUndefined()
  expect(continuedTo(sidebarSessions([old, live]), old)).toBeUndefined()
})

it("lets every project session give work to its orchestrator, builders too, but not the orchestrator's own conversation", () => {
  const state = defaultState()
  state.projects.push({
    id: 'project',
    spaceId: state.spaces[0].id,
    name: 'app',
    slug: 'app',
    repoPath: '/app',
    secrets: [],
    overrides: {}
  })
  state.tasks.push(
    taskOf('work'),
    taskOf('built', { builderSessionId: 'builder' }),
    taskOf('home', { orchestratorHome: true }),
    taskOf('elsewhere', { projectId: 'gone' })
  )
  const gives = (taskId: string): boolean =>
    givesWorkToOrchestrator(state, sessionOf(taskId, { taskId }))
  expect(['work', 'built', 'home', 'elsewhere'].map(gives)).toEqual([true, true, false, false])
})
