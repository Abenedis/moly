import type { GithubAccount, StarOffer } from '../shared/types'
import { DAY_MS } from '../shared/sessions'
import { nextScene, STAR_SCENES, withShown, type StarScene } from '../shared/star-scenes'
import { ghHasStarred, ghStar } from './accounts/cli'
import type { CliCommand } from './agents/cli-command'
import type { StateStore } from './store'

const MOLY_REPO = 'molylab/moly'

const RETRY_MS = 60 * 60 * 1000
const MIN_GAP_DAYS = 2
const MAX_GAP_DAYS = 5

interface GithubStarDeps {
  store: StateStore
  gh: () => Promise<CliCommand>
  shellEnv: () => Promise<NodeJS.ProcessEnv>
  random: () => number
}

export class GithubStar {
  constructor(private readonly deps: GithubStarDeps) {}

  // null when it is not time to ask, an account already gave the star or GitHub answers for none.
  // Unless shown() follows, it is time again in an hour.
  async offer(): Promise<StarOffer | null> {
    const { githubStar, githubAccounts } = this.deps.store.get()
    const { starred, nextOfferAt } = githubStar
    if (starred || githubAccounts.length === 0) return null
    if (nextOfferAt !== null && Date.parse(nextOfferAt) > Date.now()) return null
    // Before the checks, so an account GitHub cannot answer for is not asked about at every focus.
    this.scheduleNext(RETRY_MS)
    const checked = await Promise.all(
      githubAccounts.map(async (account) => ({
        id: account.id,
        starred: await this.hasStarred(account)
      }))
    )
    if (checked.some((entry) => entry.starred)) {
      this.markStarred()
      return null
    }
    const accountIds = checked.filter((entry) => entry.starred === false).map(({ id }) => id)
    if (accountIds.length === 0) return null
    return { accountIds, scene: nextScene(STAR_SCENES, githubStar.shown, this.deps.random()) }
  }

  shown(scene: StarScene): void {
    const days = MIN_GAP_DAYS + this.deps.random() * (MAX_GAP_DAYS - MIN_GAP_DAYS)
    this.scheduleNext(days * DAY_MS)
    this.deps.store.update(({ githubStar }) => {
      githubStar.shown = withShown(STAR_SCENES, githubStar.shown, scene)
    })
  }

  async give(accountIds: string[]): Promise<string[]> {
    const [gh, env] = await Promise.all([this.deps.gh(), this.deps.shellEnv()])
    const accounts = this.deps.store
      .get()
      .githubAccounts.filter(({ id }) => accountIds.includes(id))
    const given = await Promise.all(
      accounts.map(async ({ id, ghConfigDir }) => {
        const gave = await ghStar(gh, ghConfigDir, MOLY_REPO, env).catch((error: unknown) => {
          // Among several, one failure must not hide the stars of the others.
          if (accountIds.length === 1) throw error
          console.error('Giving the GitHub star failed', error)
          return false
        })
        if (!gave) return []
        this.markStarred()
        return [id]
      })
    )
    return given.flat()
  }

  // Nobody asked for this check, so a failure is logged and the account is left out of the offer.
  private async hasStarred({ ghConfigDir }: GithubAccount): Promise<boolean | null> {
    try {
      const [gh, env] = await Promise.all([this.deps.gh(), this.deps.shellEnv()])
      return await ghHasStarred(gh, ghConfigDir, MOLY_REPO, env)
    } catch (error) {
      console.error('Checking the GitHub star failed', error)
      return null
    }
  }

  private scheduleNext(delayMs: number): void {
    this.deps.store.update((state) => {
      state.githubStar.nextOfferAt = new Date(Date.now() + delayMs).toISOString()
    })
  }

  private markStarred(): void {
    this.deps.store.update((state) => {
      state.githubStar = { ...state.githubStar, starred: true, nextOfferAt: null }
    })
  }
}
