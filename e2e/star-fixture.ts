import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { defaultState } from '../src/main/store'
import { STAR_SCENES, type StarScene } from '../src/shared/star-scenes'
import { fixtureBin, fixturePath } from './host'

// The second login is as long as GitHub allows.
export const FIVE_LOGINS = [
  'home',
  'margaret-hamilton-of-the-apollo-program',
  'work',
  'acme-release-bot',
  'side-projects'
]

// The file in the account's gh folder that holds what the fake gh answers about its star.
export const starStub = (dir: string, login: string): string => join(dir, 'gh', login, '.stub-star')

// Every other scene of the round was shown, so this one is offered as soon as Moly starts. The fake
// gh answers for the accounts, so no star reaches GitHub.
export async function seedStarScene(
  dir: string,
  scene: StarScene,
  logins: string[]
): Promise<NodeJS.ProcessEnv> {
  const state = defaultState()
  state.settings.language = 'en'
  state.githubStar.shown = STAR_SCENES.filter((other) => other !== scene)
  for (const login of logins) {
    const ghConfigDir = join(dir, 'gh', login)
    await mkdir(ghConfigDir, { recursive: true })
    await writeFile(starStub(dir, login), '404')
    state.githubAccounts.push({ id: login, login, ghConfigDir, createdAt: '2026-01-01T00:00:00Z' })
  }
  await mkdir(join(dir, 'user-data'), { recursive: true })
  await writeFile(join(dir, 'user-data', 'state.json'), JSON.stringify(state))
  return { MOLY_RESOLVING_SHELL_ENV: '1', PATH: fixturePath([fixtureBin()]) }
}

// The test window is hidden and never has the focus an offer waits for. Only a waiting offer asks
// document.hasFocus(), once at each look for a quiet moment, so the count shows that it is looking.
export const giveStarFocus = (page: Page): Promise<void> =>
  page.evaluate(() => {
    let looks = 0
    Object.assign(document, {
      hasFocus: () => {
        document.documentElement.dataset.starLooks = String(++looks)
        return true
      }
    })
  })

export const starLooks = (page: Page): Promise<number> =>
  page.evaluate(() => Number(document.documentElement.dataset.starLooks ?? 0))
