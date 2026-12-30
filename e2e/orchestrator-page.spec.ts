import { realpathSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { defaultState } from '../src/main/store'
import { t } from '../src/renderer/src/strings/t'
import { close, launch, openOrchestrator, TURN } from './launch'

// Without Moly's git hooks: nothing here checks them, and they slow the commit badly under load.
const GOAL =
  "SH printf 'dark\\n' > dark.txt && git add dark.txt && git -c core.hooksPath=/dev/null commit -qm 'Dark mode'"

async function seedProject(dir: string): Promise<void> {
  const state = defaultState()
  const space = state.spaces[0]
  space.identity.commitName = 'Fixture'
  space.identity.commitEmail = 'fixture@users.noreply.github.com'
  state.projects.push({
    id: 'project',
    spaceId: space.id,
    name: 'notes-app',
    slug: 'notes-app',
    repoPath: realpathSync(join(dir, 'notes-app')),
    secrets: [],
    overrides: {}
  })
  await mkdir(join(dir, 'user-data'), { recursive: true })
  await writeFile(join(dir, 'user-data', 'state.json'), JSON.stringify(state))
}

test('a goal in words shows in the conversation and the work beside it, and its title opens it there', async () => {
  const launched = await launch(seedProject)
  const { page } = launched
  try {
    await openOrchestrator(page)
    const transcript = page.getByRole('region', { name: t('chat.transcript') })
    const panel = page.getByRole('region', { name: t('orchestrator.tasks'), exact: true })
    // The line above the composer; the panel's own autopilot line opens its settings instead.
    const summary = page
      .getByRole('button', { name: new RegExp(`^${t('orchestrator.summary.autopilot.full')} ·`) })
      .and(page.locator('[aria-expanded]'))
    await expect(transcript.getByText(t('orchestrator.empty'))).toBeVisible()
    await expect(panel.getByText(t('orchestrator.nothing.title'))).toBeVisible()
    await expect(summary).toContainText(t('orchestrator.summary.idle'))
    const home = await page.evaluate(async () => {
      const { tasks, sessions } = await window.moly.getState()
      const task = tasks.find(({ orchestratorHome }) => orchestratorHome)
      return sessions.find(({ taskId }) => taskId === task?.id)
    })
    expect(home?.options).toMatchObject({ model: 'opus' })

    const composer = page.getByRole('textbox', { name: t('chat.composerLabel') })
    await expect(composer).toHaveAttribute('placeholder', t('orchestrator.empty'))
    const becomesGoal = page.getByRole('status').filter({ hasText: t('orchestrator.becomesGoal') })
    await composer.fill('https://linear.app/acme/issue/ENG-312/dark-mode')
    await expect(becomesGoal).toHaveText(`ENG-312${t('orchestrator.becomesGoal')}`)
    await composer.fill('Dark mode for the charts')
    await expect(becomesGoal).toHaveCount(0)

    // The fake orchestrator agent adds the goal with its tool, as the real one does from words.
    await composer.fill(`MOLY_TOOL add_goal ${JSON.stringify({ goal: GOAL })}`)
    await composer.press('Enter')
    const planned = transcript.getByText(t('orchestrator.line.planned', { title: GOAL }))
    await expect(planned).toBeVisible(TURN)
    const row = panel.getByRole('listitem', { name: GOAL })
    await expect(row).toBeVisible()
    await expect(summary).toContainText(t('orchestrator.summary.readyForYou', { count: 1 }), TURN)
    await expect(composer).toHaveAttribute('placeholder', t('orchestrator.placeholder'))
    await expect(transcript.getByText(t('orchestrator.line.ready', { title: GOAL }))).toBeVisible()

    await summary.click()
    await expect(panel).toHaveCount(0)
    await expect(summary).toHaveAttribute('aria-expanded', 'false')
    await planned.getByRole('button', { name: GOAL }).click()
    await expect(row).toBeVisible()
    await expect(row).toHaveAttribute('aria-current', 'true')
    await expect(row.getByRole('button', { name: GOAL, exact: true })).toHaveAttribute(
      'aria-expanded',
      'true'
    )
    await expect(summary).toHaveAttribute('aria-expanded', 'true')
  } finally {
    await close(launched)
  }
})
