// @vitest-environment jsdom
import { act, createElement, type ReactElement } from 'react'
import { beforeEach, expect, it, vi } from 'vitest'
import { addProject, createSpace } from '../../src/main/spaces'
import { t } from '../../src/renderer/src/strings/t'
import { defaultState } from '../../src/main/store'
import { Sidebar } from '../../src/renderer/src/components/Sidebar'
import { Board } from '../../src/renderer/src/components/Board'
import { NewProjectDialog } from '../../src/renderer/src/components/NewProjectDialog'
import { useMoly } from '../../src/renderer/src/store'
import {
  render,
  button,
  click,
  change,
  get,
  mockMoly,
  stubScrollIntoView,
  stubResizeObserver
} from '../fixtures/dom'
import { NO_READ_ERRORS } from '../fixtures/cli-check'

const initial = useMoly.getState()
beforeEach(() => useMoly.setState(initial, true))
function dialog(isRepository = false, state = defaultState()): ReactElement {
  return createElement(NewProjectDialog, { state, repoPath: '/plain', isRepository })
}
it('shows the folder name, hint and creation button for a plain folder', () => {
  const { container } = render(dialog())
  expect(container.textContent).toContain('plain')
  expect(container.textContent).toContain(t('project.createRepositoryHint'))
  expect(button(container, t('project.createRepository')).disabled).toBe(false)
  expect(get(container, 'dialog').open).toBe(true)
})
it('shows Add project without the creation hint for a repository', () => {
  const { container } = render(dialog(true))
  expect(container.textContent).not.toContain(t('project.createRepositoryHint'))
  expect(button(container, t('sidebar.addProject')).disabled).toBe(false)
})
it('shows the space selector only with multiple spaces and submits the chosen space', async () => {
  const view = render(dialog())
  expect(view.container.querySelector('select')).toBeNull()
  const state = defaultState()
  const space = createSpace(state, 'Work')
  const project = addProject(state, '/plain', space.id)
  const add = vi.fn().mockResolvedValue(project)
  mockMoly({ addProject: add })
  view.rerender(dialog(false, state))
  await change(get(view.container, 'select'), space.id)
  await click(button(view.container, t('project.createRepository')))
  expect(add).toHaveBeenCalledWith({ repoPath: '/plain', spaceId: space.id })
})
it('keeps a failed submission open and shows its message', async () => {
  mockMoly({ addProject: vi.fn().mockRejectedValue(new Error('Set a commit identity')) })
  useMoly.setState({ newProject: { repoPath: '/plain', isRepository: false } })
  const { container } = render(dialog())
  await click(button(container, t('project.createRepository')))
  expect(get(container, 'dialog').open).toBe(true)
  expect(container.querySelector('[role="alert"]')?.textContent).toBe('Set a commit identity')
  expect(useMoly.getState().newProject).not.toBeNull()
})

it('offers both choices without opening a system picker', () => {
  const pickRepo = vi.fn()
  mockMoly({ pickRepo })
  const { container } = render(createElement(NewProjectDialog, { state: defaultState() }))
  expect(button(container, t('project.openFolder'))).toBeTruthy()
  expect(button(container, t('project.createNew'))).toBeTruthy()
  expect(pickRepo).not.toHaveBeenCalled()
})

it('opens the folder picker and requests confirmation for the picked folder', async () => {
  const state = defaultState()
  useMoly.setState({ state, newProject: {} })
  const pickRepo = vi.fn().mockResolvedValue({ repoPath: '/plain', isRepository: false })
  mockMoly({ pickRepo })
  const { container } = render(createElement(NewProjectDialog, { state }))
  await click(button(container, t('project.openFolder')))
  expect(pickRepo).toHaveBeenCalledOnce()
  expect(useMoly.getState().newProject).toEqual({ repoPath: '/plain', isRepository: false })
})

it('previews the path, chooses a parent and space, validates and creates the project', async () => {
  const state = defaultState()
  const space = createSpace(state, 'Work')
  const createProject = vi
    .fn()
    .mockResolvedValue(addProject(state, '/home/me/work/my-app', space.id))
  const checkProjectFolder = vi.fn().mockResolvedValue(null)
  mockMoly({
    projectLocation: async () => ({ parentPath: '/home/me/code', homePath: '/home/me' }),
    pickProjectParent: async () => '/home/me/work',
    checkProjectFolder,
    createProject
  })
  useMoly.setState({ state, newProject: {} })
  const { container } = render(createElement(NewProjectDialog, { state }))
  await click(button(container, t('project.createNew')))
  expect(button(container, t('project.create')).disabled).toBe(true)
  await change(get(container, 'input'), 'my-app')
  expect(container.textContent?.match(/~\/code\/my-app/g)).toHaveLength(1)
  expect(container.textContent).not.toContain('/home/me')
  expect(container.textContent).not.toContain(t('project.createRepositoryHint'))
  expect(
    container.querySelector('[title="/home/me/code/my-app"]')?.classList.contains('truncate')
  ).toBe(true)
  expect(
    button(container, t('project.choose')).parentElement?.querySelector('[title]')
  ).not.toBeNull()
  await click(button(container, t('project.choose')))
  expect(container.textContent).toContain('~/work/my-app')
  await change(get(container, 'select'), space.id)
  await click(button(container, t('project.create')))
  expect(createProject).toHaveBeenCalledWith({
    parentPath: '/home/me/work',
    name: 'my-app',
    spaceId: space.id
  })
  expect(useMoly.getState().newProject).toBeNull()
  expect(useMoly.getState().selectedSpaceId).toBe(space.id)
})

it("shows Git's author as the default and sends only a typed change to the space", async () => {
  const state = defaultState()
  state.spaces[0].identity.commitEmail = 'space@users.noreply.github.com'
  const createProject = vi
    .fn()
    .mockResolvedValue(addProject(state, '/code/app', state.spaces[0].id))
  mockMoly({
    projectLocation: async () => ({ parentPath: '/code', homePath: '/home' }),
    checkProjectFolder: async () => null,
    gitCommitAuthor: async () => ({ name: 'Git Author', email: null }),
    createProject
  })
  const { container } = render(createElement(NewProjectDialog, { state }))
  await click(button(container, t('project.createNew')))
  await change(get(container, 'input'), 'app')
  const [nameField, emailField] =
    container.querySelectorAll<HTMLInputElement>('[role="group"] input')
  expect([nameField.value, nameField.placeholder]).toEqual(['', 'Git Author'])
  expect(emailField.value).toBe('space@users.noreply.github.com')
  expect(container.textContent).toContain(
    t('project.commitFromSpace', { space: state.spaces[0].name })
  )
  await change(nameField, '  Typed Author ')
  await change(emailField, 'space@users.noreply.github.com')
  await click(button(container, t('project.create')))
  expect(createProject).toHaveBeenCalledWith({
    parentPath: '/code',
    name: 'app',
    spaceId: state.spaces[0].id,
    commitName: 'Typed Author'
  })
})

it.each(['folderExists', 'invalidName'] as const)(
  'disables Create and explains %s',
  async (reason) => {
    mockMoly({
      projectLocation: async () => ({ parentPath: '/code', homePath: '/home' }),
      checkProjectFolder: async () => t(`project.${reason}`)
    })
    const { container } = render(createElement(NewProjectDialog, { state: defaultState() }))
    await click(button(container, t('project.createNew')))
    await change(get(container, 'input'), 'bad')
    expect(button(container, t('project.create')).disabled).toBe(true)
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(t(`project.${reason}`))
  }
)

it.each(['cancel', 'escape'])('%s closes without creating a project', async (method) => {
  const createProject = vi.fn()
  mockMoly({
    createProject,
    projectLocation: async () => ({ parentPath: '/code', homePath: '/home' })
  })
  useMoly.setState({ newProject: {} })
  const { container } = render(createElement(NewProjectDialog, { state: defaultState() }))
  await click(button(container, t('project.createNew')))
  if (method === 'cancel') await click(button(container, t('common.cancel')))
  else
    await act(async () => {
      const element = get(container, 'dialog')
      if (element.dispatchEvent(new Event('cancel', { cancelable: true }))) element.close()
    })
  expect(useMoly.getState().newProject).toBeNull()
  expect(createProject).not.toHaveBeenCalled()
})

it.each([
  { Component: Sidebar, label: t('sidebar.addProject') },
  { Component: Board, label: t('board.addProjectFolder') }
])(
  'project entry point $label opens choices without picking a folder',
  async ({ Component, label }) => {
    stubScrollIntoView()
    stubResizeObserver()
    const pickRepo = vi.fn()
    mockMoly({
      pickRepo,
      getCliCheck: vi.fn(async () => ({
        state: 'verified',
        results: [],
        current: { claude: '2.0', codex: null, grok: null },
        readErrors: NO_READ_ERRORS,
        verified: { claude: '2.0', codex: null }
      }))
    })
    const state = defaultState()
    if (Component === Board) {
      state.projects = []
      state.tasks = []
      state.sessions = []
    }
    useMoly.setState({ state, emptySpaceId: Component === Sidebar ? state.spaces[0].id : null })
    const { container } = render(createElement(Component, { state }))
    await click(button(container, label))
    expect(useMoly.getState().newProject).toEqual({})
    expect(pickRepo).not.toHaveBeenCalled()
  }
)

it('ignores a stale folder check and waits for the current name', async () => {
  let finish: ((error: string | null) => void) | undefined
  const checkProjectFolder = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<string | null>((resolve) => {
          finish = resolve
        })
    )
    .mockResolvedValue(t('project.folderExists'))
  mockMoly({
    projectLocation: async () => ({ parentPath: '/code', homePath: '/home' }),
    checkProjectFolder
  })
  const { container } = render(createElement(NewProjectDialog, { state: defaultState() }))
  await click(button(container, t('project.createNew')))
  await change(get(container, 'input'), 'old')
  expect(button(container, t('project.create')).disabled).toBe(true)
  await change(get(container, 'input'), 'existing')
  await act(async () => {
    finish?.(null)
  })
  expect(button(container, t('project.create')).disabled).toBe(true)
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(t('project.folderExists'))
})

it.each(['picker', 'submission'])('ignores close and cancel during a pending %s', async (path) => {
  let reject: ((error: Error) => void) | undefined
  const pending = vi.fn(
    () =>
      new Promise<never>((_, fail) => {
        reject = fail
      })
  )
  mockMoly({ pickRepo: pending, addProject: pending })
  const state = defaultState()
  useMoly.setState({ state, newProject: {} })
  const { container } = render(
    path === 'picker' ? createElement(NewProjectDialog, { state }) : dialog()
  )
  await click(
    button(container, t(path === 'picker' ? 'project.openFolder' : 'project.createRepository'))
  )
  await act(async () => {
    const element = get(container, 'dialog')
    expect(element.dispatchEvent(new Event('cancel', { cancelable: true }))).toBe(false)
    element.dispatchEvent(new Event('close'))
  })
  expect(useMoly.getState().newProject).not.toBeNull()
  await act(async () => reject?.(new Error('failed')))
  await act(async () => get(container, 'dialog').close())
  expect(useMoly.getState().newProject).toBeNull()
})

it.each(['create', 'confirm', 'picker'])(
  'reveals the project after %s, including a delayed state broadcast',
  async (path) => {
    stubResizeObserver()
    stubScrollIntoView()
    const state = defaultState()
    const space = path === 'picker' ? state.spaces[0] : createSpace(state, 'Work')
    state.settings.sidebarCollapsed = true
    const updated = structuredClone(state)
    updated.settings.sidebarCollapsed = false
    const project = addProject(updated, '/code/new', space.id)
    const updateSettings = vi.fn().mockResolvedValue(updated)
    mockMoly({
      createProject: async () => project,
      addProject: async () => project,
      pickRepo: async () => ({ repoPath: project.repoPath, isRepository: true }),
      projectLocation: async () => ({ parentPath: '/code', homePath: '/home' }),
      checkProjectFolder: async () => null,
      updateSettings
    })
    useMoly.setState({ state, newProject: {} })
    const sidebar = render(createElement(Sidebar, { state }))
    const view = render(
      path === 'confirm' ? dialog(true, state) : createElement(NewProjectDialog, { state })
    )
    if (path === 'create') {
      await click(button(view.container, t('project.createNew')))
      await change(get(view.container, 'input'), 'new')
    }
    if (path !== 'picker') await change(get(view.container, 'select'), space.id)
    await click(
      button(
        view.container,
        t(
          path === 'create'
            ? 'project.create'
            : path === 'confirm'
              ? 'sidebar.addProject'
              : 'project.openFolder'
        )
      )
    )
    expect(useMoly.getState().selectedSpaceId).toBe(space.id)
    expect(updateSettings).toHaveBeenCalledWith({ sidebarCollapsed: false })
    view.unmount()
    await act(async () => {
      useMoly.setState({ state: updated })
      sidebar.rerender(createElement(Sidebar, { state: updated }))
    })
    const row = button(sidebar.container, project.name)
    expect(document.activeElement).toBe(row)
    expect(row.scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' })
    expect(sidebar.container.querySelector('[aria-label="' + t('sidebar.rail') + '"]')).toBeNull()
  }
)
