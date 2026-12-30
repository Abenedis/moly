import { Check, Copy } from 'lucide-react'
import { useCopyFeedback } from '../../hooks'
import { t } from '../../strings/t'
import { copyRevealClasses } from './copy-reveal'

export function CopyPiece({ text }: { text: string }): React.JSX.Element {
  const { feedback, copy } = useCopyFeedback()
  const copied = feedback?.status === 'copied'
  const label = t(copied ? 'header.copied' : 'chat.copyReply')
  const Icon = copied ? Check : Copy
  return (
    <>
      {/* Touches the piece for its whole height, so the pointer reaches the button from any line.
          No wider than 16px: the column's padding must also clear an overlay scrollbar. */}
      <div className={`absolute inset-y-0 left-full w-4 ${copyRevealClasses.piece}`}>
        <button
          type="button"
          aria-label={label}
          title={label}
          className={`mt-0.5 flex size-4 items-center justify-center rounded hover:bg-fill ${copied ? 'text-st-done' : 'text-muted'}`}
          onClick={() => void copy(text)}
        >
          <Icon className="lucide size-3 text-current" aria-hidden="true" />
        </button>
      </div>
      {feedback?.status === 'failed' && (
        <p role="alert" className="text-[11px] text-st-error">
          {t('header.copyFailed')}
        </p>
      )}
    </>
  )
}
