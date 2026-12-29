// @vitest-environment jsdom
import { act, createElement } from 'react'
import { beforeEach, expect, it, vi } from 'vitest'
import { defaultState } from '../../src/main/store'
import { addProject, createSpace } from '../../src/main/spaces'
import { Sidebar } from '../../src/renderer/src/components/Sidebar'
import { useMoly } from '../../src/renderer/src/store'
import {
  render,
  mockMoly,
  button,
  click,
  stubResizeObserver,
  stubScrollIntoView
} from '../fixtures/dom'
import { sessionOf, taskOf } from '../fixtures/session'
import { t } from '../../src/renderer/src/strings/t'

const initial = useMoly.getState()
beforeEach(() => {
  useMoly.setState(initial, true)
  stubResizeObserver()
  stubScrollIntoView()
})
function setup(collapsed = false): {
  state: ReturnType<typeof defaultState>
  container: HTMLDivElement
  row: (id: string) => HTMLElement
  reorderSidebar: ReturnType<typeof vi.fn>
  moveProject: ReturnType<typeof vi.fn>
  rerender: ReturnType<typeof render>['rerender']
} {
  const state = defaultState()
  state.settings.sidebarCollapsed = collapsed
  createSpace(state, 'Other')
  const first = addProject(state, '/one', state.spaces[0].id)
  addProject(state, '/two', state.spaces[0].id)
  state.tasks = ['a', 'b'].map((id) => taskOf(id, { projectId: first.id }))
  state.sessions = ['x', 'y'].map((id) => sessionOf(id, { taskId: 'a' }))
  state.sessions.push(sessionOf('z', { taskId: 'b' }))
  const reorderSidebar = vi.fn().mockResolvedValue(state)
  const moveProject = vi.fn().mockResolvedValue(state)
  mockMoly({ updateSettings: vi.fn(async () => {}), reorderSidebar, moveProject })
  useMoly.setState({ state, emptySpaceId: state.spaces[0].id })
  const { container, rerender } = render(createElement(Sidebar, { state }))
  const row = (id: string): HTMLElement => {
    const found = container.querySelector<HTMLElement>(`[data-sidebar-id="${id}"]`)
    if (!found) throw new Error(`Missing row ${id}`)
    return found
  }
  return { state, container, row, reorderSidebar, moveProject, rerender }
}
async function dragEvent(
  row: HTMLElement,
  type: string,
  clientY = 0,
  clientX = 0
): Promise<MouseEvent> {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientY, clientX })
  Object.defineProperty(event, 'dataTransfer', {
    value: { setData: vi.fn(), effectAllowed: '', dropEffect: '' }
  })
  await act(async () => {
    row.dispatchEvent(event)
  })
  return event
}

it.each(['spaces', 'projects', 'tasks', 'sessions'] as const)(
  'drags %s siblings with a landing line and clears it on drop',
  async (kind) => {
    const { state, row, reorderSidebar } = setup(kind === 'spaces')
    const [first, second] = state[kind]
    await dragEvent(row(second.id), 'dragstart')
    expect((await dragEvent(row(first.id), 'dragover')).defaultPrevented).toBe(true)
    expect(row(first.id).dataset.drop).toBe('before')
    await dragEvent(row(first.id), 'drop')
    expect(reorderSidebar).toHaveBeenCalledWith(kind, second.id, first.id, 'before')
    expect(row(first.id).dataset.drop).toBeUndefined()
  }
)

it('moves empty projects onto spaces and explains forbidden moves without highlighting', async () => {
  const { state, row, moveProject } = setup()
  const target = row(state.spaces[1].id)
  await dragEvent(row(state.projects[0].id), 'dragstart')
  expect((await dragEvent(target, 'dragover')).defaultPrevented).toBe(false)
  expect(target.dataset.drop).toBe('refused')
  expect(target.textContent).toContain(t('space.moveRefused'))
  expect(target.querySelector('[role="tooltip"]')?.classList.contains('fixed')).toBe(true)
  await dragEvent(target, 'drop')
  expect(moveProject).not.toHaveBeenCalled()
  await dragEvent(row(state.projects[1].id), 'dragstart')
  await dragEvent(target, 'dragover')
  expect(target.dataset.drop).toBe('move')
  await dragEvent(target, 'drop')
  expect(moveProject).toHaveBeenCalledWith(state.projects[1].id, state.spaces[1].id)
})

it('never highlights cross-task sessions or cross-project tasks, and clears cancelled drags', async () => {
  const { state, row, reorderSidebar, moveProject } = setup()
  for (const [source, target] of [
    ['x', 'z'],
    ['x', 'b'],
    ['a', state.projects[1].id]
  ]) {
    await dragEvent(row(source), 'dragstart')
    expect((await dragEvent(row(target), 'dragover')).defaultPrevented).toBe(false)
    expect(row(target).dataset.drop).toBeUndefined()
    await dragEvent(row(target), 'drop')
  }
  expect(reorderSidebar).not.toHaveBeenCalled()
  expect(moveProject).not.toHaveBeenCalled()
  await dragEvent(row('y'), 'dragstart')
  await dragEvent(row('x'), 'dragover')
  await dragEvent(row('y'), 'dragend')
  expect(row('x').dataset.drop).toBeUndefined()
})

it.each(['spaces', 'projects', 'tasks', 'sessions'] as const)('renders saved %s order', (kind) => {
  const { state, container, rerender } = setup()
  const [first, second] = state[kind]
  first.sidebarOrder = 1
  second.sidebarOrder = 0
  rerender(createElement(Sidebar, { state: structuredClone(state) }))
  const ids = [...container.querySelectorAll<HTMLElement>('[data-sidebar-id]')].map(
    (row) => row.dataset.sidebarId
  )
  expect(ids.indexOf(second.id)).toBeLessThan(ids.indexOf(first.id))
})

it('keeps tied and unordered sessions stable and updates task rows when sessions change', () => {
  const { state, row, rerender } = setup()
  const ids = (task: string): (string | undefined)[] =>
    [...row(task).querySelectorAll<HTMLElement>('[data-sidebar-id]')].map(
      (el) => el.dataset.sidebarId
    )
  const next = {
    ...state,
    sessions: [
      ...state.sessions,
      sessionOf('pending', { taskId: 'a', sidebarOrder: 0, removing: true }),
      sessionOf('tied', { taskId: 'a', sidebarOrder: 0 }),
      sessionOf('old', { taskId: 'a', supersededBy: 'z' })
    ]
  }
  act(() => useMoly.setState({ state: next }))
  rerender(createElement(Sidebar, { state: next }))
  expect(ids('a')).toEqual(['pending', 'tied', 'x', 'y'])
  expect(ids('b')).toEqual(['z'])
  const sessions = [
    sessionOf('x', { taskId: 'b' }),
    sessionOf('z', { taskId: 'b', sidebarOrder: 0 })
  ]
  const updated = { ...next, sessions }
  act(() => useMoly.setState({ state: updated }))
  rerender(createElement(Sidebar, { state: updated }))
  expect(ids('a')).toEqual([])
  expect(ids('b')).toEqual(['z', 'x'])
  expect(row('a').textContent).not.toContain('Archived sessions')
})

it('does not scan all sessions more often with more task rows', () => {
  const { state, rerender } = setup()
  const scans = (count: number): number[] => {
    const tasks = Array.from({ length: count }, (_, i) =>
      taskOf(String(i), { projectId: state.projects[0].id })
    )
    const sessions = tasks.map(({ id }) => sessionOf('session-' + id, { taskId: id }))
    const next = { ...state, tasks, sessions }
    act(() => useMoly.setState({ state: next }))
    const spies = [
      vi.spyOn(sessions, 'filter'),
      vi.spyOn(sessions, 'map'),
      vi.spyOn(sessions, 'find')
    ]
    rerender(createElement(Sidebar, { state: next }))
    return spies.map((spy) => spy.mock.calls.length)
  }
  expect(scans(10)).toEqual(scans(2))
})

it('tracks a helper spawned in a different task', () => {
  const { state, row, rerender } = setup()
  const next = {
    ...state,
    sessions: [
      sessionOf('x', { taskId: 'a', name: 'Parent' }),
      sessionOf('z', { taskId: 'b', spawnedBySessionId: 'x', status: 'running' })
    ]
  }
  act(() => useMoly.setState({ state: next }))
  rerender(createElement(Sidebar, { state: next }))
  expect(row('x').querySelector('svg[role="img"] title')?.textContent).toBe(
    '1 background task running'
  )
  expect(row('z').title).toBe('spawned by Parent')
})

it('shows failures from reorder IPC and clears the landing line', async () => {
  const { row, reorderSidebar } = setup()
  reorderSidebar.mockRejectedValueOnce(new Error('Cannot save order'))
  await dragEvent(row('x'), 'dragstart')
  await dragEvent(row('y'), 'dragover', 10)
  expect(row('y').dataset.drop).toBe('after')
  await dragEvent(row('y'), 'drop', 10)
  expect(reorderSidebar).toHaveBeenCalledWith('sessions', 'x', 'y', 'after')
  expect(useMoly.getState().appError).toBe('Cannot save order')
  expect(row('y').dataset.drop).toBeUndefined()
})

it.each(['projects', 'tasks'] as const)(
  'places the after line below the expanded %s group',
  async (kind) => {
    const { state, row, reorderSidebar } = setup()
    const [target, source] = state[kind]
    const group = row(target.id)
    const header = group.querySelector(':scope > .side-row')
    if (!header) throw new Error('Missing group header')
    vi.spyOn(header, 'getBoundingClientRect').mockReturnValue({ top: 0, height: 20 } as DOMRect)
    vi.spyOn(group, 'getBoundingClientRect').mockReturnValue({ top: 0, height: 200 } as DOMRect)
    await dragEvent(row(source.id), 'dragstart')
    await dragEvent(header as HTMLElement, 'dragover', 15)
    expect(group.dataset.drop).toBe('after')
    expect(group.contains(row('x'))).toBe(true)
    expect(header.getAttribute('data-drop')).toBeNull()
    await dragEvent(header as HTMLElement, 'drop', 15)
    expect(reorderSidebar).toHaveBeenCalledWith(kind, source.id, target.id, 'after')
  }
)

it('never highlights drops between active and unrelated past sessions', async () => {
  const { state, row, rerender, reorderSidebar } = setup()
  state.sessions.push(
    sessionOf('archived', { taskId: 'a', archivedAt: '2026-01-01' }),
    sessionOf('old-x', { taskId: 'a', supersededBy: 'x' }),
    sessionOf('old-y', { taskId: 'a', supersededBy: 'y' })
  )
  rerender(createElement(Sidebar, { state: structuredClone(state) }))
  act(() =>
    useMoly.setState({
      state: { ...state, settings: { ...state.settings, expandedPreviousSessions: ['a'] } }
    })
  )
  for (const id of ['archived', 'old-x', 'old-y']) {
    expect(row(id).draggable).toBe(false)
  }
  for (const [source, target] of [
    ['x', 'archived'],
    ['x', 'old-x'],
    ['old-x', 'old-y'],
    ['archived', 'old-x']
  ]) {
    for (const [id, targetId] of [
      [source, target],
      [target, source]
    ]) {
      await dragEvent(row(id), 'dragstart')
      expect((await dragEvent(row(targetId), 'dragover')).defaultPrevented).toBe(false)
      expect(row(targetId).dataset.drop).toBeUndefined()
      await dragEvent(row(targetId), 'drop')
    }
  }
  expect(reorderSidebar).not.toHaveBeenCalled()
})

it.each([null, { spaceId: 'deleted', sessionId: null, taskId: null }])(
  'selects the top sidebar space on restore fallback %j',
  (remembered) => {
    const { state, container, rerender } = setup()
    const top = state.spaces[1]
    top.sidebarOrder = 0
    state.spaces[0].sidebarOrder = 1
    addProject(state, '/top-project', top.id)
    act(() =>
      useMoly.setState({ selectedSpaceId: remembered?.spaceId ?? null, emptySpaceId: null })
    )
    rerender(createElement(Sidebar, { state: structuredClone(state) }))
    expect(container.querySelector('h2')?.textContent).toBe(t('boardMenu.filter'))
    expect(container.querySelector('h2 button')).toBeNull()
    act(() => useMoly.setState({ settingsView: 'general' }))
    expect(
      container.querySelector(`[data-sidebar-id="${top.id}"]`)?.getAttribute('aria-current')
    ).toBe('page')
    expect(container.querySelector('h2')?.textContent).toBe(top.name)
    expect(container.textContent).toContain('top-project')
    expect(container.textContent).not.toContain('one')
  }
)

it('reorders the current space in the horizontal tabs without losing keyboard access', async () => {
  const { state, container, reorderSidebar } = setup()
  const rows = [...container.querySelectorAll<HTMLElement>('.space-tabs [data-sidebar-id]')]
  expect(rows).toHaveLength(2)
  expect(rows[0].tagName).toBe('BUTTON')
  act(() => useMoly.setState({ selectedSessionId: 'x' }))
  expect(rows[0].getAttribute('aria-current')).toBe('page')
  rows[0].focus()
  expect(document.activeElement).toBe(rows[0])
  await click(button(container, 'Board · All spaces'))
  expect(rows[0].hasAttribute('aria-current')).toBe(false)
  expect(button(container, 'Board · All spaces').getAttribute('aria-current')).toBe('page')
  await dragEvent(rows[0], 'dragstart')
  await dragEvent(rows[1], 'dragover')
  await dragEvent(rows[1], 'drop')
  expect(reorderSidebar).toHaveBeenCalledWith(
    'spaces',
    state.spaces[0].id,
    state.spaces[1].id,
    'before'
  )
})

it('uses the horizontal midpoint for after drops in the expanded space tabs', async () => {
  const { state, row, reorderSidebar } = setup()
  const [first, second] = state.spaces
  vi.spyOn(row(second.id), 'getBoundingClientRect').mockReturnValue({
    left: 40,
    width: 34,
    top: 0,
    height: 34
  } as DOMRect)
  await dragEvent(row(first.id), 'dragstart')
  await dragEvent(row(second.id), 'dragover', 0, 65)
  expect(row(second.id).dataset.drop).toBe('after')
  await dragEvent(row(second.id), 'drop', 0, 65)
  expect(reorderSidebar).toHaveBeenCalledWith('spaces', first.id, second.id, 'after')
})
