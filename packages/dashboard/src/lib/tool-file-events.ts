/**
 * A tiny live tool-call event bus (#7314, follow mode).
 *
 * The WebSocket message handler publishes a tool call here ONCE, when its
 * `tool_result` arrives and the call finished without error (never a denied,
 * failed or stopped call, never a history replay). A consumer subscribes only
 * while it wants them, so with no subscriber a publish costs one size check and
 * nothing else runs.
 *
 * The event carries the call's structured input: the result frame's own, else
 * the one the tool card was built with at `tool_start`, else the one the card
 * accumulated from `tool_input_delta` (BYOK / Anthropic-compatible).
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
