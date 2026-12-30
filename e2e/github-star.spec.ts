import { readFile, writeFile } from 'node:fs/promises'
import { expect, test, type Locator } from '@playwright/test'
import { plural, t } from '../src/renderer/src/strings/t'
import { close, launch, openSpace } from './launch'
import { FIVE_LOGINS, giveStarFocus, seedStarScene, starLooks, starStub } from './star-fixture'

test('a star scene never interrupts typing in the chat, and one click gives the star', async () => {
  const launched = await launch((dir) => seedStarScene(dir, 'corner', ['home']))
  const { page, dir, repo } = launched
  try {
    await page.evaluate(async (repoPath) => {
      const state = await window.moly.getState()
      const project = await window.moly.addProject({ repoPath, spaceId: state.spaces[0].id })
      await window.moly.createTask({ projectId: project.id, title: 'Chat', agent: 'claude' })
    }, repo)
    await openSpace(page, 'Default')
    const field = page.getByRole('textbox', { name: t('chat.composerLabel') })
    await field.click()
    await giveStarFocus(page)

    const card = page.locator('.star-card.star-corner')
    await field.pressSequentially('typing is not interrupted')
    // Two quiet looks in a row open a scene, so a third shows that the field held it back.
    await expect.poll(() => starLooks(page)).toBeGreaterThan(2)
    await expect(card).toHaveCount(0)
    await expect(field).toBeFocused()

    await field.blur()
    await expect(card).toBeVisible()
    await expect(page.locator('body')).toBeFocused()

    await field.click()
    await field.press('End')
    await page.keyboard.type(' by the card')
    await card.getByRole('button', { name: t('star.give') }).click()
    await expect(card.getByRole('button', { name: t('star.given') })).toBeVisible()
    await page.keyboard.type('!')
    await expect(field).toHaveValue('typing is not interrupted by the card!')
    expect(await readFile(starStub(dir, 'home'), 'utf8')).toBe('204')
  } finally {
    await close(launched)
  }
})

test('one click gives the star from every account ticked by keyboard, a refused one again', async () => {
  const launched = await launch((dir) => seedStarScene(dir, 'medal', FIVE_LOGINS))
  const { page, dir } = launched
  const refused = FIVE_LOGINS[1]
  // The last checkbox, the one Shift+Tab reaches from Not now.
  const unticked = FIVE_LOGINS[FIVE_LOGINS.length - 1]
  const statuses = async (): Promise<Record<string, string>> =>
    Object.fromEntries(
      await Promise.all(
        FIVE_LOGINS.map(async (login) => [login, await readFile(starStub(dir, login), 'utf8')])
      )
    )
  const expected = (status: (login: string) => string): Record<string, string> =>
    Object.fromEntries(FIVE_LOGINS.map((login) => [login, status(login)]))
  try {
    await giveStarFocus(page)
    const dialog = page.getByRole('dialog', { name: t('star.medal.title') })
    const box = (login: string): Locator =>
      dialog.getByRole('checkbox', { name: `@${login}`, exact: true })
    const expectTicks = async (): Promise<void> => {
      for (const login of FIVE_LOGINS) {
        await expect(box(login)).toBeChecked({ checked: login !== unticked })
      }
    }
    await expect(dialog).toBeVisible()
    await expect(dialog.getByRole('checkbox')).toHaveCount(FIVE_LOGINS.length)
    for (const login of FIVE_LOGINS) await expect(box(login)).toBeChecked()

    await expect(dialog.getByRole('button', { name: t('star.later') })).toBeFocused()
    await page.keyboard.press('Shift+Tab')
    await expect(box(unticked)).toBeFocused()
    await page.keyboard.press('Space')
    await expectTicks()

    await writeFile(starStub(dir, refused), '403')
    await dialog.getByRole('button', { name: plural('star.several.give', 4) }).click()
    await expect(dialog.getByRole('alert')).toHaveText(t('star.failed', { logins: `@${refused}` }))
    expect(await statuses()).toEqual(
      expected((login) => (login === refused ? '403' : login === unticked ? '404' : '204'))
    )
    await expectTicks()
    for (const login of FIVE_LOGINS) {
      await expect(box(login)).toBeEnabled({ enabled: login === refused || login === unticked })
    }

    await writeFile(starStub(dir, refused), '404')
    await dialog.getByRole('button', { name: t('star.give'), exact: true }).click()
    await expect(page.getByRole('heading', { name: t('star.medal.thanks') })).toBeVisible()
    expect(await statuses()).toEqual(expected((login) => (login === unticked ? '404' : '204')))
  } finally {
    await close(launched)
  }
})
