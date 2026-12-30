import type { RefObject } from 'react'
import type { StarScene } from '../../../../shared/star-scenes'
import type { GithubAccount } from '../../../../shared/types'
import { plural, t } from '../../strings/t'
import { CheckMark } from '../CheckMark'
import { handle, listHandles, type StarGift } from './hooks'
import { StarShape } from './StarShape'

export type StarButton = 'give' | 'later'

export interface StarTextProps {
  scene: StarScene
  titleId: string
  accounts: GithubAccount[]
  gift: StarGift
  laterRef: RefObject<HTMLButtonElement | null>
  giveIconRef?: RefObject<SVGSVGElement | null>
  onHover?: (button: StarButton | null) => void
  onClose: () => void
}

export function StarText({
  scene,
  titleId,
  accounts,
  gift,
  laterRef,
  giveIconRef,
  onHover,
  onClose
}: StarTextProps): React.JSX.Element {
  const { ticked, givers, starred, busy, error, given, give } = gift
  const inRow = scene === 'fall'
  const several = givers.length > 1
  const giveButton = (
    <button
      type="button"
      className="btn btn-primary star-give"
      disabled={busy || given || ticked.length === 0}
      onClick={() => void give()}
      onPointerEnter={() => onHover?.('give')}
      onPointerLeave={() => onHover?.(null)}
    >
      <StarShape ref={giveIconRef} />
      {given ? doneLabel(inRow, several) : askLabel(inRow, ticked.length)}
    </button>
  )
  const laterButton = (
    <button
      ref={laterRef}
      type="button"
      className="btn btn-lg btn-ghost star-later"
      disabled={busy}
      onClick={onClose}
      onPointerEnter={() => onHover?.('later')}
      onPointerLeave={() => onHover?.(null)}
    >
      {t(starred ? 'star.close' : 'star.later')}
    </button>
  )
  return (
    <div className="star-text">
      <div aria-live="polite">
        <h2 id={titleId}>{t(`star.${scene}.${given ? 'thanks' : 'title'}`)}</h2>
        <p>
          {given && several
            ? t('star.several.thanks')
            : t(`star.${scene}.${given ? 'thanksBody' : 'body'}`)}
        </p>
      </div>
      {!inRow && giveButton}
      {accounts.length > 1 &&
        (given ? (
          givers.length > 0 && (
            <p className="star-from">{t('star.from', { logins: listHandles(givers) })}</p>
          )
        ) : (
          <AccountRow accounts={accounts} gift={gift} />
        ))}
      {error && (
        <p role="alert" className="mt-2.5 text-st-error">
          {error}
        </p>
      )}
      {inRow ? (
        <div className="star-actions">
          {giveButton}
          {laterButton}
        </div>
      ) : (
        laterButton
      )}
    </div>
  )
}

function askLabel(inRow: boolean, count: number): string {
  if (count > 1)
    return inRow ? t('star.several.send', { count }) : plural('star.several.give', count)
  return t(inRow ? 'star.send' : 'star.give')
}

function doneLabel(inRow: boolean, several: boolean): string {
  if (several) return t(inRow ? 'star.several.sent' : 'star.several.given')
  return t(inRow ? 'star.sent' : 'star.given')
}

function AccountRow({
  accounts,
  gift: { ticked, givers, toggle, busy }
}: {
  accounts: GithubAccount[]
  gift: StarGift
}): React.JSX.Element {
  return (
    <div className="star-accounts" role="group" aria-label={t('star.accounts')}>
      {accounts.map((account) => {
        const gave = givers.includes(account)
        const checked = gave || ticked.includes(account)
        return (
          <label key={account.id} className={gave ? 'is-given' : ''}>
            <input
              type="checkbox"
              checked={checked}
              disabled={busy || gave}
              onChange={() => toggle(account.id)}
            />
            <span>
              {gave ? <StarShape className="star-account-star" /> : <CheckMark checked={checked} />}
              {handle(account)}
            </span>
          </label>
        )
      })}
    </div>
  )
}
