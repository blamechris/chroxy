/**
 * Follow-mode controller (#7314): while `active`, the file the ACTIVE session's
 * agent touched is handed to `onFollow` once the burst of tool calls settles.
 * A call is heard only when it has FINISHED without error (see
 * `lib/tool-file-events.ts`): a refused or failed call never moves the view.
 *
 * - Off means off: with `active` false there is no subscription and no timer.
 * - Only the session shown in the dashboard is followed; a background
 *   session's tool calls are dropped.
 * - A burst opens only its latest file: each file-touching call restarts a
 *   trailing {@link FOLLOW_SETTLE_MS} timer, so twelve reads in two seconds
 *   produce one open, not twelve jumps.
 * - A call reported twice counts once.
 * - Deactivating (pause, off, a session switch) drops any pending open, so
 *   resuming follows the NEXT tool call and never jumps back to an old one.
 */
import { useEffect, useRef } from 'react'
import { useConnectionStore } from '../store/connection'
import { subscribeToolCalls } from '../lib/tool-file-events'
import { fileForToolCall, isFileEditTool, type ToolFileTarget } from '../lib/tool-file-target'

/** Quiet time after the latest file-touching tool call before it is opened. */
export const FOLLOW_SETTLE_MS = 400

/** Remembered tool-call ids, so a call reported twice is followed once. */
const SEEN_LIMIT = 200

export function useFollowMode(active: boolean, onFollow: (target: ToolFileTarget, edited: boolean) => void): void {
  const onFollowRef = useRef(onFollow)
  onFollowRef.current = onFollow
  const activeSessionId = useConnectionStore(s => s.activeSessionId)

  useEffect(() => {
    if (!active || !activeSessionId) return
    const seen = new Set<string>()
    let timer: ReturnType<typeof setTimeout> | null = null
    // Paths an EDITING call named inside the current burst: if any call that
    // targets the file finally shown was an edit, that file is read again.
    const editedInBurst = new Set<string>()
    const unsubscribe = subscribeToolCalls((event) => {
      // Only the session on screen moves the view.
      if (event.sessionId !== activeSessionId) return
      const target = fileForToolCall(event.tool, event.input)
      if (!target) return
      if (isFileEditTool(event.tool)) editedInBurst.add(target.path)
      if (event.toolUseId) {
        if (seen.has(event.toolUseId)) return
        if (seen.size >= SEEN_LIMIT) seen.clear()
        seen.add(event.toolUseId)
      }
      if (timer !== null) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = null
        const edited = editedInBurst.has(target.path)
        editedInBurst.clear()
        // The person may have switched sessions inside the settle window.
        if (useConnectionStore.getState().activeSessionId !== activeSessionId) return
        onFollowRef.current(target, edited)
      }, FOLLOW_SETTLE_MS)
    })
    return () => {
      unsubscribe()
      if (timer !== null) clearTimeout(timer)
    }
  }, [active, activeSessionId])
}
