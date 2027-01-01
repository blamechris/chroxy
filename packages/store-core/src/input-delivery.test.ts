import { describe, expect, it, vi } from 'vitest'
import { InputSchema } from '@chroxy/protocol/schemas'
import {
  applyInputAcknowledgement,
  beginInputDelivery,
  cancelInputDelivery,
  canRestoreNotSent,
  restorableNotSentIds,
  isDeliveryUncertain,
  uncertainDeliveryIds,
  resolveUncertainDeliveries,
  isRetrySafeNotDispatched,
  rejectInputDeliveryForConflict,
} from './input-delivery'
import { recoverRejectedComposer } from './composer-recovery'
import { buildInputMessage } from '@chroxy/protocol'

const context = {
  version: 1 as const,
  items: [{
    id: 'ocr-1',
    kind: 'text' as const,
    provenance: { source: 'ocr' as const, label: 'Selection' },
    mediaType: 'text/plain',
    sizeBytes: 5,
    lifetime: 'one_turn' as const,
    content: { type: 'text' as const, text: 'hello' },
  }],
}

describe('input delivery contract (#7822)', () => {
  it('tracks ordinary sends and retains retry safety only from the correlated ack', () => {
    const started = beginInputDelivery({}, 'user-plain', undefined, 10, 's1')
    expect(started['user-plain']).toMatchObject({
      status: 'uncertain', retrySafe: false, pendingContextItemIds: [],
    })

    const rejected = applyInputAcknowledgement(started, {
      type: 'input_ack', sessionId: 's1', clientMessageId: 'user-plain',
      status: 'rejected', delivery: 'not_dispatched', retrySafe: true,
      dedupScope: 'process', reason: 'not_runnable',
    })
    expect(rejected['user-plain']).toMatchObject({
      status: 'rejected', delivery: 'not_dispatched', retrySafe: true,
    })
    expect(isRetrySafeNotDispatched(rejected['user-plain'])).toBe(true)
    expect(isRetrySafeNotDispatched(started['user-plain'])).toBe(false)
  })

  it('serializes selected context through the protocol shape without inventing another id', () => {
    const message = buildInputMessage({
      input: 'compare',
      clientMessageId: 'user-1',
      sessionId: 's1',
      context,
    })
    expect(InputSchema.parse(message)).toEqual(message)
    expect(message.clientMessageId).toBe('user-1')
    expect(message.context).toBe(context)
  })

  it('keeps a sent context uncertain until the matching ack and clears one-turn ids on acceptance', () => {
    const started = beginInputDelivery({}, 'user-1', context, 10)
    expect(started['user-1']).toMatchObject({ status: 'uncertain', pendingContextItemIds: ['ocr-1'] })

    const late = applyInputAcknowledgement(started, {
      type: 'input_ack', sessionId: 's1', clientMessageId: 'user-1',
      status: 'accepted', delivery: 'dispatch_started', retrySafe: false,
      acceptedAt: 20, retentionExpiresAt: 620_000, dedupScope: 'process',
      context: { version: 1, acceptedItemIds: ['ocr-1'], supportedKinds: ['text', 'image'], supportedLifetimes: ['one_turn'] },
    })
    expect(late['user-1']).toMatchObject({ status: 'accepted', pendingContextItemIds: [] })
  })

  it('resolves replayed duplicate acks by request id and preserves unrelated pending context', () => {
    let state = beginInputDelivery({}, 'user-1', context, 10)
    state = beginInputDelivery(state, 'user-2', { ...context, items: [{ ...context.items[0], id: 'ocr-2' }] }, 11)
    const next = applyInputAcknowledgement(state, {
      type: 'input_ack', sessionId: 's1', clientMessageId: 'user-1',
      status: 'duplicate', delivery: 'dispatch_started', retrySafe: false,
      acceptedAt: 10, retentionExpiresAt: 620_000, dedupScope: 'process',
      context: { version: 1, acceptedItemIds: ['ocr-1'], supportedKinds: ['text', 'image'], supportedLifetimes: ['one_turn'] },
    })
    expect(next['user-1'].status).toBe('duplicate')
    expect(next['user-1'].pendingContextItemIds).toEqual([])
    expect(next['user-2'].pendingContextItemIds).toEqual(['ocr-2'])
    expect(cancelInputDelivery(next, 'user-2')['user-2']).toMatchObject({ status: 'cancelled', pendingContextItemIds: [] })
  })

  it('retains one-turn context when a replay is still uncertain', () => {
    const started = beginInputDelivery({}, 'user-1', context, 10)
    const next = applyInputAcknowledgement(started, {
      type: 'input_ack', sessionId: 's1', clientMessageId: 'user-1',
      status: 'uncertain', delivery: 'unknown', retrySafe: false,
      retentionExpiresAt: 620_000, dedupScope: 'process',
      reason: 'delivery_uncertain',
    })
    expect(next['user-1']).toMatchObject({
      status: 'uncertain', delivery: 'unknown', pendingContextItemIds: ['ocr-1'],
    })
  })

  it('retains context when the evaluator holds only the draft', () => {
    const started = beginInputDelivery({}, 'user-1', context, 10)
    const next = applyInputAcknowledgement(started, {
      type: 'input_ack', sessionId: 's1', clientMessageId: 'user-1',
      status: 'accepted', delivery: 'evaluation_held', retrySafe: false,
      acceptedAt: 20, retentionExpiresAt: 620_000, dedupScope: 'process',
      context: { version: 1, acceptedItemIds: ['ocr-1'], supportedKinds: ['text', 'image'], supportedLifetimes: ['one_turn'] },
    })
    expect(next['user-1']).toMatchObject({
      status: 'accepted', delivery: 'evaluation_held', pendingContextItemIds: ['ocr-1'],
    })
  })

  it('retains context through uncertain then rejected acknowledgements and clears only accepted ids', () => {
    const twoItems = {
      ...context,
      items: [context.items[0], { ...context.items[0], id: 'ocr-2' }],
    }
    let state = beginInputDelivery({}, 'user-1', twoItems, 10)
    state = applyInputAcknowledgement(state, {
      type: 'input_ack', sessionId: 's1', clientMessageId: 'user-1',
      status: 'uncertain', delivery: 'unknown', retrySafe: false,
      dedupScope: 'process', reason: 'admission_pending',
    })
    state = applyInputAcknowledgement(state, {
      type: 'input_ack', sessionId: 's1', clientMessageId: 'user-1',
      status: 'rejected', delivery: 'not_dispatched', retrySafe: true,
      dedupScope: 'process', reason: 'busy',
    })
    expect(state['user-1'].pendingContextItemIds).toEqual(['ocr-1', 'ocr-2'])

    const partial = applyInputAcknowledgement(state, {
      type: 'input_ack', sessionId: 's1', clientMessageId: 'user-1',
      status: 'accepted', delivery: 'dispatch_started', retrySafe: false,
      dedupScope: 'process',
      context: { version: 1, acceptedItemIds: ['ocr-1'], supportedKinds: ['text', 'image'], supportedLifetimes: ['one_turn'] },
    })
    expect(partial['user-1'].pendingContextItemIds).toEqual(['ocr-2'])
  })
})

describe('rejectInputDeliveryForConflict (#9035)', () => {
  const sent = () => beginInputDelivery({}, 'user-1', undefined, 10, 's1')

  it('resolves an unresolved send to a retry-safe not-dispatched rejection', () => {
    const next = rejectInputDeliveryForConflict(sent(), 'user-1', 'busy', 20)
    expect(isRetrySafeNotDispatched(next['user-1'])).toBe(true)
    expect(next['user-1']).toMatchObject({ reason: 'input_conflict', message: 'busy', sessionId: 's1', updatedAt: 20 })
  })

  it('does nothing without a matching record or id', () => {
    const before = sent()
    expect(rejectInputDeliveryForConflict(before, 'user-other')).toBe(before)
    expect(rejectInputDeliveryForConflict(before, null)).toBe(before)
    expect(rejectInputDeliveryForConflict(undefined, 'user-1')).toEqual({})
  })

  it('never downgrades an input the server already resolved', () => {
    const accepted = applyInputAcknowledgement(sent(), {
      type: 'input_ack', sessionId: 's1', clientMessageId: 'user-1',
      status: 'accepted', delivery: 'dispatch_started', retrySafe: false, dedupScope: 'process',
    })
    expect(rejectInputDeliveryForConflict(accepted, 'user-1')).toBe(accepted)
  })

  it('feeds composer recovery: restores into an empty composer, offers when text was typed since', () => {
    const delivery = rejectInputDeliveryForConflict(sent(), 'user-1')['user-1']
    const restore = vi.fn(() => true)
    expect(recoverRejectedComposer(delivery, 'refused text', {
      originalSessionActive: true, composerUnchanged: true, restore,
    })).toBe('restored')
    expect(restore).toHaveBeenCalledWith('refused text')

    const noOverwrite = vi.fn(() => true)
    expect(recoverRejectedComposer(delivery, 'refused text', {
      originalSessionActive: true, composerUnchanged: false, restore: noOverwrite,
    })).toBe('offer')
    expect(recoverRejectedComposer(delivery, 'refused text', {
      originalSessionActive: false, composerUnchanged: true, restore: noOverwrite,
    })).toBe('offer')
    expect(noOverwrite).not.toHaveBeenCalled()
  })

  it('an unmatched refusal leaves nothing to recover', () => {
    const record = rejectInputDeliveryForConflict(sent(), 'user-other')['user-1']
    const restore = vi.fn(() => true)
    expect(recoverRejectedComposer(record, 'x', { originalSessionActive: true, composerUnchanged: true, restore })).toBe('ignored')
    expect(restore).not.toHaveBeenCalled()
  })
})

describe('canRestoreNotSent (#10088)', () => {
  const ack = (current: any, id: string, status: string, delivery: string, retrySafe: boolean, reason?: string) =>
    applyInputAcknowledgement(current, { type: 'input_ack', sessionId: 's1', clientMessageId: id, status, delivery, retrySafe, dedupScope: 'process', ...(reason ? { reason } : {}) })

  it('is true only for a send this client saw queued and then turned away retry-safe', () => {
    let m: any = ack({}, 'q', 'queued', 'queued', false)
    m = ack(m, 'q', 'rejected', 'not_dispatched', true)
    m = ack(m, 'imm', 'rejected', 'not_dispatched', true) // never queued
    m = ack(m, 'nrs', 'queued', 'queued', false)
    m = ack(m, 'nrs', 'rejected', 'not_dispatched', false) // queued, rejected not retry-safe
    m = ack(m, 'ran', 'queued', 'queued', false)
    m = ack(m, 'ran', 'accepted', 'dispatch_started', false)
    m = ack(m, 'refused', 'rejected', 'not_dispatched', false, 'budget_paused') // #9844
    expect(canRestoreNotSent(m.q)).toBe(true)
    expect(canRestoreNotSent(m.imm)).toBe(false)
    expect(canRestoreNotSent(m.nrs)).toBe(false)
    expect(canRestoreNotSent(m.ran)).toBe(false)
    expect(canRestoreNotSent(m.refused)).toBe(false)
    expect(canRestoreNotSent(undefined)).toBe(false)
    expect([...restorableNotSentIds(m)]).toEqual(['q'])
  })
})

describe('attempt-scoped acknowledgements (#10152)', () => {
  it('preserves unacknowledged context when the first attempt identity arrives', () => {
    const pending = beginInputDelivery({}, 'retry', context, 1, 's1')
    const records = applyInputAcknowledgement(pending, {
      type: 'input_ack', sessionId: 's1', clientMessageId: 'retry', attempt: 1,
      status: 'uncertain', delivery: 'unknown', retrySafe: false, dedupScope: 'process',
    })
    expect(records.retry!.pendingContextItemIds).toEqual(['ocr-1'])
  })
})

for (const attempt of [undefined, 12]) {
  for (const status of ['uncertain', 'rejected'] as const) {
    it(`replaces a retry-safe refusal with a ${status} resend (attempt=${attempt})`, () => {
      const before = applyInputAcknowledgement({}, {
        type: 'input_ack', sessionId: 's1', clientMessageId: 'retry', attempt: 11,
        status: 'rejected', delivery: 'not_dispatched', retrySafe: true, afterQueued: true, dedupScope: 'process',
      })
      expect(canRestoreNotSent(before.retry)).toBe(true)
      const after = applyInputAcknowledgement(before, {
        type: 'input_ack', sessionId: 's1', clientMessageId: 'retry', attempt,
        status, delivery: status === 'uncertain' ? 'unknown' : 'not_dispatched',
        retrySafe: false, dedupScope: 'process',
      })
      expect(after).not.toBe(before)
      expect(after.retry.status).toBe(status)
      expect(canRestoreNotSent(after.retry)).toBe(false)
      expect(after.retry.wasQueued).toBeUndefined()
    })
  }
}

it('a persisted higher attempt clears a refused record after restart and history eviction', () => {
  const before = applyInputAcknowledgement({}, {
    type: 'input_ack', sessionId: 's1', clientMessageId: 'retry', attempt: 11,
    status: 'rejected', delivery: 'not_dispatched', retrySafe: true, afterQueued: true, dedupScope: 'process',
  })
  const after = applyInputAcknowledgement(before, {
    type: 'input_ack', sessionId: 's1', clientMessageId: 'retry', attempt: 12,
    status: 'accepted', delivery: 'dispatch_started', retrySafe: false, dedupScope: 'process',
  })
  expect(after.retry.status).toBe('accepted')
  expect(canRestoreNotSent(after.retry)).toBe(false)
})

for (const status of ['accepted', 'queued', 'duplicate'] as const) {
  for (const attempt of [undefined, 2]) {
    it(`preserves ${status} evidence without an admitted flag against negative attempt ${attempt}`, () => {
      const before = applyInputAcknowledgement({}, {
        type: 'input_ack', sessionId: 's1', clientMessageId: 'held', attempt: 1,
        status, delivery: status === 'queued' ? 'queued' : 'dispatch_started', retrySafe: false, dedupScope: 'process',
      })
      delete before.held.admitted
      const after = applyInputAcknowledgement(before, {
        type: 'input_ack', sessionId: 's1', clientMessageId: 'held', attempt,
        status: 'rejected', delivery: 'not_dispatched', retrySafe: true, dedupScope: 'process',
      })
      expect(after).toBe(before)
    })
  }
}


describe('uncertain delivery notice (#10324)', () => {
  for (const reason of ['turn_start_uncertain', 'connection_lost', 'dispatch_threw', 'provider_admission_uncertain', undefined]) {
    it(`shows final uncertainty (${reason}) without offering recovery`, () => {
      const records = applyInputAcknowledgement({}, {
        type: 'input_ack', sessionId: 's1', clientMessageId: 'u1',
        status: 'uncertain', delivery: 'unknown', retrySafe: false, dedupScope: 'process', reason,
      })
      expect(isDeliveryUncertain(records.u1)).toBe(true)
      expect([...uncertainDeliveryIds(records)]).toEqual(['u1'])
      expect(isRetrySafeNotDispatched(records.u1)).toBe(false)
      expect(canRestoreNotSent(records.u1)).toBe(false)
    })
  }
  for (const reason of ['admission_pending', 'stopped_before_ack']) {
    it(`hides ${reason}`, () => {
      const records = applyInputAcknowledgement({}, {
        type: 'input_ack', sessionId: 's1', clientMessageId: 'u1',
        status: 'uncertain', delivery: 'unknown', retrySafe: false, dedupScope: 'process', reason,
      })
      expect(isDeliveryUncertain(records.u1)).toBe(false)
    })
  }
})


describe('stopped input retransmission (#10354)', () => {
  for (const attempt of [undefined, 1]) {
    it(`preserves deliberate Stop suppression on a same-attempt uncertain re-ack (attempt=${attempt})`, () => {
      const ack = { type: 'input_ack', sessionId: 's1', clientMessageId: 'stopped', attempt,
        status: 'uncertain', delivery: 'unknown', retrySafe: false, dedupScope: 'process' }
      let records = applyInputAcknowledgement({}, { ...ack, reason: 'stopped_before_ack' })
      records = applyInputAcknowledgement(records, { ...ack, reason: 'delivery_uncertain' })
      expect(records.stopped.reason).toBe('stopped_before_ack')
      expect(isDeliveryUncertain(records.stopped)).toBe(false)
      expect(canRestoreNotSent(records.stopped)).toBe(false)
      expect(records.stopped.retrySafe).toBe(false)
      records = applyInputAcknowledgement(records, { ...ack, attempt: 2, reason: 'turn_start_uncertain' })
      expect(isDeliveryUncertain(records.stopped)).toBe(true)
    })
  }
})

describe('replayed delivery proof (#10362)', () => {
  for (const replay of [{ replayed: true }, { historySeq: 7 }]) {
    it(`resolves exact result only, monotonically (${JSON.stringify(replay)})`, () => {
      const uncertain = (id: string) => applyInputAcknowledgement({}, {
        type: 'input_ack', sessionId: 's1', clientMessageId: id, attempt: 1,
        status: 'uncertain', delivery: 'unknown', retrySafe: false, dedupScope: 'process',
      })
      const records = { ...uncertain('old'), ...uncertain('new') }
      for (const clientMessageId of [undefined, '', 'peer']) {
        expect(resolveUncertainDeliveries(records, { type: 'result', clientMessageId, ...replay })).toBe(records)
      }
      const resolved = resolveUncertainDeliveries(records, { type: 'result', clientMessageId: 'old', attempt: 1, ...replay })!
      expect(resolved.old.uncertainResolved).toBe(true)
      expect(resolved.new).toBe(records.new)
      expect(resolved.old.retrySafe).toBe(false)
      expect(resolveUncertainDeliveries(resolved, { type: 'result', clientMessageId: 'old', attempt: 1, ...replay })).toBe(resolved)
      expect(resolveUncertainDeliveries(resolved, { type: 'result', ...replay })).toBe(resolved)
    })
  }
})

for (const replay of [{ replayed: true }, { historySeq: 7 }]) {
  for (const attempt of [11, undefined, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    it(`replayed result requires the current dispatch attempt (${JSON.stringify(replay)}, attempt=${attempt})`, () => {
      const records = applyInputAcknowledgement({}, {
        type: 'input_ack', sessionId: 's1', clientMessageId: 'reused', attempt: 12,
        status: 'uncertain', delivery: 'unknown', retrySafe: false, dedupScope: 'process',
      })
      expect(resolveUncertainDeliveries(records, { type: 'result', clientMessageId: 'reused', attempt, ...replay })).toBe(records)
      const resolved = resolveUncertainDeliveries(records, { type: 'result', clientMessageId: 'reused', attempt: 12, ...replay })!
      expect(resolved.reused.uncertainResolved).toBe(true)
      expect(resolved.reused.retrySafe).toBe(false)
      // Old clients/servers still get live exact-id resolution.
      expect(resolveUncertainDeliveries(records, { type: 'result', clientMessageId: 'reused' })!.reused.uncertainResolved).toBe(true)
    })
  }
}
