/**
 * A tiny live tool-call event bus (#7314, follow mode).
 *
 * The WebSocket message handler publishes every LIVE tool call here (never a
 * history replay); a consumer subscribes only while it wants them, so with no
 * subscriber a publish costs one size check and nothing else runs.
 *
 * A tool call can be published more than once: once at `tool_start`, and again
 * at `tool_result` for the providers whose start carries no input (Claude SDK /
 * CLI / BYOK learn the input only when the result lands). Consumers dedupe on
 * `toolUseId`.
 */

export interface ToolCallEvent {
  /** The session the call belongs to (null when the wire carried none). */
  sessionId: string | null
  toolUseId: string | null
  tool: string
  input: unknown
}

type Listener = (event: ToolCallEvent) => void

const listeners = new Set<Listener>()

/** True when anything is listening; lets the publisher skip building an event. */
export function hasToolCallListeners(): boolean {
  return listeners.size > 0
}

/** Subscribe; returns the unsubscribe function. */
export function subscribeToolCalls(listener: Listener): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function publishToolCall(event: ToolCallEvent): void {
  for (const listener of [...listeners]) {
    try {
      listener(event)
    } catch {
      // A broken consumer must never break message handling.
    }
  }
}
