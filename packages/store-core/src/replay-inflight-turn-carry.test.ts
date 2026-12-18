/**
 * #8965 -- in-progress turn content that is NOT named by `streamingMessageId`
 * must also survive a FULL replay swap: a response split at a permission
 * boundary, a response whose `stream_end` lands inside the replay window, and a
 * pending `tool_use` card. Each is absent from the server snapshot the replay
 * delivers, so the swap used to discard it with the pre-replay prefix.
 *
 * Shared by the app and the dashboard; the rule extends #8960's carry in
 * `reconcileReplayEnd` rather than adding a second path.
 */
import { describe, it, expect, afterEach } from 'vitest'
import {
  reconcileReplayStart,
  reconcileReplayEnd,
  replayDedupCache,
  resetReplayReconcile,
  dropReplaySessionState,
  noteStreamOpen,
  noteStreamClosed,
  noteTurnEnded,
  MAX_OPEN_STREAMS_PER_SESSION,
} from './replay-reconcile'
import { handleStreamStart, handleStreamEnd, handleResultUsage, handleToolStart } from './handlers/stream'
import type { ReplayEndLiveState } from './replay-reconcile'
import type { ChatMessage } from './types'

const SID = 's1'

const response = (id: string, content: string): ChatMessage => ({
  id,
  type: 'response',
  content,
  timestamp: 1,
})

const userInput = (id: string): ChatMessage => ({ id, type: 'user_input', content: 'go', timestamp: 1 })

const tool = (id: string, toolUseId: string): ChatMessage =>
  ({ id, type: 'tool_use', content: 'ls', tool: 'Bash', toolUseId, timestamp: 1 }) as ChatMessage

/** Drive the stream_start path the clients use, so the ledger is fed as in production. */
function streamStart(messages: ChatMessage[], id: string): ChatMessage[] {
  const out = handleStreamStart({ messageId: id, sessionId: SID }, SID, messages)
  return out.isNewMessage ? [...messages, out.newMessage as ChatMessage] : messages
}

/** A full replay whose frames deliver only `replayed`; `during` runs inside the window. */
function fullReplay(
  messages: ChatMessage[],
  replayed: ChatMessage[],
  live: ReplayEndLiveState,
  during: () => void = () => undefined,
  startLive: { turnInFlight?: boolean } = {},
): ChatMessage[] {
  reconcileReplayStart(SID, true, messages, undefined, startLive)
  let current = messages
  for (const entry of replayed) {
    const cache = replayDedupCache(SID, current) as ChatMessage[]
    if (!cache.some((m) => m.id === entry.id)) current = [...current, entry]
  }
  during()
  const { swappedMessages } = reconcileReplayEnd(SID, current, undefined, live)
  return (swappedMessages as ChatMessage[] | null) ?? current
}

describe('in-flight turn content across a full replay swap (#8965)', () => {
  afterEach(() => resetReplayReconcile({ clearCursors: true }))

  describe('permission-boundary split', () => {
    // The split nulls `streamingMessageId`; the response is still open server-side.
    it('keeps the pre-permission response text', () => {
      let before: ChatMessage[] = [response('old-1', 'earlier')]
      before = streamStart(before, 'live-1')
      before = before.map((m) => (m.id === 'live-1' ? { ...m, content: 'text before the prompt' } : m))
      const swapped = fullReplay(before, [response('old-1', 'earlier')], { streamingMessageId: null, turnInFlight: true })
      expect(swapped.map((m) => m.id)).toEqual(['old-1', 'live-1'])
      expect(swapped[1]!.content).toBe('text before the prompt')
    })

    it('does not duplicate it when the replay already holds the response', () => {
      let before: ChatMessage[] = streamStart([], 'live-1')
      before = before.map((m) => ({ ...m, content: 'partial' }))
      const swapped = fullReplay(before, [response('live-1', 'whole response')], { streamingMessageId: null, turnInFlight: true })
      expect(swapped.map((m) => [m.id, m.content])).toEqual([['live-1', 'whole response']])
    })

    it('follows a collision remap: stream_end closes the resolved row, not the wire id', () => {
      const collided: ChatMessage[] = [{ ...tool('msg-1', 'tu-1'), toolResult: 'done' } as ChatMessage]
      const out = handleStreamStart({ messageId: 'msg-1', sessionId: SID }, SID, collided)
      expect(out.streamingMessageId).not.toBe('msg-1')
      const rows = [...collided, out.newMessage as ChatMessage]
      handleStreamEnd({ messageId: 'msg-1', sessionId: SID }, SID)
      const swapped = fullReplay(rows, [], { streamingMessageId: null, turnInFlight: true })
      expect(swapped).toEqual([])
    })
  })

  describe('stream_end inside the replay window', () => {
    it('keeps a response whose stream_end lands between start and end', () => {
      let before: ChatMessage[] = streamStart([response('old-1', 'earlier')], 'live-1')
      before = before.map((m) => (m.id === 'live-1' ? { ...m, content: 'finished text' } : m))
      const swapped = fullReplay(before, [response('old-1', 'earlier')], { streamingMessageId: null }, () => {
        handleStreamEnd({ messageId: 'live-1', sessionId: SID }, SID)
      })
      expect(swapped.map((m) => m.id)).toEqual(['old-1', 'live-1'])
      expect(swapped[1]!.content).toBe('finished text')
    })

    it('does not duplicate it when the snapshot already held the finished response', () => {
      const before = streamStart([], 'live-1')
      const swapped = fullReplay(before, [response('live-1', 'finished text')], { streamingMessageId: null }, () => {
        handleStreamEnd({ messageId: 'live-1', sessionId: SID }, SID)
      })
      expect(swapped.map((m) => [m.id, m.content])).toEqual([['live-1', 'finished text']])
    })

    it('is consumed by the window: a later swap does not resurrect the ended response', () => {
      // live-2 stays open throughout, so the session's ledger entry outlives the first window.
      const before = streamStart(streamStart([], 'live-1'), 'live-2')
      fullReplay(before, [], { streamingMessageId: null }, () => {
        handleStreamEnd({ messageId: 'live-1', sessionId: SID }, SID)
      })
      // The server has persisted live-1 by now; a second swap whose replay lacks it is authoritative.
      const second = fullReplay(before, [], { streamingMessageId: null, turnInFlight: true })
      expect(second.map((m) => m.id)).toEqual(['live-2'])
    })
  })

  describe('a stream_end outside any window', () => {
    it('leaves the ledger: a later swap that lacks the (trimmed) response drops it', () => {
      const before = streamStart([], 'old-1')
      handleStreamEnd({ messageId: 'old-1', sessionId: SID }, SID)
      expect(fullReplay(before, [], { streamingMessageId: null })).toEqual([])
    })
  })

  describe('a stream whose stream_end was missed (stale open stream)', () => {
    const stale = () => {
      let before: ChatMessage[] = streamStart([response('old-1', 'earlier')], 'live-1')
      before = before.map((m) => (m.id === 'live-1' ? { ...m, content: 'partial' } : m))
      return before
    }

    it('is carried while the turn is still in flight', () => {
      const swapped = fullReplay(stale(), [response('old-1', 'earlier')], { streamingMessageId: null, turnInFlight: true })
      expect(swapped.map((m) => m.id)).toEqual(['old-1', 'live-1'])
    })

    it('is not carried once agent_idle ended the turn', () => {
      const before = stale()
      noteTurnEnded(SID)
      // turnInFlight true on purpose: only the ledger clear (a) is under test.
      const swapped = fullReplay(before, [response('old-1', 'earlier')], { streamingMessageId: null, turnInFlight: true })
      expect(swapped.map((m) => m.id)).toEqual(['old-1'])
    })

    it('is not carried once a result ended the turn', () => {
      const before = stale()
      handleResultUsage({ sessionId: SID }, SID)
      const swapped = fullReplay(before, [response('old-1', 'earlier')], { streamingMessageId: null, turnInFlight: true })
      expect(swapped.map((m) => m.id)).toEqual(['old-1'])
    })

    it('is not carried when the session is idle, even though no turn end was seen', () => {
      // Only the turnInFlight gate (b) is under test: the ledger still holds it.
      const swapped = fullReplay(stale(), [response('old-1', 'earlier')], { streamingMessageId: null, turnInFlight: false })
      expect(swapped.map((m) => m.id)).toEqual(['old-1'])
    })

    it('daemon-restart shape: no stream_end, reconnect, full swap once the server reports idle', () => {
      const before = stale()
      resetReplayReconcile() // the reconnect: cursors and open streams survive it
      const swapped = fullReplay(before, [response('old-1', 'earlier')], { streamingMessageId: null, turnInFlight: false })
      expect(swapped.map((m) => m.id)).toEqual(['old-1'])
    })

    it('a result replayed inside an open window (stamped with historySeq) ends nothing', () => {
      const before = stale()
      fullReplay(before, [response('old-1', 'earlier')], { streamingMessageId: null, turnInFlight: true }, () => {
        handleResultUsage({ sessionId: SID, historySeq: 3 }, SID)
      })
      // The next window still sees the stream open: the replayed result deferred nothing.
      const next = fullReplay(before, [response('old-1', 'earlier')], { streamingMessageId: null, turnInFlight: true })
      expect(next.map((m) => m.id)).toEqual(['old-1', 'live-1'])
    })

    it('a replayed result with NO historySeq (JSONL slice, `replayed: true`) ends nothing; two swaps keep the stream', () => {
      const before = stale()
      // Pass 1: JSONL full history carrying the daemon-written interrupted-turn marker, unstamped.
      fullReplay(before, [response('old-1', 'earlier')], { streamingMessageId: null, turnInFlight: true }, () => {
        handleResultUsage({ sessionId: SID, turnOutcome: 'interrupted', replayed: true }, SID)
      }, { turnInFlight: true })
      // Pass 2: the ring replay of a later switch_session.
      const second = fullReplay(before, [response('old-1', 'earlier')], { streamingMessageId: null, turnInFlight: true })
      expect(second.map((m) => m.id)).toEqual(['old-1', 'live-1'])
    })

    it('agent_idle inside an open window is ignored (it may be the synthesized one)', () => {
      const before = stale()
      fullReplay(before, [], { streamingMessageId: null, turnInFlight: true }, () => noteTurnEnded(SID, 'agent_idle'))
      const next = fullReplay(before, [], { streamingMessageId: null, turnInFlight: true })
      expect(next.map((m) => m.id)).toContain('live-1')
    })

    it('a LIVE turn end inside the window is deferred to its close, not lost (S-1)', () => {
      let before = stale()
      // window 1: a live session_activity{isBusy:false} lands inside it
      fullReplay(before, [response('old-1', 'earlier')], { streamingMessageId: null, turnInFlight: true }, () => noteTurnEnded(SID))
      // then turn B starts and a full swap runs mid-B
      before = streamStart(before, 'turn-b')
      const swapped = fullReplay(before, [response('old-1', 'earlier')], { streamingMessageId: null, turnInFlight: true })
      expect(swapped.map((m) => m.id)).toEqual(['old-1', 'turn-b'])
    })

    it('a stream opened AFTER the live turn end inside the window is left open', () => {
      const before = stale()
      let after: ChatMessage[] = before
      fullReplay(before, [response('old-1', 'earlier')], { streamingMessageId: null, turnInFlight: true }, () => {
        noteTurnEnded(SID)
        after = streamStart(before, 'turn-b')
      })
      const swapped = fullReplay(after, [response('old-1', 'earlier')], { streamingMessageId: null, turnInFlight: true })
      expect(swapped.map((m) => m.id)).toEqual(['old-1', 'turn-b'])
    })
  })

  describe('a replayed result + agent_idle inside the window (mid-turn reconnect)', () => {
    // The server sends agent_idle after EVERY replayed result entry; that flips the
    // live isIdle, so the turn flag must come from the window's start.
    const midTurn = () => streamStart([response('old-1', 'earlier')], 'live-1')

    it('carries the in-flight stream: captured turnInFlight survives replayed idle frames', () => {
      const swapped = fullReplay(
        midTurn(),
        [userInput('hist-u'), response('hist-r', 'old reply')],
        { streamingMessageId: null, turnInFlight: false }, // what isIdle reads after the replayed agent_idle
        () => {
          handleResultUsage({ sessionId: SID }, SID) // replayed result entry
          noteTurnEnded(SID) // dispatchAgentIdle, replayed
        },
        { turnInFlight: true },
      )
      expect(swapped.map((m) => m.id)).toEqual(['hist-u', 'hist-r', 'live-1'])
    })

    it('without the captured flag the same sequence loses it (the flag is what carries it)', () => {
      const swapped = fullReplay(
        midTurn(),
        [response('hist-r', 'old reply')],
        { streamingMessageId: null, turnInFlight: false },
        () => noteTurnEnded(SID),
        { turnInFlight: false },
      )
      expect(swapped.map((m) => m.id)).toEqual(['hist-r'])
    })

    it('a live turn that truly ends inside the window is carried once, not twice', () => {
      const before = midTurn()
      const swapped = fullReplay(
        before,
        [response('hist-r', 'old reply')],
        { streamingMessageId: null, turnInFlight: false },
        () => {
          handleStreamEnd({ messageId: 'live-1', sessionId: SID }, SID)
          noteTurnEnded(SID)
        },
        { turnInFlight: true },
      )
      expect(swapped.map((m) => m.id)).toEqual(['hist-r', 'live-1'])
      // ...and the next swap does not resurrect it.
      expect(fullReplay(before, [response('hist-r', 'old reply')], { streamingMessageId: null, turnInFlight: true }).map((m) => m.id)).toEqual(['hist-r'])
    })

    it('does not duplicate a response the replay already holds', () => {
      const swapped = fullReplay(
        midTurn(),
        [response('live-1', 'persisted')],
        { streamingMessageId: null, turnInFlight: false },
        () => {
          handleStreamEnd({ messageId: 'live-1', sessionId: SID }, SID)
          noteTurnEnded(SID)
        },
        { turnInFlight: true },
      )
      expect(swapped.map((m) => m.id)).toEqual(['live-1'])
    })
  })

  describe('a window abandoned by a reconnect (resetReplayReconcile)', () => {
    it('applies the live turn end it deferred, so the dead partial does not return in the next turn', () => {
      let before = streamStart([], 'turn-a')
      reconcileReplayStart(SID, true, before)
      noteTurnEnded(SID) // live session_activity{isBusy:false} inside the window, deferred
      resetReplayReconcile() // the socket dropped before history_replay_end
      before = streamStart(before, 'turn-b')
      const swapped = fullReplay(before, [], { streamingMessageId: null, turnInFlight: true })
      expect(swapped.map((m) => m.id)).toEqual(['turn-b'])
    })

    it('drops rows that ended inside the abandoned window (their swap never runs)', () => {
      const before = streamStart(streamStart([], 'turn-a'), 'turn-b')
      reconcileReplayStart(SID, true, before)
      handleStreamEnd({ messageId: 'turn-a', sessionId: SID }, SID)
      resetReplayReconcile()
      const swapped = fullReplay(before, [], { streamingMessageId: null, turnInFlight: true })
      expect(swapped.map((m) => m.id)).toEqual(['turn-b'])
    })
  })

  describe('an idle resync outside a window (session_list / session_activity)', () => {
    it("does not leave turn A's dead partial to be resurrected mid turn B", () => {
      let before = streamStart([], 'turn-a') // stream_end never arrived
      noteTurnEnded(SID) // session_list isIdle=true, outside any window
      before = streamStart(before, 'turn-b') // agent_busy + stream_start of turn B
      const swapped = fullReplay(before, [], { streamingMessageId: null, turnInFlight: true })
      expect(swapped.map((m) => m.id)).toEqual(['turn-b'])
    })

    it('inside an open window the resync is ignored', () => {
      const before = streamStart([], 'turn-a')
      const swapped = fullReplay(before, [], { streamingMessageId: null, turnInFlight: true }, () => noteTurnEnded(SID))
      expect(swapped.map((m) => m.id)).toEqual(['turn-a'])
    })
  })

  describe('pending tool_use', () => {
    it('keeps a tool card still in flight', () => {
      const before: ChatMessage[] = [response('old-1', 'earlier'), tool('tool-1', 'tu-1')]
      const swapped = fullReplay(before, [response('old-1', 'earlier')], {
        streamingMessageId: null,
        turnInFlight: true,
      })
      expect(swapped.map((m) => m.id)).toEqual(['old-1', 'tool-1'])
    })

    it('does not duplicate it when the replay holds the same card, even under another row id', () => {
      const before: ChatMessage[] = [tool('tool-1', 'tu-1')]
      const swapped = fullReplay(before, [tool('hist-9', 'tu-1')], {
        streamingMessageId: null,
        turnInFlight: true,
      })
      expect(swapped.map((m) => m.id)).toEqual(['hist-9'])
    })

    it("carries only the current turn's card, not an unresulted one from an earlier turn", () => {
      const before: ChatMessage[] = [
        userInput('u1'),
        tool('tool-old', 'tu-old'),
        userInput('u2'),
        tool('tool-cur', 'tu-cur'),
      ]
      const swapped = fullReplay(before, [], { streamingMessageId: null, turnInFlight: true })
      expect(swapped.map((m) => m.id)).toEqual(['tool-cur'])
    })

    it('a queued user message sent mid-turn does not hide the running tool card', () => {
      const before: ChatMessage[] = [userInput('u1'), tool('tool-cur', 'tu-cur'), userInput('queued-1')]
      const swapped = fullReplay(before, [], {
        streamingMessageId: null,
        turnInFlight: true,
        queuedMessageIds: ['queued-1'],
      })
      expect(swapped.map((m) => m.id)).toEqual(['tool-cur'])
    })

    it('a follow-up a Stop discarded (marked not sent) is no turn start: the running tool card is kept (#9795)', () => {
      const discarded = { ...userInput('f1'), notSent: 'interrupted' } as ChatMessage
      const before: ChatMessage[] = [userInput('u1'), tool('tool-cur', 'tu-cur'), discarded]
      const swapped = fullReplay(before, [], { streamingMessageId: null, turnInFlight: true, queuedMessageIds: [] })
      expect(swapped.map((m) => m.id)).toEqual(['tool-cur'])
    })

    it('a user message that is not queued still starts a new turn', () => {
      const before: ChatMessage[] = [userInput('u1'), tool('tool-old', 'tu-old'), userInput('u2')]
      const swapped = fullReplay(before, [], { streamingMessageId: null, turnInFlight: true, queuedMessageIds: [] })
      expect(swapped.map((m) => m.id)).toEqual([])
    })

    it('never carries a tool card without a toolUseId (it cannot be deduped)', () => {
      const bare = { id: 'tool-1', type: 'tool_use', content: 'ls', tool: 'Bash', timestamp: 1 } as ChatMessage
      const swapped = fullReplay([bare], [], { streamingMessageId: null, turnInFlight: true })
      expect(swapped).toEqual([])
    })

    it('handleToolStart leaves toolUseId undefined when the wire omits it (why such a card is never carried)', () => {
      const out = handleToolStart({ tool: 'Bash', messageId: 'tool-1', sessionId: SID }, SID, false, [])
      expect(out.chatMessage?.toolUseId).toBeUndefined()
    })

    it('does not keep a tool card that already has its result', () => {
      const done = { ...tool('tool-1', 'tu-1'), toolResult: 'ok' } as ChatMessage
      const swapped = fullReplay([done], [], { streamingMessageId: null, turnInFlight: true })
      expect(swapped).toEqual([])
    })

    it('does not keep a tool card in an idle session (a stale card)', () => {
      const before: ChatMessage[] = [tool('tool-1', 'tu-1')]
      const swapped = fullReplay(before, [], { streamingMessageId: null, turnInFlight: false })
      expect(swapped).toEqual([])
    })
  })

  describe('ledger bounds', () => {
    it('evicts the oldest open stream beyond the per-session cap', () => {
      for (let i = 0; i <= MAX_OPEN_STREAMS_PER_SESSION; i++) noteStreamOpen(SID, `w${i}`, `r${i}`)
      const before = Array.from({ length: MAX_OPEN_STREAMS_PER_SESSION + 1 }, (_, i) => response(`r${i}`, 'x'))
      const swapped = fullReplay(before, [], { streamingMessageId: null, turnInFlight: true })
      expect(swapped.map((m) => m.id)).not.toContain('r0')
      expect(swapped).toHaveLength(MAX_OPEN_STREAMS_PER_SESSION)
    })

    it("drops a session's open streams with the session", () => {
      noteStreamOpen(SID, 'w', 'r')
      dropReplaySessionState(SID)
      expect(fullReplay([response('r', 'x')], [], { streamingMessageId: null })).toEqual([])
    })

    it('ignores a close for a stream it never saw', () => {
      noteStreamClosed(SID, 'ghost')
      noteStreamClosed(null, 'ghost')
      expect(fullReplay([], [], {})).toEqual([])
    })
  })
})
