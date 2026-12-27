/**
 * #9924 — the replay pacing's drain measurement against the REAL `ws` sender with
 * permessage-deflate (the tunnel path), over a socket that drains at 1 Mbit/s.
 *
 * `ws.bufferedAmount` is `socket._writableState.length + sender._bufferedBytes`.
 * A message waiting for deflate counts its UNCOMPRESSED size; when deflate
 * finishes, that is replaced by the compressed frame's size. So the buffer falls
 * without any byte having reached the link. A drain meter that reads every fall
 * as transmitted data takes a live frame's compression for link progress, and
 * the next completed write (100 KB that crawled out over 800 ms) for 100 KB in a
 * few dozen ms: it reads a 125 bytes/ms link as well over 1,000 and lets the
 * replay queue 256-512 KB again, seconds ahead of a switch reply.
 *
 * And on a FAST link the bytes go the other way: replay sends sit in the deflate
 * queue (`sender._bufferedBytes`) while the socket's write queue is empty, and
 * the compressed writes complete between two 20 ms polls, so a meter that waits
 * for drops it can measure sees none, and a threshold that only grows on such a
 * measurement stays at the floor for the whole replay: every small burst then
 * costs a poll, about 7x slower than before pacing.
 *
 * Time: the link and the replay loop run on the virtual clock; deflate runs on
 * libuv's thread pool in real time, so after each simulated 20 ms the test lets
 * every pending compression finish before time moves on (compression completes
 * "between polls", at moments unrelated to the link).
 */
import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { Writable } from 'node:stream'
import { Sender, PerMessageDeflate } from 'ws'
import { sendChunkedWithBackpressure } from '../src/ws-history.js'
import { replayPauseThreshold, REPLAY_PACE_MIN_BYTES } from '../src/replay-pacing.js'
import { installVirtualClock } from './virtual-clock.js'

const realSetImmediate = globalThis.setImmediate
const KB = 1024
const MAX_PAUSE = 256 * 1024
const LINK_BYTES_PER_MS = 125 // 1 Mbit/s (the slow case)
const STEP_MS = 20
// The fast case's last-byte time with the fixed pre-pacing thresholds (measured
// with this harness against ws-history.js at 3a23439).
const FAST_PRE_PACING_MS = 640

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
 * options) writing into a Writable that completes each write only once its last
 * byte has crossed a 1 Mbit/s link, as a socket's writable queue does.
 */
function makeDeflateLink(linkBytesPerMs = LINK_BYTES_PER_MS) {
  const pending = [] // write callbacks in order, each with its remaining bytes
  const socket = new Writable({
    write(chunk, _enc, cb) {
      pending.push({ left: chunk.length, cb })
    },
  })
  const pmd = new PerMessageDeflate({ zlibDeflateOptions: { level: 6 }, threshold: 1024, concurrencyLimit: 10, isServer: true })
  pmd.accept([{}])
  const sender = new Sender(socket, { [PerMessageDeflate.extensionName]: pmd })
  const ws = {
    readyState: 1,
    _socket: socket,
    _sender: sender,
    peak: 0,
    get bufferedAmount() { return socket._writableState.length + sender._bufferedBytes },
    send(data) {
      sender.send(Buffer.from(data), { binary: false, compress: true, fin: true, mask: false })
      ws.peak = Math.max(ws.peak, ws.bufferedAmount)
    },
    close() { ws.readyState = 3 },
    /** Move the link on by STEP_MS, then let deflate catch up (real time, no simulated time). */
    async step(clock) {
      let budget = linkBytesPerMs * STEP_MS
      while (budget > 0 && pending.length) {
        const head = pending[0]
        const n = Math.min(head.left, budget)
        head.left -= n
        budget -= n
        if (head.left === 0) { pending.shift(); head.cb() }
      }
      clock.advance(STEP_MS)
      await ws.settle()
    },
    async settle() {
      for (let i = 0; i < 10_000 && (sender._state !== 0 || sender._queue.length > 0); i++) {
        await new Promise((r) => realSetImmediate(r))
      }
      // Stream callbacks run on process.nextTick.
      await new Promise((r) => realSetImmediate(r))
    },
    idle: () => pending.length === 0 && sender._bufferedBytes === 0,
    destroy() { socket.destroy(); pmd.cleanup() },
  }
  return ws
}

describe('#9924 — replay pacing with the real ws sender and permessage-deflate over 1 Mbit/s', () => {
  let clock
  beforeEach(() => { clock = installVirtualClock() })
  afterEach(() => clock.uninstall())

  it('a live frame finishing compression mid-write does not read as link progress', async () => {
    const ws = makeDeflateLink()
    try {
      // A replay of 100 KB entries that deflate keeps at about 75 KB on the wire.
      const entries = Array.from({ length: 10 }, (_, i) => ({ type: 'tool_result', toolUseId: `t${i}`, result: noise(100 * KB, i + 1) }))
      let done = false
      sendChunkedWithBackpressure(ws, entries, { emit: (e) => ws.send(JSON.stringify(e)), onDone: () => { done = true } })
      await ws.settle()
      // Live stream frames (compressible text) every 100 ms while it runs.
      const live = JSON.stringify({ type: 'stream_delta', sessionId: 's', messageId: 'm', delta: 'the quick brown fox '.repeat(200) })
      let steps = 0
      for (; steps < 20_000 && !done; steps++) {
        if (steps % 5 === 0) ws.send(live)
        await ws.step(clock)
      }
      assert.ok(done, 'the replay finished')
      assert.equal(replayPauseThreshold(ws, MAX_PAUSE), REPLAY_PACE_MIN_BYTES, 'a 1 Mbit/s link never raises the threshold')
      // At most one entry (deflate input, ~100 KB) beside a floor-sized buffer.
      assert.ok(ws.peak <= REPLAY_PACE_MIN_BYTES * 2 + 110 * KB, `queued ${ws.peak} bytes`)
    } finally {
      ws.destroy()
    }
  })

  it('a fast link proves itself through deflate and keeps its pace', async (t) => {
    // 100 Mbit/s; 2,000 entries of about 4 KB. Writes complete between polls, so the
    // socket's write queue reads 0 at every poll. Before pacing this took 640 ms.
    const ws = makeDeflateLink(12_500)
    try {
      const entries = Array.from({ length: 2000 }, (_, i) => ({ type: 'tool_result', toolUseId: `t${i}`, result: noise(4000, i + 1) }))
      let done = false
      sendChunkedWithBackpressure(ws, entries, { emit: (e) => ws.send(JSON.stringify(e)), onDone: () => { done = true } })
      await ws.settle()
      let steps = 0
      for (; steps < 20_000 && (!done || !ws.idle()); steps++) await ws.step(clock)
      assert.ok(done, 'the replay finished')
      const ms = steps * STEP_MS
      t.diagnostic(`fast deflate link: last byte at ${ms} ms (before pacing ${FAST_PRE_PACING_MS} ms)`)
      assert.equal(replayPauseThreshold(ws, MAX_PAUSE), MAX_PAUSE, 'the threshold reached the fixed one')
      assert.ok(ms <= FAST_PRE_PACING_MS * 1.2, `took ${ms} ms; before pacing ${FAST_PRE_PACING_MS} ms`)
    } finally {
      ws.destroy()
    }
  })
})
