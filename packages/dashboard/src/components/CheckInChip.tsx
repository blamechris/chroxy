/**
 * CheckInChip — soft inactivity check-in prompt (#3899).
 *
 * Renders when the server has fired an `inactivity_warning` for the
 * active session and not yet been dismissed by activity or by a fresh
 * user input. Shows elapsed silence ("Agent quiet for Nm ago") and a
 * one-click button that sends the server-supplied prefab text through
 * the normal user-input path.
 *
 * Replaces the pre-#3899 hard kill at 30 min — sending the prefab
 * resets the activity timer server-side and clears the warning client-
 * side (the activity-event branch in message-handler.ts wipes the
 * `inactivityWarning` field on the next stream/tool/result event).
 */
import { useEffect, useId, useState } from 'react'
import { useConnectionStore } from '../store/connection'
import { checkInChipLabel, deriveCheckInReason, formatElapsedSince } from '@chroxy/store-core'
import { describedBy } from './DisabledReason'

export function CheckInChip() {
  // Each `inactivity_warning` from the server replaces the slot with a
  // fresh object — referential equality (Zustand's default) is the right
  // selector contract here. No need for shallow comparison.
  const warning = useConnectionStore((s) => {
    const id = s.activeSessionId
    return id ? s.sessionStates[id]?.inactivityWarning ?? null : null
  })
  const sendInput = useConnectionStore((s) => s.sendInput)
  const connectionPhase = useConnectionStore((s) => s.connectionPhase)
  const isConnected = connectionPhase === 'connected'
  const statusId = useId()

  // Re-render once per second so the "Nm ago" label stays current
  // while the warning is outstanding. The warning is cleared by the
  // store on activity, so this only ticks during genuine silence.
  const [, setTick] = useState(0)
  useEffect(() => {
    if (!warning) return
    const id = window.setInterval(() => setTick((n) => n + 1), 1000)
    return () => window.clearInterval(id)
  }, [warning])

  if (!warning) return null

  // Total silence shown to the user = the server-reported `idleMs`
  // (already accumulated when the warning fired) PLUS however long
  // we've held the warning client-side. Keeps the label monotonically
  // increasing — server says "30m of silence", chip shows 30m + 12s,
  // not 12s.
  const heldFor = Math.max(0, Date.now() - warning.receivedAt)
  const totalIdle = warning.idleMs + heldFor
  // #8222: the button is disabled only while the client is not connected. Say
  // so in the chip's own label (compact row: no second line) and in the
  // status text, instead of leaving a greyed-out button unexplained.
  const disabledReason = deriveCheckInReason(connectionPhase)

  const handleCheckIn = () => {
    if (!isConnected) return
    sendInput(warning.prefab)
  }

  // The chip's only stable announcement is its initial appearance:
  // "Agent has gone quiet — Status update?". The elapsed text ticks
  // every second, which would spam an `aria-live="polite"` region.
  // Keep the live announcement on a fixed-text sibling (rendered once
  // per warning, not once per tick) and mark the elapsed counter
  // `aria-hidden` so it stays visual-only. Screen readers still hear
  // the prompt + button, plus the button's stable aria-label.
  return (
    <div className="check-in-chip">
      <span id={disabledReason ? statusId : undefined} className="check-in-chip__sr" role="status" aria-live="polite">
        {disabledReason ? `Agent has gone quiet. ${disabledReason}` : `Agent has gone quiet. ${warning.prefab}`}
      </span>
      <span className="check-in-chip__dot" aria-hidden="true" />
      <span className="check-in-chip__label" aria-hidden="true">
        {checkInChipLabel(formatElapsedSince(totalIdle), disabledReason)}
      </span>
      <button
        type="button"
        className="check-in-chip__action"
        onClick={handleCheckIn}
        disabled={!isConnected}
        aria-describedby={describedBy(statusId, disabledReason)}
        aria-label={`Send check-in: ${warning.prefab}`}
      >
        {warning.prefab}
      </button>
    </div>
  )
}
