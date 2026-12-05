/**
 * #9370 -- a replayed reply is cut around its tool cards where the LIVE client cut it.
 *
 * Live re-checks the sentence rule (`postToolSplit`) on every delta that arrives while a
 * tool card sits below the reply's bubble, so a sentence that finishes AFTER the call
 * splits at the delta that finds it complete. A replay has the whole text and the server's
 * `splits`; the server also records, on each split, the text length every later delta
 * arrived at (`boundaries`), and the layout applies the same rule at each, in order.
 *
 * Each case drives the real live handler (`sharedStreamDelta`) with a turn, takes what the
 * server records for it from the shared case file (`response-splits-parity-data.ts`; the
 * server's own test drives the same steps through the REAL `SessionMessageHistory` and
 * requires that output to equal it, #9523), lays the one history entry out as a replay, and
 * requires the two layouts to be identical.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { sharedStreamDelta } from './handlers/stream'
import type { PendingDelta, StreamDeltaContext } from './handlers/stream'
import { layoutReplayedReplies } from './response-splits'
import { resetReplayReconcile } from './replay-reconcile'
import type { ChatMessage } from './types'
import { RESPONSE_SPLITS_PARITY_DATA } from './contract-fixtures/response-splits-parity-data'

const SID = 's1'
type Step = string | { tool: string }

/** Live: what the client renders after the turn, as [text] / [tool id] rows. */
function live(steps: Step[]): string[][] {
  let messages: ChatMessage[] = [{ id: 'm1', type: 'response', content: '', timestamp: 1 }]
  const pendingDeltas = new Map<string, PendingDelta>()
  const ctx: StreamDeltaContext = {
    activeSessionId: SID,
    pendingDeltas,
    deltaIdRemaps: new Map(),
    postPermissionSplits: new Set(),
    getSessionMessages: (id) => (id === SID ? messages : null),
    getFlatMessages: () => [],
    appendTerminalDelta: () => {},
    reorderEmptyResponseSlot: () => {},
    appendResponseSlot: (id, slot) => { if (id === SID) messages = [...messages, slot] },
    peelSlotContent: () => {},
    scheduleFlush: () => {},
  }
  const flush = () => {
    for (const [id, { delta }] of pendingDeltas) {
      messages = messages.map((m) => (m.id === id && m.type === 'response' ? { ...m, content: m.content + delta } : m))
    }
    pendingDeltas.clear()
  }
  for (const step of steps) {
    if (typeof step === 'string') {
      sharedStreamDelta({ sessionId: SID, messageId: 'm1', delta: step }, ctx)
      flush()
    } else {
      messages = [...messages, { id: step.tool, type: 'tool_use', content: 'x', toolUseId: step.tool, timestamp: 1 } as ChatMessage]
    }
  }
  return rows(messages)
}

const rows = (messages: readonly ChatMessage[]): string[][] =>
  messages
    .filter((m) => !(m.type === 'response' && m.content === ''))
    .map((m) => (m.type === 'response' ? [m.content] : [m.toolUseId ?? m.type]))

type Recorded = { content: string; splits: Array<{ at: number; toolUseId: string; boundaries?: number[] }> }
type ParityCase = { name: string; steps: Step[]; recorded: Recorded; rows: string[][] }
const CASES = (RESPONSE_SPLITS_PARITY_DATA as unknown as { cases: ParityCase[] }).cases

/** Replay: the entry arrives after its tool rows, carrying the recorded splits, and is laid out when the replay ends. */
function replay(steps: Step[], recorded: Recorded, strip = false): string[][] {
  const { content, splits } = recorded
  const tools = steps.filter((s): s is { tool: string } => typeof s !== 'string').map((s) => s.tool)
  const carried = strip ? splits.map(({ at, toolUseId }) => ({ at, toolUseId })) : splits
  const input: ChatMessage[] = [
    { id: 'u1', type: 'user_input', content: 'go', timestamp: 0 },
    ...tools.map((t) => ({ id: t, type: 'tool_use', content: 'x', toolUseId: t, timestamp: 1 }) as ChatMessage),
    { id: 'm1', type: 'response', content, timestamp: 5, ...(carried.length ? { responseSplits: carried } : null) },
  ]
  return rows(layoutReplayedReplies(input) ?? input).filter((r) => r[0] !== 'user_input')
}

describe('a replayed reply splits where the live client split it (#9370)', () => {
  beforeEach(() => resetReplayReconcile({ clearCursors: true }))
  afterEach(() => resetReplayReconcile({ clearCursors: true }))

  it('has the cases it is named for', () => {
    expect(CASES.length).toBeGreaterThanOrEqual(11)
  })

  it.each(CASES.map((c): [string, ParityCase] => [c.name, c]))('%s', (_name, c) => {
    expect(live(c.steps)).toEqual(c.rows)
    expect(replay(c.steps, c.recorded)).toEqual(live(c.steps))
  })

  it('an older server\'s entry (no boundaries) still lays out as before: the sentence that finished after the call stays above it', () => {
    const c = CASES[0]
    expect(live(c.steps)).toEqual([['Let me finish.'], ['tu1'], [' Next.']])
    expect(replay(c.steps, c.recorded, true)).toEqual([['Let me finish. Next.'], ['tu1']])
  })

  it('boundaries only add checkpoints: a split the call itself accepts is the same with or without them', () => {
    const steps: Step[] = ['Done.', { tool: 'tu1' }, ' Next.', ' More.']
    // what the server records for it: one split at the call, one boundary at the second delta
    const recorded: Recorded = { content: 'Done. Next. More.', splits: [{ at: 5, toolUseId: 'tu1', boundaries: [11] }] }
    expect(replay(steps, recorded, true)).toEqual(replay(steps, recorded))
  })
})
