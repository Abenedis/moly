import { useEffect, useState, type AnimationEvent, type RefObject } from 'react'
import type { GithubAccount } from '../../../../shared/types'
import { reducedMotion } from '../../dom'
import { failure } from '../../format'
import { useMoly, type StarAnswer } from '../../store'
import { listNames, t } from '../../strings/t'
import { burst, fly } from './effects'

export interface StarGift {
  // The accounts a click on the button gives the star from.
  ticked: GithubAccount[]
  givers: GithubAccount[]
  // Some account gave its star, even one since removed from Moly.
  starred: boolean
  toggle: (accountId: string) => void
  busy: boolean
  error: string | null
  // Every ticked account gave its star: the scene ends.
  given: boolean
  give: () => Promise<void>
}

export const handle = ({ login }: GithubAccount): string => `@${login}`

export const listHandles = (accounts: GithubAccount[]): string => listNames(accounts.map(handle))

const answer = (change: Partial<StarAnswer>): void =>
  useMoly.setState(({ starAnswer }) => ({ starAnswer: { ...starAnswer, ...change } }))

// Kept in the store: a card stays open while a language switch draws the window anew.
export function useStarGift(accounts: GithubAccount[]): StarGift {
  const { untickedIds, givenIds, refusedIds, busy, error } = useMoly((store) => store.starAnswer)
  const starred = givenIds.length > 0
  // From the accounts still in Moly: one can be removed while the question is up.
  const givers = accounts.filter(({ id }) => givenIds.includes(id))
  const refusing = accounts.filter(({ id }) => refusedIds.includes(id))
  // The last account left has no checkbox to tick it again. After a star it may stay unticked.
  const lastCounts = accounts.length === 1 && (!starred || refusing.length > 0)
  const ticked = accounts.filter(
    ({ id }) => !givenIds.includes(id) && (lastCounts || !untickedIds.includes(id))
  )
  const given = starred && !busy && refusing.length === 0 && ticked.length === 0

  const give = async (): Promise<void> => {
    const asked = ticked.map(({ id }) => id)
    answer({ busy: true, error: null })
    try {
      const gave = await window.moly.giveStars(asked)
      answer({
        busy: false,
        givenIds: [...givenIds, ...gave],
        refusedIds: asked.filter((id) => !gave.includes(id))
      })
    } catch (error) {
      answer({ busy: false, refusedIds: asked, error: failure(error, t('star.unexpected')) })
    }
  }
  const refusal = refusing.length > 0 ? t('star.failed', { logins: listHandles(refusing) }) : null

  return {
    ticked,
    givers,
    starred,
    toggle: (id) =>
      answer({
        untickedIds: untickedIds.includes(id)
          ? untickedIds.filter((other) => other !== id)
          : [...untickedIds, id]
      }),
    busy,
    error: busy || given ? null : (error ?? refusal),
    given,
    give
  }
}

// Plays the scene's leaving animation before onClose.
export function useLeaving(onClose: () => void): {
  leaving: boolean
  leave: () => void
  onAnimationEnd: (event: AnimationEvent) => void
} {
  const [leaving, setLeaving] = useState(false)
  return {
    leaving,
    leave: () => {
      if (reducedMotion()) onClose()
      else setLeaving(true)
    },
    onAnimationEnd: ({ animationName }) => {
      if (animationName === 'star-leave') onClose()
    }
  }
}

export function useBurst(from: RefObject<Element | null>, active: boolean, count: number): void {
  useEffect(() => {
    if (active && from.current) return burst(from.current, count)
    return undefined
  }, [from, active, count])
}

// For a star that a CSS animation of the scene brings to its place: call onEnd when it ends. Under
// reduced motion it never plays, so the star counts as landed once given.
export function useLanding(
  star: RefObject<Element | null>,
  given: boolean,
  sparks: number
): { landed: boolean; onEnd: () => void } {
  const [ended, setEnded] = useState(false)
  const landed = given && (ended || reducedMotion())
  useBurst(star, landed, sparks)
  return { landed, onEnd: () => setEnded(true) }
}

// Once active, a star flies from one element to the other and bursts there. True after it lands.
export function useStarFlight(
  from: RefObject<Element | null>,
  to: RefObject<Element | null>,
  active: boolean,
  { duration, sparks }: { duration: number; sparks: number }
): boolean {
  const [landed, setLanded] = useState(false)
  useEffect(() => {
    if (active && from.current && to.current)
      return fly(from.current, to.current, duration, () => setLanded(true))
    return undefined
  }, [from, to, active, duration])
  useBurst(to, landed, sparks)
  return landed
}

const clamp = (value: number): number => Math.max(-1, Math.min(1, value))

// Moly's eyes follow the pointer over the scene: star.css reads where to look from the two properties.
export function usePointerLook(ref: RefObject<HTMLElement | null>, active: boolean): void {
  useEffect(() => {
    if (!active || reducedMotion()) return
    const look = ({ clientX, clientY }: PointerEvent): void => {
      const scene = ref.current
      if (!scene) return
      const { left, top, width, height } = scene.getBoundingClientRect()
      const x = clamp((clientX - left - width / 2) / (width / 2))
      const y = clamp((clientY - top) / (height / 2))
      scene.style.setProperty('--star-look-x', x.toFixed(3))
      scene.style.setProperty('--star-look-y', y.toFixed(3))
    }
    window.addEventListener('pointermove', look)
    return () => window.removeEventListener('pointermove', look)
  }, [ref, active])
}
