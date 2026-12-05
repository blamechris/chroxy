/**
 * EarlierHistoryNote -- #9541
 *
 * The line a taken-over conversation opens its earlier turns with ("Earlier in
 * this conversation ...") and closes them with ("Taken over in Chroxy. New turns
 * follow."), or the only line it holds when those turns could not be loaded.
 * Rendered by `useMessageRenderer` for the `type: 'system'` row store-core marks
 * `earlierHistory` (the chat pipeline lets exactly these `system` rows through).
 *
 * A status line, not a control: `role="note"`, no tap target.
 */
import { EARLIER_HISTORY_NOTE_TESTID } from '@chroxy/store-core'

export function EarlierHistoryNote({ text }: { text: string }) {
  return (
    <div className="earlier-history-note" data-testid={EARLIER_HISTORY_NOTE_TESTID} role="note">
      {text}
    </div>
  )
}
