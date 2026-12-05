/**
 * #9370 -- a replayed reply is cut around its tool cards where the LIVE client cut it.
 *
 * Live re-checks the sentence rule (`postToolSplit`) on every delta that arrives while a
 * tool card sits below the reply's bubble, so a sentence that finishes AFTER the call
 * splits at the delta that finds it complete. A replay has the whole text and the server's
 * `splits`; the server also records, on each split, the text length every later delta
 * arrived at (`boundaries`), and the layout applies the same rule at each, in order.
 *
 * Each case drives the real live handler (`sharedStreamDelta`) with a turn, records what a
 * server would record for it (the `record` helper below mirrors `SessionMessageHistory`;
 * the server's own test pins the same numbers), lays the one history entry out as a replay,
 * and requires the two layouts to be identical.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { sharedStreamDelta } from './handlers/stream'
import type { PendingDelta, StreamDeltaContext } from './handlers/stream'
import { layoutReplayedReplies } from './response-splits'
import { resetReplayReconcile } from './replay-reconcile'
import type { ChatMessage } from './types'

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

/** What the server records for the turn: the text, a split at each call that follows new text, and where each later delta arrived. */
function record(steps: Step[]): Recorded {
  let content = ''
  const splits: Recorded['splits'] = []
  for (const step of steps) {
    if (typeof step === 'string') {
      const last = splits.at(-1)
      if (step.length > 0 && last && content.length > last.at) (last.boundaries ??= []).push(content.length)
      content += step
    } else if (content.length > (splits.at(-1)?.at ?? 0)) {
      splits.push({ at: content.length, toolUseId: step.tool })
    }
  }
  return { content, splits }
}

/** Replay: the entry arrives after its tool rows, carrying the recorded splits, and is laid out when the replay ends. */
function replay(steps: Step[], strip = false): string[][] {
  const { content, splits } = record(steps)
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

  const T1 = { tool: 'tu1' }
  const T2 = { tool: 'tu2' }
  const cases: Array<[string, Step[], string[][]]> = [
    ['the issue: "Let me", a tool, " finish." then " Next."',
      ['Let me', T1, ' finish.', ' Next.'], [['Let me finish.'], ['tu1'], [' Next.']]],
    ['accepted on the 2nd delta after the call',
      ['Let me', T1, ' finish.', ' Next.', ' More.'], [['Let me finish.'], ['tu1'], [' Next. More.']]],
    ['accepted on the 3rd delta after the call',
      ['Let me', T1, ' fin', 'ish.', ' Next.'], [['Let me finish.'], ['tu1'], [' Next.']]],
    ['accepted on the 4th delta after the call',
      ['Let me', T1, ' fi', 'ni', 'sh.', ' Next.'], [['Let me finish.'], ['tu1'], [' Next.']]],
    ['accepted on the 1st (the call itself ends a sentence)',
      ['Done.', T1, ' Next.'], [['Done.'], ['tu1'], [' Next.']]],
    ['no later delta is accepted: the whole reply stays above the card',
      ['Let me', T1, ' keep', ' going', ' on'], [['Let me keep going on'], ['tu1']]],
    ['the sentence ends on the last delta: nothing follows it, so nothing splits',
      ['Let me', T1, ' finish.'], [['Let me finish.'], ['tu1']]],
    ['two tools: the first splits on a later delta, the second sits below the new bubble',
      ['Let me', T1, ' finish.', ' Next', T2, ' step.', ' Last.'], [['Let me finish.'], ['tu1'], [' Next step.'], ['tu2'], [' Last.']]],
    ['two tools: the first never splits, the second splits on a later delta',
      ['Let me', T1, ' go', T2, ' on.', ' Last.'], [['Let me go on.'], ['tu1'], ['tu2'], [' Last.']]],
    ['two tools in a row (no text between): one split, below both',
      ['Let me', T1, T2, ' finish.', ' Next.'], [['Let me finish.'], ['tu1'], ['tu2'], [' Next.']]],
    ['a sentence-ending call, then a mid-sentence call, then the sentence ends on a later delta',
      ['One.', T1, ' Two', T2, ' is', ' here.', ' Three.'], [['One.'], ['tu1'], [' Two is here.'], ['tu2'], [' Three.']]],
  ]

  it.each(cases)('%s', (_name, steps, expected) => {
    expect(live(steps)).toEqual(expected)
    expect(replay(steps)).toEqual(live(steps))
  })

  it('an older server\'s entry (no boundaries) still lays out as before: the sentence that finished after the call stays above it', () => {
    const steps: Step[] = ['Let me', T1, ' finish.', ' Next.']
    expect(live(steps)).toEqual([['Let me finish.'], ['tu1'], [' Next.']])
    expect(replay(steps, true)).toEqual([['Let me finish. Next.'], ['tu1']])
  })

  it('boundaries only add checkpoints: a split the call itself accepts is the same with or without them', () => {
    const steps: Step[] = ['Done.', T1, ' Next.', ' More.']
    expect(replay(steps, true)).toEqual(replay(steps))
  })
})
