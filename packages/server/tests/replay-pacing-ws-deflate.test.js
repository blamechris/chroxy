/**
 * #9924 — the paced replay loop against the REAL `ws` sender with
 * permessage-deflate (the tunnel path).
 *
 * `ws.bufferedAmount` is `socket._writableState.length + sender._bufferedBytes`.
 * A message waiting for deflate counts its UNCOMPRESSED size; when deflate
 * finishes, that is replaced by the compressed frame's size. The loop does not
 * read rates from either: it pauses at a fixed 32 KB and refills when an empty
 * write queued behind the socket's bytes completes, with a 20 ms poll as the
 * backstop for bytes still in the deflate queue at that moment.
 *
 * Not the socket's 'drain' event: Node emits it only after a write found the
 * queue at its high-water mark, 64 KiB by default since Node 22, and the paced
 * 64 KB ceiling (deflate input included) keeps the socket's queue under that. A
 * 'drain'-only refill measured 4,440 ms for the fast case below (the 20 ms poll).
 *
 * At 18c1ad86a (a threshold grown when the buffer emptied, no refill event) the
 * two cases from review failed here: 4,982 ms for the fast link with a live frame
 * pending at each poll, and a reply waiting 2,113 ms in the server's queue (2,613
 * ms with a 500 ms RTT) behind a compressible stretch of replay at 1 Mbit/s.
 *
 * - On a slow link a compressible stretch of replay must not let the queue grow:
 *   a reply sent mid-replay waits behind at most about 64 KB plus one entry.
 * - On a fast link the replay keeps the link's pace, with or without live frames
 *   pending at each poll.
 *
 * Time: the link and the replay loop run on the virtual clock, and each write
 * completes at its exact simulated time; deflate runs on libuv's thread pool in
 * real time, so the test lets every pending compression finish before simulated
 * time moves on to the next scheduled event (compression takes no simulated time).
 */
import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { Writable } from 'node:stream'
import { Sender, PerMessageDeflate } from 'ws'
import { sendChunkedWithBackpressure, REPLAY_ADMIT_CEILING } from '../src/ws-history.js'
import { REPLAY_PACE_MIN_BYTES } from '../src/replay-pacing.js'
import { installVirtualClock } from './virtual-clock.js'

const realSetImmediate = globalThis.setImmediate
const KB = 1024
const MAX_PAUSE = 256 * 1024
const POLL_MS = 20
const SLOW = 125 // 1 Mbit/s
const FAST = 12_500 // 100 Mbit/s
const PACED_CEILING = REPLAY_PACE_MIN_BYTES * (REPLAY_ADMIT_CEILING / MAX_PAUSE)
// The fast case's last-byte time with the fixed pre-pacing thresholds (measured
// with this harness against ws-history.js at 3a23439; 611 ms with the live frames
// too). The earlier, 20 ms-step version of this harness measured 640 ms.
const FAST_PRE_PACING_MS = 611

// Deterministic, poorly compressible text (an encrypted frame is base64 of random
// bytes): about 75% of it survives deflate.
function noise(n, seed) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  let x = seed >>> 0
  let out = ''
  for (let i = 0; i < n; i++) {
    x = (x * 1664525 + 1013904223) >>> 0
    out += alphabet[x >>> 26]
  }
  return out
}

/**
 * A `ws`-shaped socket: the real Sender with real permessage-deflate (the server's
 * options) writing into a Writable that completes each write when its last byte
 * has crossed a link of `linkBytesPerMs`, as a socket's writable queue does.
 */
function makeDeflateLink(linkBytesPerMs) {
  const later = globalThis.setTimeout // the virtual clock's, captured before any test wraps it
  const ws = {
    readyState: 1,
    peak: 0,
    wire: 0,
    lastByteAt: 0,
    get bufferedAmount() { return socket._writableState.length + sender._bufferedBytes },
    send(data, cb) {
      sender.send(Buffer.from(data), { binary: false, compress: true, fin: true, mask: false }, cb)
      ws.peak = Math.max(ws.peak, ws.bufferedAmount)
    },
    close() { ws.readyState = 3 },
    async settle() {
      for (let i = 0; i < 10_000 && (sender._state !== 0 || sender._queue.length > 0); i++) {
        await new Promise((r) => realSetImmediate(r))
      }
      // Stream callbacks run on process.nextTick.
      await new Promise((r) => realSetImmediate(r))
    },
    /** Move simulated time to the next scheduled event (at most one poll on), then let deflate catch up. */
    async step(clock) {
      const next = Math.min(clock.nextDue(), clock.now() + POLL_MS)
      clock.advance(Math.max(0, next - clock.now()))
      await ws.settle()
    },
    idle: () => socket._writableState.length === 0 && sender._bufferedBytes === 0 && sender._queue.length === 0,
    destroy() { socket.destroy(); pmd.cleanup() },
  }
  const socket = new Writable({
    write(chunk, _enc, cb) {
      ws.wire += chunk.length
      later(() => { ws.lastByteAt = Date.now(); cb() }, chunk.length / linkBytesPerMs)
    },
  })
  ws._socket = socket
  const pmd = new PerMessageDeflate({ zlibDeflateOptions: { level: 6 }, threshold: 1024, concurrencyLimit: 10, isServer: true })
  pmd.accept([{}])
  const sender = new Sender(socket, { [PerMessageDeflate.extensionName]: pmd })
  ws._sender = sender
  return ws
}

/** Run `entries` through the paced loop to the link's last byte; returns the simulated ms. */
async function replay(clock, ws, entries, { onStep } = {}) {
  const start = clock.now()
  let done = false
  sendChunkedWithBackpressure(ws, entries, { emit: (e) => ws.send(JSON.stringify(e)), onDone: () => { done = true } })
  await ws.settle()
  for (let i = 0; i < 2_000_000 && (!done || !ws.idle()); i++) {
    if (onStep) onStep(done)
    await ws.step(clock)
  }
  assert.ok(done, 'the replay finished')
  return ws.lastByteAt - start
}

/** Send a 2 KB live frame just before each 20 ms backstop poll runs, so every poll finds one pending. */
function liveFrameAtEveryPoll(ws) {
  const schedule = globalThis.setTimeout
  let n = 0
  globalThis.setTimeout = (fn, delay, ...args) => {
    if (delay === POLL_MS) {
      schedule(() => {
        if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'stream_delta', sessionId: 's', messageId: 'm', delta: noise(2000, 900_000 + n++) }))
      }, POLL_MS - 0.001)
    }
    return schedule(fn, delay, ...args)
  }
  return () => { globalThis.setTimeout = schedule }
}

describe('#9924 — replay pacing with the real ws sender and permessage-deflate', () => {
  let clock
  beforeEach(() => { clock = installVirtualClock() })
  afterEach(() => clock.uninstall())

  it('1 Mbit/s: live frames finishing compression mid-write do not let the queue grow', async () => {
    const ws = makeDeflateLink(SLOW)
    try {
      // A replay of 100 KB entries that deflate keeps at about 75 KB on the wire.
      const entries = Array.from({ length: 10 }, (_, i) => ({ type: 'tool_result', toolUseId: `t${i}`, result: noise(100 * KB, i + 1) }))
      // Live stream frames (compressible text) every 100 ms while it runs.
      const live = JSON.stringify({ type: 'stream_delta', sessionId: 's', messageId: 'm', delta: 'the quick brown fox '.repeat(200) })
      let nextLive = clock.now()
      await replay(clock, ws, entries, {
        onStep: (done) => { if (!done && clock.now() >= nextLive) { ws.send(live); nextLive += 100 } },
      })
      // At most one entry (deflate input, ~100 KB) beside a floor-sized buffer.
      assert.ok(ws.peak <= PACED_CEILING + 110 * KB, `queued ${ws.peak} bytes`)
    } finally {
      ws.destroy()
    }
  })

  it('1 Mbit/s: 300 compressible entries then 300 noise entries; a reply sent at any point waits behind at most the paced ceiling', async (t) => {
    // Compression empties the queue far faster than wire bytes leave it: a loop that
    // read that as a fast link queued 256 KB of the noise behind it (2,113 ms for a
    // session_switched in the server's queue alone at 18c1ad86a, 2,613 ms with a
    // 500 ms RTT).
    const ws = makeDeflateLink(SLOW)
    try {
      const entries = Array.from({ length: 600 }, (_, i) => ({ type: 'tool_result', toolUseId: `t${i}`, result: i < 300 ? 'x'.repeat(4000) : noise(4000, i + 1) }))
      const waits = []
      let nextTap = clock.now() + 50
      const ms = await replay(clock, ws, entries, {
        onStep: (done) => {
          if (done || clock.now() < nextTap) return
          nextTap += 50
          const sentAt = clock.now()
          ws.send(JSON.stringify({ type: 'session_switched', sessionId: 's' }), () => waits.push(Date.now() - sentAt))
        },
      })
      const worst = Math.max(...waits)
      t.diagnostic(`compressible then noise: ${waits.length} replies, worst ${Math.round(worst)} ms in the server's queue (${Math.round(worst + 500)} ms with a 500 ms RTT); replay last byte at ${Math.round(ms)} ms; peak ${ws.peak} bytes`)
      assert.ok(waits.length > 100, `${waits.length} replies measured`)
      // The paced ceiling plus one entry, at the link rate.
      const bound = (PACED_CEILING + 4200) / SLOW + POLL_MS
      assert.ok(worst <= bound, `a reply waited ${worst} ms; bound ${bound} ms`)
      assert.ok(worst + 500 < 2000, 'answered within 2 s with a 500 ms RTT')
    } finally {
      ws.destroy()
    }
  })

  it('100 Mbit/s: the replay keeps the link\'s pace through deflate', async (t) => {
    // 2,000 entries of about 4 KB. Before pacing this took 611 ms.
    const ws = makeDeflateLink(FAST)
    try {
      const entries = Array.from({ length: 2000 }, (_, i) => ({ type: 'tool_result', toolUseId: `t${i}`, result: noise(4000, i + 1) }))
      const ms = await replay(clock, ws, entries)
      t.diagnostic(`fast deflate link: last byte at ${Math.round(ms)} ms (link minimum ${Math.round(ws.wire / FAST)} ms; before pacing ${FAST_PRE_PACING_MS} ms)`)
      assert.ok(ms <= FAST_PRE_PACING_MS * 1.2, `took ${ms} ms; before pacing ${FAST_PRE_PACING_MS} ms`)
    } finally {
      ws.destroy()
    }
  })

  it('100 Mbit/s: a 2 KB live frame pending at every 20 ms poll does not hold the replay to the poll', async (t) => {
    const ws = makeDeflateLink(FAST)
    const restore = liveFrameAtEveryPoll(ws)
    try {
      const entries = Array.from({ length: 2000 }, (_, i) => ({ type: 'tool_result', toolUseId: `t${i}`, result: noise(4000, i + 1) }))
      const ms = await replay(clock, ws, entries)
      t.diagnostic(`fast deflate link with live frames: last byte at ${Math.round(ms)} ms (link minimum ${Math.round(ws.wire / FAST)} ms; before pacing ${FAST_PRE_PACING_MS} ms)`)
      assert.ok(ms <= FAST_PRE_PACING_MS * 1.2, `took ${ms} ms; before pacing ${FAST_PRE_PACING_MS} ms`)
    } finally {
      restore()
      ws.destroy()
    }
  })
})
