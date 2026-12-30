import { writeFile } from 'node:fs/promises'
import { expect, test, type Page } from '@playwright/test'
import { setLanguage, t } from '../src/renderer/src/strings/t'
import { APP_LANGUAGES } from '../src/shared/app-language'
import { STAR_SCENES } from '../src/shared/star-scenes'
import { close, launch } from './launch'
import { FIVE_LOGINS, giveStarFocus, seedStarScene, starStub } from './star-fixture'

// Every account but the first, so the error is as long as it gets beside a star already given.
const REFUSED = FIVE_LOGINS.slice(1)

// What of the question's text does not fit, by class or tag. The window is high enough that the
// text never has to scroll.
const cutText = (page: Page): Promise<string[]> =>
  page.evaluate(() => {
    const text = document.querySelector('.star-text')
    const panel = document.querySelector('.star-panel')
    // A dialog drawn anew measures nothing until it is shown.
    if (!text?.clientWidth || !panel) return ['no question']
    const within = (inner: Element, outer: DOMRect): boolean => {
      const box = inner.getBoundingClientRect()
      return (
        box.left >= outer.left - 1 &&
        box.right <= outer.right + 1 &&
        box.top >= outer.top - 1 &&
        box.bottom <= outer.bottom + 1
      )
    }
    const overflows = (element: Element): boolean =>
      element instanceof HTMLElement &&
      element.clientWidth > 0 &&
      (element.scrollWidth > element.clientWidth + 1 ||
        element.scrollHeight > element.clientHeight + 1)
    const name = (element: Element): string =>
      element.getAttribute('class') ?? element.tagName.toLowerCase()
    const box = text.getBoundingClientRect()
    const cut = [text, ...text.querySelectorAll('*')]
      .filter((element) => overflows(element) || !within(element, box))
      .map(name)
    if (!within(text, panel.getBoundingClientRect())) cut.push('text past the panel')
    if (!within(panel, new DOMRect(0, 0, innerWidth, innerHeight))) {
      cut.push('panel past the window')
    }
    return cut
  })

async function expectWholeText(page: Page, state: string, title: () => string): Promise<void> {
  for (const appearance of ['light', 'dark'] as const) {
    for (const language of APP_LANGUAGES) {
      await page.evaluate((patch) => window.moly.updateSettings(patch), { appearance, language })
      setLanguage(language)
      await expect(page.locator('html')).toHaveAttribute('data-theme', appearance)
      await expect(page.locator('.star-text h2')).toHaveText(title())
      await expect.poll(() => cutText(page), `${state}, ${language}, ${appearance}`).toEqual([])
    }
  }
}

for (const scene of STAR_SCENES) {
  test(`no text of the ${scene} scene is cut with five accounts`, async () => {
    const launched = await launch((dir) => seedStarScene(dir, scene, FIVE_LOGINS))
    const { page, dir } = launched
    const answer = async (status: string): Promise<void> => {
      for (const login of REFUSED) await writeFile(starStub(dir, login), status)
    }
    try {
      await page.emulateMedia({ reducedMotion: 'reduce' })
      await giveStarFocus(page)
      const question = page.locator('.star-text')
      await expect(question.getByRole('checkbox')).toHaveCount(FIVE_LOGINS.length)
      await expectWholeText(page, 'asking', () => t(`star.${scene}.title`))

      await answer('403')
      await question.locator('.star-give').click()
      await expect(question.getByRole('alert')).toBeVisible()
      await expectWholeText(page, 'refused', () => t(`star.${scene}.title`))

      await answer('404')
      await question.locator('.star-give').click()
      await expectWholeText(page, 'ended', () => t(`star.${scene}.thanks`))
    } finally {
      setLanguage('en')
      await close(launched)
    }
  })
}
