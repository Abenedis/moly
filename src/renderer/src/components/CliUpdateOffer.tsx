import { useState } from 'react'
import type { UpdatableAgent } from '../../../shared/types'
import { agentName, oneLine } from '../format'
import { run, useMoly } from '../store'
import { t } from '../strings/t'
import { StatusGlyph } from './StatusGlyph'

// Shown where an outdated CLI stopped a session; once it is updated, main goes on with the session.
export function CliUpdateOffer({
  agent,
  sessionId
}: {
  agent: UpdatableAgent
  sessionId: string
}): React.JSX.Element {
  // The click may first wait for a check under way, which the status does not call an update.
  const [asked, setAsked] = useState(false)
  const updating = useMoly((store) => store.cliUpdateStatus?.updating.includes(agent) ?? false)
  const failure = useMoly((store) => store.cliUpdateStatus?.updates[agent].failure)
  if (asked || updating)
    return (
      <p role="status" className="mt-2 flex items-center gap-1.5 text-xs">
        <StatusGlyph state="running" />
        {t('updateCard.updating', { name: agentName(agent) })}
      </p>
    )
  const failed = failure?.duringUpdate ? failure.reason : null
  const update = (): void => {
    setAsked(true)
    run(
      window.moly.updateCli(agent).finally(() => setAsked(false)),
      sessionId
    )
  }
  return (
    <div className="mt-2 grid justify-items-start gap-2">
      {failed !== null && (
        <p className="text-xs [overflow-wrap:anywhere]">
          {t('settings.cliUpdates.failed', { reason: oneLine(failed) })}
        </p>
      )}
      <button type="button" className="btn btn-primary" onClick={update}>
        {t(failed === null ? 'updateCard.update' : 'updateCard.tryAgain')}
      </button>
    </div>
  )
}
