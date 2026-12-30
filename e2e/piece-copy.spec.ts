import { expect, test, type Locator, type Page } from '@playwright/test'
import { t } from '../src/renderer/src/strings/t'
import { overlap } from './card-fixture'
import { sides, type Sides } from './frontend-fixture'
import { ask, close, openOrchestrator, sidebarOf } from './launch'
import { launchOrchestrated } from './skill-flow-fixture'

const WIDTH = 960
const HEIGHT = 600
const SUBPIXEL = 0.5

// The pieces that have a Copy of their own, and every block of the reply in order.
const partsOf = (page: Page): { pieces: Locator; blocks: Locator } => {
  const message = page.locator('[class~="group/message"]')
  return {
    pieces: message.locator('[class~="group/piece"]'),
    blocks: message.locator(':scope > *')
  }
}

const sidesOfEach = async (blocks: Locator): Promise<Sides[]> =>
  Promise.all((await blocks.all()).map(sides))

async function checkPieceCopy(page: Page): Promise<void> {
  const transcript = page.getByRole('region', { name: t('chat.transcript') })
  const { pieces, blocks } = partsOf(page)
  await expect(pieces).toHaveCount(2)
  await expect(transcript.getByText(t('chat.steps.one', { count: 1 }))).toBeVisible()
  for (const piece of await pieces.all()) {
    await piece.scrollIntoViewIfNeeded()
    const copy = piece.getByRole('button', { name: t('chat.copyReply'), exact: true })
    const strip = copy.locator('..')
    await sidebarOf(page).hover()
    await expect(strip).toHaveCSS('opacity', '0')
    const before = await sidesOfEach(blocks)
    // The real cursor reaches the hidden window and can take the hover away, so hover again.
    await expect(async () => {
      await piece.hover({ position: { x: 4, y: 4 } })
      await expect(strip).toHaveCSS('opacity', '1', { timeout: 1000 })
    }).toPass({ timeout: 15_000 })
    expect(await sidesOfEach(blocks)).toEqual(before)

    const button = await sides(copy)
    const own = await sides(piece)
    for (const block of before) expect(overlap(button, block)).toBe(false)
    expect(button.left).toBeGreaterThanOrEqual(own.right - SUBPIXEL)
    expect(button.right).toBeLessThanOrEqual((await sides(transcript)).right + SUBPIXEL)
    expect(Math.abs(button.top - own.top)).toBeLessThanOrEqual(4)
    expect(button.right - button.left).toBeLessThanOrEqual(16 + SUBPIXEL)

    // Small steps from the piece's last line across to the button, so a gap on the way would show.
    const lastLine = own.bottom - 2
    const middle = (button.left + button.right) / 2
    await expect(async () => {
      await page.mouse.move(own.right - 2, lastLine)
      await page.mouse.move(middle, lastLine, { steps: 30 })
      await page.mouse.move(middle, (button.top + button.bottom) / 2, { steps: 30 })
      expect(await piece.evaluate((element) => element.matches(':hover'))).toBe(true)
      await expect(strip).toHaveCSS('opacity', '1', { timeout: 1000 })
    }).toPass({ timeout: 15_000 })
  }
}

test(`the Copy of an earlier piece sits beside it, covers nothing and copies only that piece, also at ${WIDTH}px`, async () => {
  const launched = await launchOrchestrated(
    { 'package.json': JSON.stringify({ scripts: { test: 'true' } }) },
    () => undefined
  )
  const { page, app } = launched
  try {
    await openOrchestrator(page)
    await ask(page, 'PIECES', /Last piece\./)
    await expect(page.getByRole('button', { name: t('chat.stop') })).toHaveCount(0)
    await checkPieceCopy(page)

    // Parallel test copies share the system clipboard, so record what the app writes instead.
    const copied = await page.evaluateHandle(() => {
      const texts: string[] = []
      navigator.clipboard.writeText = async (text) => {
        texts.push(text)
      }
      return texts
    })
    const second = partsOf(page).pieces.nth(1)
    const copy = second.getByRole('button', { name: t('chat.copyReply'), exact: true })
    await sidebarOf(page).hover()
    await copy.focus()
    // Focus set by a script after a pointer action is not focus-visible; a key press makes it so.
    await page.keyboard.press('Shift+Tab')
    await page.keyboard.press('Tab')
    await expect(copy).toBeFocused()
    await expect(copy.locator('..')).toHaveCSS('opacity', '1')
    await page.keyboard.press('Enter')
    await expect(second.getByRole('button', { name: t('header.copied') })).toBeVisible()
    expect(await copied.jsonValue()).toEqual(['Second piece.'])

    await app.evaluate(
      ({ BrowserWindow }, [width, height]) =>
        BrowserWindow.getAllWindows()[0].setSize(width, height),
      [WIDTH, HEIGHT]
    )
    await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(WIDTH)
    await expect(
      page.getByRole('region', { name: t('orchestrator.tasks'), exact: true })
    ).toBeVisible()
    // Keyboard focus keeps a Copy shown and its tick renames it; the checks need both gone.
    await page.getByRole('textbox', { name: t('chat.composerLabel') }).focus()
    await expect(page.getByRole('button', { name: t('header.copied') })).toHaveCount(0)
    await checkPieceCopy(page)
  } finally {
    await close(launched)
  }
})
