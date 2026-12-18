/**
 * Per-request routing for `mcp_resource_content` replies (#6975).
 *
 * Choosing an MCP resource in the `@`-picker sends `mcp_resource_read` and waits
 * for its one answer. The wait is registered here under the request id the
 * daemon echoes, together with the session it was asked for and a deadline, so:
 *
 *   - a reply nobody is waiting for (the person cancelled, the session closed,
 *     or the answer came twice) is dropped and reaches no composer;
 *   - a reply that names a different session than the request was made for is
 *     dropped, never applied;
 *   - a request the daemon never answers is settled by the deadline with a
 *     refusal, so the composer is never stuck waiting.
 *
 * A request settles exactly once.
 */

export type McpResourceReadOutcome =
  | { ok: true; text: string; mimeType?: string; omittedBinaryParts: number }
  | { ok: false; error: string; code?: string }

type Settled = (outcome: McpResourceReadOutcome) => void

interface Pending {
  sessionId: string
  onSettled: Settled
  timer: ReturnType<typeof setTimeout>
}

/**
 * How long the dashboard waits for an answer: the daemon's own bound on one read
 * is 30 seconds, and this leaves room for the round trip before giving up.
 */
export const MCP_RESOURCE_READ_DEADLINE_MS = 40_000

const pending = new Map<string, Pending>()

/** Register one wait; returns an idempotent cancel (of this registration only) that settles nothing. */
export function registerMcpResourceRead(
  requestId: string,
  sessionId: string,
  onSettled: Settled,
  deadlineMs: number = MCP_RESOURCE_READ_DEADLINE_MS,
): () => void {
  // An id registered twice (a reused id): the older wait can never be answered
  // separately, so it is settled as refused rather than silently dropped.
  const previous = pending.get(requestId)
  if (previous) {
    clearTimeout(previous.timer)
    pending.delete(requestId)
    previous.onSettled({ ok: false, error: 'This request was replaced by a newer one.', code: 'superseded' })
  }
  const entry: Pending = {
    sessionId,
    onSettled,
    timer: setTimeout(() => {
      if (pending.get(requestId) !== entry) return
      pending.delete(requestId)
      onSettled({ ok: false, error: 'The daemon did not answer in time.', code: 'timeout' })
    }, deadlineMs),
  }
  pending.set(requestId, entry)
  // Each cancel forgets only the registration that returned it.
  return () => {
    if (pending.get(requestId) !== entry) return
    clearTimeout(entry.timer)
    pending.delete(requestId)
  }
}

/** Forget one wait without settling it (the person cancelled, or the session is gone). */
export function cancelMcpResourceRead(requestId: string): void {
  const entry = pending.get(requestId)
  if (!entry) return
  clearTimeout(entry.timer)
  pending.delete(requestId)
}

/**
 * Settle every wait with a refusal and forget it (disconnect / full reset), so
 * whatever is showing "fetching" stops doing so. Nothing hangs on a connection
 * that is gone.
 */
export function clearMcpResourceReads(): void {
  const entries = [...pending.values()]
  pending.clear()
  for (const entry of entries) {
    clearTimeout(entry.timer)
    entry.onSettled({ ok: false, error: 'The connection was closed before the resource arrived.', code: 'disconnected' })
  }
}

/** Waits still registered — for tests that assert the map cannot grow. */
export function pendingMcpResourceReadCount(): number {
  return pending.size
}

/**
 * Deliver one reply. Returns true when it settled a wait. A reply whose
 * `sessionId` is present and is not the one the request was made for is
 * dropped and leaves the wait in place for its own answer or its deadline.
 */
export function settleMcpResourceRead(
  requestId: string,
  replySessionId: string | undefined,
  outcome: McpResourceReadOutcome,
): boolean {
  const entry = pending.get(requestId)
  if (!entry) return false
  if (replySessionId !== undefined && replySessionId !== entry.sessionId) return false
  clearTimeout(entry.timer)
  pending.delete(requestId)
  entry.onSettled(outcome)
  return true
}
