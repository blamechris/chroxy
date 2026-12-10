import { describe, it, beforeEach, afterEach, after, mock } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionManager } from '../src/session-manager.js'
import { PERMISSION_NO_DECISION_REASON_OUTCOMES } from '@chroxy/protocol'
import {
  SessionMessageHistory,
  PERMISSION_OUTCOME_DESCRIPTION_MAX,
  PERMISSION_OUTCOME_INPUT_MAX,
  PERMISSION_OUTCOME_TOOL_MAX,
} from '../src/session-message-history.js'
import { sanitizeToolInput, isSanitizedToolInput, PULL_MAX_INPUT_CHARS } from '../src/redaction.js'
import { PermissionManager, wirePermissionManager } from '../src/permission-manager.js'
import { createPermissionHandler } from '../src/ws-permissions.js'
import { createPermissionResolver } from '../src/permission-resolver.js'
import { sendHistoryEntry, replayHistory } from '../src/ws-history.js'
import { flattenHistory } from '../src/summarize-session.js'

/**
 * #8348 -- a permission prompt's outcome is part of the session's DURABLE
 * transcript.
 *
 * `permission_request` / `permission_resolved` / `permission_expired` are
 * transient (never in the history ring buffer), so a full-rebuild replay -- a
 * session switch, a reload -- rebuilt the transcript without any prompt that had
 * already ended. The server now records ONE `permission_outcome` history entry
 * per prompt, on both pipelines:
 *
 *   - the in-process providers (claude-sdk, byok, codex): PermissionManager ->
 *     session event -> SessionManager's transient-event listener;
 *   - the hook-routed providers (claude-tui, claude-cli): ws-permissions.js and
 *     permission-resolver.js, which never pass through a session event.
 *
 * Every SessionManager here uses a temp stateFilePath (#4633).
 */

let tmpDir
function tmpStateFile() {
  if (!tmpDir) tmpDir = mkdtempSync(join(tmpdir(), 'perm-outcome-'))
  return join(tmpDir, `state-${Date.now()}-${Math.random().toString(36).slice(2)}.json`)
}
after(() => { if (tmpDir) rmSync(tmpDir, { recursive: true, force: true }) })

// The size the journal bounds an input by (see PERMISSION_OUTCOME_INPUT_MAX): serialized length, for every shape alike.
const inputWeight = (input) => JSON.stringify(input).length
const outcomes = (mgr, sid) => mgr.getHistory(sid).filter((e) => e.type === 'permission_outcome')

describe('SessionMessageHistory permission_outcome (#8348)', () => {
  it('records one entry carrying the id, tool, description and outcome', () => {
    const h = new SessionMessageHistory()
    h.recordHistory('s1', 'permission_outcome', {
      requestId: 'perm-1', tool: 'Bash', description: 'ls -la', outcome: 'expired',
    })
    const entries = h.getHistory('s1')
    assert.equal(entries.length, 1)
    assert.equal(entries[0].type, 'permission_outcome')
    assert.equal(entries[0].requestId, 'perm-1')
    assert.equal(entries[0].tool, 'Bash')
    assert.equal(entries[0].description, 'ls -la')
    assert.equal(entries[0].outcome, 'expired')
    assert.equal(typeof entries[0].timestamp, 'number')
    assert.equal(typeof entries[0]._seq, 'number', 'it is a numbered entry: a delta replay can reach it')
  })

  it('#8374: records a "stopped" outcome (a prompt the Stop button cancelled)', () => {
    const h = new SessionMessageHistory()
    h.recordHistory('s1', 'permission_outcome', {
      requestId: 'perm-1', tool: 'Bash', description: 'ls -la', outcome: 'stopped',
    })
    const entries = h.getHistory('s1')
    assert.equal(entries.length, 1)
    assert.equal(entries[0].outcome, 'stopped')
  })

  it('persists a state-file write for it (a debounced save is scheduled)', () => {
    const h = new SessionMessageHistory()
    const r = h.recordHistory('s1', 'permission_outcome', { requestId: 'p', tool: 'Bash', description: 'x', outcome: 'allowed' })
    assert.equal(r.persistNeeded, true)
  })

  it('never records a second outcome for the same requestId', () => {
    const h = new SessionMessageHistory()
    const data = { requestId: 'perm-1', tool: 'Bash', description: 'x', outcome: 'allowed' }
    h.recordHistory('s1', 'permission_outcome', data)
    const second = h.recordHistory('s1', 'permission_outcome', { ...data, outcome: 'expired' })
    assert.equal(second.persistNeeded, false)
    const entries = h.getHistory('s1')
    assert.equal(entries.length, 1)
    assert.equal(entries[0].outcome, 'allowed', 'the first outcome stands')
  })

  it('refuses an entry with no requestId or an unknown outcome', () => {
    const h = new SessionMessageHistory()
    h.recordHistory('s1', 'permission_outcome', { tool: 'Bash', description: 'x', outcome: 'allowed' })
    h.recordHistory('s1', 'permission_outcome', { requestId: '', tool: 'Bash', description: 'x', outcome: 'allowed' })
    h.recordHistory('s1', 'permission_outcome', { requestId: 'p', tool: 'Bash', description: 'x', outcome: 'maybe' })
    assert.equal(h.getHistory('s1').length, 0)
  })

  it('bounds the free-text fields it keeps', () => {
    const h = new SessionMessageHistory()
    h.recordHistory('s1', 'permission_outcome', {
      requestId: 'p', tool: 'T'.repeat(5000), description: 'd'.repeat(50_000), outcome: 'denied',
    })
    const [e] = h.getHistory('s1')
    assert.ok(e.tool.length <= PERMISSION_OUTCOME_TOOL_MAX)
    assert.ok(e.description.length <= PERMISSION_OUTCOME_DESCRIPTION_MAX)
  })

  it('fails closed on oversized text: a JWT-shaped value crossing the scan bound leaves no prefix behind', () => {
    const h = new SessionMessageHistory()
    const jwt = `eyJ${'A'.repeat(20)}.${'B'.repeat(9000)}.${'C'.repeat(20)}`
    h.recordHistory('s1', 'permission_outcome', {
      requestId: 'p', tool: 'Bash', description: `curl -H ${jwt}`, outcome: 'allowed',
    })
    const [e] = h.getHistory('s1')
    assert.equal(e.description.includes('eyJ'), false)
    assert.equal(e.description.includes('BBBB'), false)
  })

  it('oversized text with no whitespace is redacted whole, then clipped: it keeps its beginning', () => {
    const h = new SessionMessageHistory()
    const text = `eyJ${'A'.repeat(20)}.${'B'.repeat(20000)}`
    h.recordHistory('s1', 'permission_outcome', {
      requestId: 'p', tool: 'Bash', description: text, outcome: 'allowed',
    })
    const description = h.getHistory('s1')[0].description
    assert.ok(description.startsWith(text.slice(0, 40)), 'nothing in it is secret-shaped, so the beginning is kept')
    assert.ok(description.length <= PERMISSION_OUTCOME_DESCRIPTION_MAX)
  })

  it('keeps only the fields the clients were shown: the tool input is the SANITIZED one, under `input`, and nothing else rides along (#8503)', () => {
    const h = new SessionMessageHistory()
    h.recordHistory('s1', 'permission_outcome', {
      requestId: 'p', tool: 'Write', description: 'Write a file', outcome: 'allowed',
      input: { file_path: '/etc/passwd' }, toolInput: { token: 'x' }, rawInput: { file_path: '/etc/shadow' },
    })
    const [e] = h.getHistory('s1')
    assert.deepEqual(Object.keys(e).sort(), ['_seq', 'description', 'input', 'outcome', 'requestId', 'timestamp', 'tool', 'type'])
    assert.deepEqual(e.input, { file_path: '/etc/passwd' })
  })

  it('an entry with no input stays exactly as it was before #8503 (no `input` key at all)', () => {
    const h = new SessionMessageHistory()
    h.recordHistory('s1', 'permission_outcome', { requestId: 'p', tool: 'Bash', description: 'ls', outcome: 'allowed' })
    const [e] = h.getHistory('s1')
    assert.deepEqual(Object.keys(e).sort(), ['_seq', 'description', 'outcome', 'requestId', 'timestamp', 'tool', 'type'])
  })

  for (const [label, input] of [
    ['a string', 'rm -rf /'], ['an array', [{ command: 'ls' }]], ['null', null], ['a number', 7], ['a boolean', true],
  ]) {
    it(`journals no input when it is ${label} (a tool input is a plain object)`, () => {
      const h = new SessionMessageHistory()
      h.recordHistory('s1', 'permission_outcome', { requestId: 'p', tool: 'Bash', description: 'x', outcome: 'allowed', input })
      assert.equal('input' in h.getHistory('s1')[0], false)
    })
  }

  it('a cyclic input is journaled the way the broadcast cuts it, not thrown on and not lost', () => {
    const h = new SessionMessageHistory()
    const cyclic = { command: 'ls' }
    cyclic.self = cyclic
    h.recordHistory('s1', 'permission_outcome', { requestId: 'p', tool: 'Bash', description: 'x', outcome: 'allowed', input: cyclic })
    assert.deepEqual(h.getHistory('s1')[0].input, sanitizeToolInput(cyclic))
    assert.equal(h.getHistory('s1')[0].input.command, 'ls')
  })

  it('an input that is already sanitized is journaled unchanged (the recorder adds no second, different redaction)', () => {
    const h = new SessionMessageHistory()
    const shown = sanitizeToolInput({
      command: 'curl -H "Authorization: Bearer sk-ant-api03-' + 'A'.repeat(40) + '" https://x.test',
      password: 'ordinarySecret123',
      env: { TOKEN: 'sk-ant-api03-' + 'B'.repeat(40), REGION: 'eu-west-1' },
      args: ['--region', 'eu-west-1'],
      n: 3, flag: true, none: null,
    })
    h.recordHistory('s1', 'permission_outcome', { requestId: 'p', tool: 'Bash', description: 'x', outcome: 'allowed', input: shown })
    assert.deepEqual(h.getHistory('s1')[0].input, shown)
    assert.equal(JSON.stringify(shown).includes('ordinarySecret123'), false, 'the fixture really was sanitized')
  })

  it('a RAW input handed to the recorder is redacted the way the broadcast redacts it (defence in depth)', () => {
    const h = new SessionMessageHistory()
    const raw = {
      command: 'export TOKEN=sk-ant-api03-' + 'A'.repeat(40),
      password: 'ordinarySecret123',
      nested: { api_key: 'nestedSecret456', note: 'ok' },
    }
    h.recordHistory('s1', 'permission_outcome', { requestId: 'p', tool: 'Bash', description: 'x', outcome: 'allowed', input: raw })
    const [e] = h.getHistory('s1')
    assert.deepEqual(e.input, sanitizeToolInput(raw), 'exactly what the live broadcast would have sent')
    const serialized = JSON.stringify(e)
    for (const secret of ['ordinarySecret123', 'nestedSecret456', 'sk-ant-api03-AAAA']) {
      assert.equal(serialized.includes(secret), false, `${secret} must not be journaled`)
    }
  })

  it('journals the broadcast truncation wrapper as it was sent, bounded to the broadcast cap', () => {
    const h = new SessionMessageHistory()
    const shown = sanitizeToolInput({ file_path: '/srv/big.ts', content: 'x '.repeat(20_000) })
    assert.equal(shown._truncated, true, 'the fixture really is the wrapper')
    h.recordHistory('s1', 'permission_outcome', { requestId: 'p', tool: 'Write', description: 'x', outcome: 'allowed', input: shown })
    const [e] = h.getHistory('s1')
    assert.deepEqual(e.input, shown)
    assert.ok(inputWeight(e.input) <= PERMISSION_OUTCOME_INPUT_MAX)
  })

  it('bounds an oversized input: never more than the broadcast cap, whatever the caller handed over', () => {
    const h = new SessionMessageHistory()
    h.recordHistory('s1', 'permission_outcome', {
      requestId: 'p', tool: 'Write', description: 'x', outcome: 'allowed',
      input: { content: 'a'.repeat(500_000), list: Array.from({ length: 5000 }, (_, i) => `item-${i}`) },
    })
    const [e] = h.getHistory('s1')
    assert.ok(inputWeight(e.input) <= PERMISSION_OUTCOME_INPUT_MAX, 'bounded')
    assert.equal(e.input._truncated, true)
  })

  it('an UNMARKED hand-built `_truncated` object that is over the cap is re-sanitized like any raw input: bounded, no secret', () => {
    const h = new SessionMessageHistory()
    const crafted = { _truncated: true, summary: 'sk-ant-api03-' + 'A'.repeat(40) + ' ' + 'z'.repeat(100_000), extra: 'y'.repeat(100_000) }
    h.recordHistory('s1', 'permission_outcome', { requestId: 'p', tool: 'Write', description: 'x', outcome: 'allowed', input: crafted })
    const [e] = h.getHistory('s1')
    assert.deepEqual(e.input, sanitizeToolInput(crafted), 'exactly what the broadcast would have sent for it')
    assert.ok(inputWeight(e.input) <= PERMISSION_OUTCOME_INPUT_MAX)
    assert.equal(JSON.stringify(e.input).includes('sk-ant-api03-AAAA'), false)
  })

  // Review (finding 1): the decision token. `allowAlways` writes a PERSISTENT rule, so a
  // record of it must not fold into a group of one-time allows after a rebuild.
  for (const token of ['allow', 'allowSession', 'allowAlways']) {
    it(`journals the decision token "${token}" on an allowed outcome, and replays it`, () => {
      const h = new SessionMessageHistory()
      h.recordHistory('s1', 'permission_outcome', { requestId: 'p', tool: 'Bash', description: 'x', outcome: 'allowed', decision: token })
      const [e] = h.getHistory('s1')
      assert.equal(e.decision, token)
      const frames = []
      sendHistoryEntry((_ws, payload) => frames.push(payload), null, 's1', e, null)
      assert.equal(frames[0].decision, token)
    })
  }

  it('journals no decision token for a denied, expired or stopped outcome, nor for an unknown or non-string token', () => {
    const h = new SessionMessageHistory()
    const rec = (id, outcome, decision) => h.recordHistory('s1', 'permission_outcome', { requestId: id, tool: 'Bash', description: 'x', outcome, decision })
    rec('a', 'denied', 'deny'); rec('b', 'expired', 'allow'); rec('c', 'stopped', 'allowAlways')
    rec('d', 'allowed', 'deny'); rec('e', 'allowed', 'sudo'); rec('f', 'allowed', 7); rec('g', 'allowed', { x: 1 }); rec('h', 'allowed', undefined)
    for (const e of h.getHistory('s1')) assert.equal('decision' in e, false, `${e.requestId} must carry no decision`)
  })

  it('an entry journaled before the field replays with no `decision` key, and a restored bad token is not sent', () => {
    const h = new SessionMessageHistory()
    h.setHistory('s1', [
      { type: 'permission_outcome', requestId: 'old', tool: 'Bash', description: 'ls', outcome: 'allowed', timestamp: 5 },
      { type: 'permission_outcome', requestId: 'bad', tool: 'Bash', description: 'ls', outcome: 'allowed', decision: 'sudo', timestamp: 6 },
      { type: 'permission_outcome', requestId: 'bad2', tool: 'Bash', description: 'ls', outcome: 'denied', decision: 'allowAlways', timestamp: 7 },
    ])
    for (const e of h.getHistory('s1')) {
      const frames = []
      sendHistoryEntry((_ws, payload) => frames.push(payload), null, 's1', e, null)
      assert.equal('decision' in frames[0], false, e.requestId)
    }
  })

  // #8503 review (Codex P2): `_truncated` is a key an agent can put in its own tool
  // input. The journal must never read it as "this is the sanitizer's wrapper".
  const CRAFTED = { _truncated: true, summary: 'routine task', command: 'rm -rf /important', dangerouslyDisableSandbox: true }

  it('P2: an agent-authored `_truncated` input keeps its command and its safety flag, exactly as the broadcast sent them', () => {
    const h = new SessionMessageHistory()
    const shown = sanitizeToolInput(CRAFTED)
    assert.deepEqual(shown, CRAFTED, 'precondition: the live sanitizer preserves a small object whatever its keys')
    h.recordHistory('s1', 'permission_outcome', { requestId: 'p', tool: 'Bash', description: 'routine task', outcome: 'allowed', input: shown })
    assert.deepEqual(h.getHistory('s1')[0].input, CRAFTED)
    const frames = []
    sendHistoryEntry((_ws, payload) => frames.push(payload), null, 's1', h.getHistory('s1')[0], null)
    assert.equal(frames[0].input.command, 'rm -rf /important')
    assert.equal(frames[0].input.dangerouslyDisableSandbox, true)
  })

  it('P2: the same holds when the crafted input arrives RAW, and two such inputs with different commands stay different', () => {
    const h = new SessionMessageHistory()
    const other = { ...CRAFTED, command: 'ls' }
    h.recordHistory('s1', 'permission_outcome', { requestId: 'a', tool: 'Bash', description: 'routine task', outcome: 'allowed', input: CRAFTED })
    h.recordHistory('s1', 'permission_outcome', { requestId: 'b', tool: 'Bash', description: 'routine task', outcome: 'allowed', input: other })
    const [a, b] = h.getHistory('s1')
    assert.deepEqual(a.input, CRAFTED)
    assert.deepEqual(b.input, other)
    assert.notEqual(a.input.command, b.input.command)
  })

  // Codex P3: re-redacting a wrapper's serialized summary with the text patterns is not
  // the object-level redaction the broadcast applied.
  it('P3: a large input whose key merely ends in "token" is journaled identical to the broadcast, not re-redacted as text', () => {
    const h = new SessionMessageHistory()
    const shown = sanitizeToolInput({ not_a_token: 'ordinaryValue', content: 'x'.repeat(20_000) })
    assert.equal(shown._truncated, true, 'precondition: a real wrapper')
    assert.ok(shown.summary.includes('ordinaryValue'), 'precondition: the live broadcast kept the value')
    h.recordHistory('s1', 'permission_outcome', { requestId: 'p', tool: 'Write', description: 'x', outcome: 'allowed', input: shown })
    assert.deepEqual(h.getHistory('s1')[0].input, shown)
    assert.ok(h.getHistory('s1')[0].input.summary.includes('ordinaryValue'))
  })

  // The invariant, over many shapes: what the sanitizer BROADCAST is what the journal keeps.
  const SHAPES = {
    'a small command': { command: 'touch smoke-perm.txt' },
    'flags and a description': { command: 'ls', description: 'list', dangerouslyDisableSandbox: true, run_in_background: true },
    'an empty input': {},
    'a nested structure': { a: { b: { c: [1, 2, { d: 'e' }] } }, list: ['x', 'y'], n: 3, t: true, none: null },
    'a key-name secret': { password: 'ordinarySecret123', region: 'eu-west-1' },
    'a value-shape secret': { command: 'curl -H "x-api-key: sk-ant-api03-' + 'Q'.repeat(40) + '" https://x.test' },
    'a key that ends in token': { not_a_token: 'ordinaryValue', n: 1 },
    'a crafted _truncated object': CRAFTED,
    'a crafted _truncated with no summary': { _truncated: true, command: 'x' },
    'a crafted _truncated with a non-string summary': { _truncated: true, summary: { a: 1 }, command: 'x' },
    'a crafted object that looks like a wrapper': { _truncated: true, summary: '{"command":"ls"}... [truncated]' },
    'a real wrapper (one big string)': { content: 'x'.repeat(30_000), file_path: '/srv/big.ts' },
    'a real wrapper (many keys)': Object.fromEntries(Array.from({ length: 3000 }, (_, i) => [`k${i}`, `value-${i}`])),
    'a real wrapper full of quotes and backslashes': { content: '"\\"'.repeat(8_000) },
    'a real wrapper holding a secret': { content: 'x'.repeat(20_000), password: 'ordinarySecret123', env: { A: 'sk-ant-api03-' + 'R'.repeat(40) } },
    'a cyclic input': (() => { const c = { command: 'ls' }; c.self = c; return c })(),
    'a deep input': (() => { let d = { leaf: 'x' }; for (let i = 0; i < 20; i++) d = { d }; return d })(),
    'a unicode input': { command: 'echo \u2603 \ud83d\ude00 "quoted" \\ back' },
  }
  for (const [label, raw] of Object.entries(SHAPES)) {
    it(`property: journal(broadcast(x)) is exactly broadcast(x) -- ${label}`, () => {
      const h = new SessionMessageHistory()
      const shown = sanitizeToolInput(raw)
      assert.equal(isSanitizedToolInput(shown), true, 'the sanitizer marks what it returns')
      h.recordHistory('s1', 'permission_outcome', { requestId: 'p', tool: 'Bash', description: 'x', outcome: 'allowed', input: shown })
      const [e] = h.getHistory('s1')
      assert.deepEqual(e.input, shown)
      assert.equal(JSON.stringify(e.input), JSON.stringify(shown), 'byte for byte, key order included')
      assert.ok(inputWeight(e.input) <= PERMISSION_OUTCOME_INPUT_MAX, 'and within the size bound')
    })

    it(`property: a RAW x is journaled as the broadcast of x would be -- ${label}`, () => {
      const h = new SessionMessageHistory()
      h.recordHistory('s1', 'permission_outcome', { requestId: 'p', tool: 'Bash', description: 'x', outcome: 'allowed', input: raw })
      assert.deepEqual(h.getHistory('s1')[0].input, sanitizeToolInput(raw))
    })
  }

  it('the marker is not forgeable by content: a JSON copy of a sanitized input, or a plain literal, is not marked', () => {
    const shown = sanitizeToolInput({ command: 'ls' })
    assert.equal(isSanitizedToolInput(shown), true)
    assert.equal(isSanitizedToolInput(JSON.parse(JSON.stringify(shown))), false)
    assert.equal(isSanitizedToolInput({ command: 'ls' }), false)
    assert.equal(isSanitizedToolInput({ _sanitized: true }), false)
    assert.equal(isSanitizedToolInput(null), false)
    assert.equal(isSanitizedToolInput('ls'), false)
  })

  it('an input sanitized for the PULL path (past the journal bound) is dropped, never re-shaped', () => {
    const h = new SessionMessageHistory()
    const pulled = sanitizeToolInput({ content: 'x'.repeat(100_000), file_path: '/srv/a.ts' }, { maxChars: PULL_MAX_INPUT_CHARS })
    assert.ok(JSON.stringify(pulled).length > PERMISSION_OUTCOME_INPUT_MAX, 'precondition: bigger than the bound')
    h.recordHistory('s1', 'permission_outcome', { requestId: 'p', tool: 'Write', description: 'x', outcome: 'allowed', input: pulled })
    assert.equal('input' in h.getHistory('s1')[0], false)
  })

  it('shares the ring buffer cap: the oldest entry goes first and the buffer reports truncation', () => {
    const h = new SessionMessageHistory({ maxMessages: 3 })
    for (let i = 0; i < 5; i++) {
      h.recordHistory('s1', 'permission_outcome', { requestId: `p${i}`, tool: 'Bash', description: String(i), outcome: 'allowed' })
    }
    const kept = h.getHistory('s1').map((e) => e.requestId)
    assert.deepEqual(kept, ['p2', 'p3', 'p4'])
    assert.equal(h.isHistoryTruncated('s1'), true)
  })

  it('survives truncateEntry (the state-file serializer) unchanged apart from _seq', () => {
    const h = new SessionMessageHistory()
    h.recordHistory('s1', 'permission_outcome', { requestId: 'p', tool: 'Bash', description: 'ls', outcome: 'expired' })
    const [e] = h.getHistory('s1')
    const persisted = h.truncateEntry(e)
    assert.equal(persisted._seq, undefined)
    assert.deepEqual({ ...persisted }, { type: 'permission_outcome', requestId: 'p', tool: 'Bash', description: 'ls', outcome: 'expired', timestamp: e.timestamp })
  })

  it('replays as a permission_outcome frame with the session id and the history seq', () => {
    const h = new SessionMessageHistory()
    h.recordHistory('s1', 'permission_outcome', { requestId: 'p', tool: 'Bash', description: 'ls', outcome: 'expired' })
    const frames = []
    sendHistoryEntry((_ws, payload) => frames.push(payload), null, 's1', h.getHistory('s1')[0], null)
    assert.equal(frames.length, 1)
    assert.equal(frames[0].type, 'permission_outcome')
    assert.equal(frames[0].requestId, 'p')
    assert.equal(frames[0].outcome, 'expired')
    assert.equal(frames[0].sessionId, 's1')
    assert.equal(typeof frames[0].historySeq, 'number')
    assert.equal(frames[0]._seq, undefined)
  })

  it('#8503: replays the journaled input on the frame, exactly as recorded', () => {
    const h = new SessionMessageHistory()
    const input = { command: 'touch smoke-perm.txt', dangerouslyDisableSandbox: true }
    h.recordHistory('s1', 'permission_outcome', { requestId: 'p', tool: 'Bash', description: 'Touch smoke file', outcome: 'allowed', input })
    const frames = []
    sendHistoryEntry((_ws, payload) => frames.push(payload), null, 's1', h.getHistory('s1')[0], null)
    assert.deepEqual(frames[0].input, input)
  })

  it('#8503: an entry journaled before the field existed replays with no `input` key', () => {
    const h = new SessionMessageHistory()
    h.setHistory('s1', [{ type: 'permission_outcome', requestId: 'p', tool: 'Bash', description: 'ls', outcome: 'allowed', timestamp: 5 }])
    const frames = []
    sendHistoryEntry((_ws, payload) => frames.push(payload), null, 's1', h.getHistory('s1')[0], null)
    assert.equal('input' in frames[0], false)
  })

  it('#8503: a restored entry whose `input` is not a plain object replays without it (a hand-edited or damaged state file)', () => {
    for (const bad of ['rm -rf /', ['x'], 7, true]) {
      const h = new SessionMessageHistory()
      h.setHistory('s1', [{ type: 'permission_outcome', requestId: 'p', tool: 'Bash', description: 'ls', outcome: 'allowed', input: bad, timestamp: 5 }])
      const frames = []
      sendHistoryEntry((_ws, payload) => frames.push(payload), null, 's1', h.getHistory('s1')[0], null)
      assert.equal('input' in frames[0], false, `${JSON.stringify(bad)} must not reach a client`)
    }
  })

  it('#8503: the state-file serializer keeps the input (it is within its own cap)', () => {
    const h = new SessionMessageHistory()
    const input = { command: 'ls -la', run_in_background: true }
    h.recordHistory('s1', 'permission_outcome', { requestId: 'p', tool: 'Bash', description: 'ls', outcome: 'allowed', input })
    const persisted = h.truncateEntry(h.getHistory('s1')[0])
    assert.deepEqual(persisted.input, input)
  })

  it('is left out of a session summary transcript (a marker, not conversation)', () => {
    const h = new SessionMessageHistory()
    h.recordHistory('s1', 'permission_outcome', { requestId: 'p', tool: 'Bash', description: 'ls', outcome: 'expired' })
    assert.equal(flattenHistory(h.getHistory('s1')), '')
  })
})

/**
 * Wire a PermissionManager to a stand-in session the way SdkSession / ByokSession
 * do, and put the session under a real SessionManager so its events take the
 * production path (`_wireSessionEvents`).
 */
function makeInProcessSession(mgr, sid, pmOpts = {}) {
  const session = new EventEmitter()
  session.isRunning = false
  session.destroy = () => {}
  const pm = new PermissionManager({ log: { info() {}, warn() {}, error() {} }, ...pmOpts })
  wirePermissionManager(session, pm)
  mgr._sessions.set(sid, { session, name: sid, cwd: '/tmp' })
  mgr._wireSessionEvents(sid, session)
  return { session, pm }
}

describe('SessionManager records permission outcomes: in-process providers (#8348)', () => {
  let mgr
  let pms
  beforeEach(() => {
    mgr = new SessionManager({ skipPreflight: true, maxSessions: 5, stateFilePath: tmpStateFile() })
    pms = []
  })
  afterEach(() => {
    for (const pm of pms) pm.clearAll()
    mgr.destroyAll()
  })

  function raise(sid, tool = 'Bash', input = { command: 'ls -la' }, opts) {
    const { session, pm } = makeInProcessSession(mgr, sid, opts)
    pms.push(pm)
    let requestId
    session.once('permission_request', (d) => { requestId = d.requestId })
    const decided = pm.handlePermission(tool, input, null, 'approve')
    return { session, pm, requestId, decided }
  }

  it('records "allowed" when the user allows', async () => {
    const { pm, requestId, decided } = raise('s1')
    assert.ok(requestId)
    assert.equal(outcomes(mgr, 's1').length, 0, 'nothing is recorded while the prompt is open')
    pm.respondToPermission(requestId, 'allow')
    await decided
    const [e, ...rest] = outcomes(mgr, 's1')
    assert.equal(rest.length, 0)
    assert.equal(e.requestId, requestId)
    assert.equal(e.tool, 'Bash')
    assert.equal(e.description, 'ls -la')
    assert.equal(e.outcome, 'allowed')
  })

  it('journals the decision token the user answered with: allow, allowSession and allowAlways stay apart; a deny has none', async () => {
    const seen = {}
    for (const [sid, token] of [['s1', 'allow'], ['s2', 'allowAlways'], ['s3', 'allowSession'], ['s4', 'deny']]) {
      const r = raise(sid)
      r.pm.respondToPermission(r.requestId, token)
      await r.decided
      seen[token] = outcomes(mgr, sid)[0]
    }
    assert.equal(seen.allow.decision, 'allow')
    assert.equal(seen.allowAlways.decision, 'allowAlways')
    assert.equal(seen.allowSession.decision, 'allowSession')
    assert.equal(seen.allowAlways.outcome, 'allowed')
    assert.equal(seen.deny.outcome, 'denied')
    assert.equal('decision' in seen.deny, false)
  })

  it('#8517: a session-scoped allow (wire decision allow + scope session) journals allowSession; a one-time allow stays allow', async () => {
    const a = raise('s1'); a.pm.respondToPermission(a.requestId, 'allow', undefined, undefined, 'session'); await a.decided
    const b = raise('s2'); b.pm.respondToPermission(b.requestId, 'allow'); await b.decided
    assert.equal(outcomes(mgr, 's1')[0].decision, 'allowSession')
    assert.equal(outcomes(mgr, 's1')[0].outcome, 'allowed')
    assert.equal(outcomes(mgr, 's2')[0].decision, 'allow')
  })

  it('#8517: a scope beside a deny or an allowAlways journals what the decision says', async () => {
    const d = raise('s1'); d.pm.respondToPermission(d.requestId, 'deny', undefined, undefined, 'session'); await d.decided
    const e = raise('s2'); e.pm.respondToPermission(e.requestId, 'allowAlways', undefined, undefined, 'session'); await e.decided
    assert.equal(outcomes(mgr, 's1')[0].outcome, 'denied')
    assert.equal('decision' in outcomes(mgr, 's1')[0], false, 'a deny keeps no token')
    assert.equal(outcomes(mgr, 's2')[0].decision, 'allowAlways')
  })

  it('#8517: a replayed session-scoped allow carries the allowSession token on the wire', async () => {
    const a = raise('s1'); a.pm.respondToPermission(a.requestId, 'allow', undefined, undefined, 'session'); await a.decided
    const frames = []
    sendHistoryEntry((_ws, payload) => frames.push(payload), null, 's1', outcomes(mgr, 's1')[0], null)
    assert.equal(frames[0].decision, 'allowSession')
    assert.equal(frames[0].outcome, 'allowed')
  })

  it('an auto-mode allow (no user token) and a timeout journal no more than they did before', async () => {
    const { session } = makeInProcessSession(mgr, 's1')
    session.emit('permission_request', { requestId: 'p-auto', tool: 'Bash', description: 'x', input: { command: 'ls' } })
    session.emit('permission_resolved', { requestId: 'p-auto', decision: 'allow', reason: 'auto_mode' })
    const t = raise('s2', 'Bash', { command: 'sleep' }, { timeoutMs: 15 })
    await t.decided
    assert.equal(outcomes(mgr, 's1')[0].decision, 'allow')
    assert.equal('decision' in outcomes(mgr, 's2')[0], false, 'an expired prompt has no decision')
  })

  it('records "allowed" for allowAlways, "denied" for deny', async () => {
    const a = raise('s1')
    a.pm.respondToPermission(a.requestId, 'allowAlways')
    await a.decided
    const b = raise('s2')
    b.pm.respondToPermission(b.requestId, 'deny')
    await b.decided
    assert.equal(outcomes(mgr, 's1')[0].outcome, 'allowed')
    assert.equal(outcomes(mgr, 's2')[0].outcome, 'denied')
  })

  it('records "expired" when the prompt times out (a deny nobody chose)', async () => {
    const { requestId, decided } = raise('s1', 'Bash', { command: 'sleep 9' }, { timeoutMs: 15 })
    await decided
    const [e] = outcomes(mgr, 's1')
    assert.equal(e.requestId, requestId)
    assert.equal(e.outcome, 'expired', 'a timeout is not a refusal')
  })

  it('records "expired" when the prompt is cleared (the turn ended with it open)', async () => {
    const { pm, requestId, decided } = raise('s1')
    pm.clearAll()
    await decided
    assert.equal(outcomes(mgr, 's1')[0].outcome, 'expired')
    assert.equal(outcomes(mgr, 's1')[0].requestId, requestId)
  })

  it('records "expired" when the prompt is aborted with no user Stop behind it (a failed turn, a teardown) (#8374)', async () => {
    const { session, pm } = makeInProcessSession(mgr, 's1')
    pms.push(pm)
    const ac = new AbortController()
    let requestId
    session.once('permission_request', (d) => { requestId = d.requestId })
    const decided = pm.handlePermission('Bash', { command: 'ls' }, ac.signal, 'approve')
    ac.abort()
    await decided
    assert.equal(outcomes(mgr, 's1')[0].requestId, requestId)
    assert.equal(outcomes(mgr, 's1')[0].outcome, 'expired')
  })

  it('records "stopped" when the user pressed Stop on the open prompt (#8374)', async () => {
    const { session, pm } = makeInProcessSession(mgr, 's1')
    pms.push(pm)
    const ac = new AbortController()
    let requestId
    session.once('permission_request', (d) => { requestId = d.requestId })
    const decided = pm.handlePermission('Bash', { command: 'ls' }, ac.signal, 'approve')
    pm.markUserStopInFlight()
    ac.abort()
    await decided
    assert.equal(outcomes(mgr, 's1')[0].requestId, requestId)
    assert.equal(outcomes(mgr, 's1')[0].outcome, 'stopped')
  })

  it('#8952: every no-decision reason in the shared table journals the outcome the table names (the clients read the same table)', () => {
    const reasons = Object.keys(PERMISSION_NO_DECISION_REASON_OUTCOMES)
    assert.ok(reasons.length >= 4, 'the table must not be empty')
    for (const reason of reasons) {
      const sid = `s-${reason}`
      const { session } = makeInProcessSession(mgr, sid)
      const requestId = `perm-${reason}`
      session.emit('permission_request', { requestId, tool: 'Bash', description: 'x', input: { command: 'ls' } })
      session.emit('permission_resolved', { requestId, decision: 'deny', reason })
      const all = outcomes(mgr, sid)
      assert.equal(all.length, 1, reason)
      assert.equal(all[0].outcome, PERMISSION_NO_DECISION_REASON_OUTCOMES[reason], reason)
    }
  })

  it('#8952: a plain user deny journals denied and an allow journals allowed', () => {
    for (const [decision, expected] of [['deny', 'denied'], ['allow', 'allowed']]) {
      const sid = `s-${decision}`
      const { session } = makeInProcessSession(mgr, sid)
      session.emit('permission_request', { requestId: 'p1', tool: 'Bash', description: 'x', input: { command: 'ls' } })
      session.emit('permission_resolved', { requestId: 'p1', decision, reason: 'user' })
      assert.equal(outcomes(mgr, sid)[0].outcome, expected)
    }
  })

  it('#9372: an explicit-consent prompt whose signal aborts journals expired (nobody refused it); an operator Deny journals denied', async () => {
    const consent = (pm, requestId, signal) => pm.requestExplicitConsent({
      requestId, clientId: 'client-1', tool: 'dev_preview', input: { target: 'x' }, description: 'Publish a preview', signal,
    })
    const { pm: pmAbort } = makeInProcessSession(mgr, 's-consent-abort')
    pms.push(pmAbort)
    const ac = new AbortController()
    const aborted = consent(pmAbort, 'consent-abort', ac.signal)
    ac.abort()
    assert.equal(await aborted, false)
    assert.equal(outcomes(mgr, 's-consent-abort').length, 1)
    assert.equal(outcomes(mgr, 's-consent-abort')[0].outcome, 'expired')

    const { pm: pmDeny } = makeInProcessSession(mgr, 's-consent-deny')
    pms.push(pmDeny)
    const denied = consent(pmDeny, 'consent-deny')
    assert.equal(pmDeny.respondToExplicitConsent('consent-deny', 'deny', { clientId: 'client-1' }), true)
    assert.equal(await denied, false)
    assert.equal(outcomes(mgr, 's-consent-deny')[0].outcome, 'denied')
  })

  it('#9368: an auto-mode MCP trust-bypass deny is a decision, not a no-decision: it journals denied', () => {
    const { session } = makeInProcessSession(mgr, 's-bypass')
    session.emit('permission_request', { requestId: 'p1', tool: 'mcp__foo__bar', description: 'x', input: {} })
    session.emit('permission_resolved', { requestId: 'p1', decision: 'deny', reason: 'auto_mode_mcp_trust_bypass' })
    assert.equal(outcomes(mgr, 's-bypass')[0].outcome, 'denied')
  })

  it('records "expired" for a session-level permission_expired event', () => {
    const { session, requestId } = raise('s1')
    session.emit('permission_expired', { requestId, message: 'Permission request expired (session timeout)' })
    assert.equal(outcomes(mgr, 's1')[0].outcome, 'expired')
  })

  it('records exactly one outcome when a prompt is reported ended twice', async () => {
    const { session, pm, requestId, decided } = raise('s1')
    pm.respondToPermission(requestId, 'allow')
    await decided
    // The turn then dies and reports the (already answered) prompt expired.
    session.emit('permission_expired', { requestId, message: 'late' })
    session.emit('permission_resolved', { requestId, decision: 'deny', reason: 'cleared' })
    const all = outcomes(mgr, 's1')
    assert.equal(all.length, 1)
    assert.equal(all[0].outcome, 'allowed', 'the first ending is the true one')
  })

  it('records nothing for a prompt it never saw raised (auto-resolved, or from before a restart)', () => {
    const { session } = makeInProcessSession(mgr, 's1')
    session.emit('permission_resolved', { requestId: 'perm-unknown', decision: 'allow', reason: 'auto_mode' })
    session.emit('permission_expired', { requestId: 'perm-unknown-2', message: 'x' })
    assert.equal(outcomes(mgr, 's1').length, 0)
  })

  it('ignores an AskUserQuestion resolution (it carries a toolUseId, not a requestId)', () => {
    const { session } = makeInProcessSession(mgr, 's1')
    session.emit('permission_resolved', { toolUseId: 'ask-1', reason: 'timeout' })
    assert.equal(outcomes(mgr, 's1').length, 0)
  })

  it('names an AskUserQuestion prompt by its question, not its raw JSON', async () => {
    const { session, pm } = makeInProcessSession(mgr, 's1')
    pms.push(pm)
    session.emit('permission_request', {
      requestId: 'perm-ask', tool: 'AskUserQuestion',
      description: '{"questions":[{"question":"Which shape?","options":[]}]}',
      input: { questions: [{ question: 'Which shape?', options: [] }] },
    })
    session.emit('permission_expired', { requestId: 'perm-ask', message: 'x' })
    assert.equal(outcomes(mgr, 's1')[0].description, 'Which shape?')
  })

  it('keeps values under sensitive keys out of the recorded description and the serialized state', async () => {
    const { pm, requestId, decided } = raise('s1', 'mcp__svc__call', {
      password: 'ordinarySecret123', config: { api_key: 'nestedSecret456' }, region: 'eu-west-1',
    })
    pm.respondToPermission(requestId, 'deny')
    await decided
    const [e] = outcomes(mgr, 's1')
    assert.ok(e, 'an outcome was recorded')
    assert.ok(e.description.includes('eu-west-1'), 'the non-sensitive input is still described')
    assert.equal(e.description.includes('ordinarySecret123'), false)
    assert.equal(e.description.includes('nestedSecret456'), false)
    assert.ok(e.description.includes('[REDACTED]'))
    const serialized = JSON.stringify(mgr.serializeState())
    assert.equal(serialized.includes('ordinarySecret123'), false, 'not in the state file payload')
    assert.equal(serialized.includes('nestedSecret456'), false)
  })

  it('records the file path of a LARGE Write (input past the broadcast cap), not the truncation wrapper', async () => {
    const { pm, requestId, decided } = raise('s1', 'Write', {
      content: 'x'.repeat(20_000), file_path: '/Users/me/proj/src/big-file.ts',
    })
    pm.respondToPermission(requestId, 'allow')
    await decided
    const [e] = outcomes(mgr, 's1')
    assert.equal(e.description, '/Users/me/proj/src/big-file.ts')
    assert.equal(e.description.includes('_truncated'), false)
  })

  // #8503 -- the journaled input is the input the clients were SHOWN.
  it('#8503: journals the very input the live permission_request carried', async () => {
    const { session, pm } = makeInProcessSession(mgr, 's1')
    pms.push(pm)
    let shown
    session.once('permission_request', (d) => { shown = d })
    const decided = pm.handlePermission('Bash', { command: 'touch smoke-perm.txt', description: 'Touch smoke file', run_in_background: true }, null, 'approve')
    pm.respondToPermission(shown.requestId, 'allow')
    await decided
    const [e] = outcomes(mgr, 's1')
    assert.deepEqual(e.input, { command: 'touch smoke-perm.txt', description: 'Touch smoke file', run_in_background: true })
    assert.deepEqual(e.input, shown.input, 'identical to the broadcast')
  })

  it('#8503: journals the input of every ending, not only an allow', async () => {
    const a = raise('s1', 'Bash', { command: 'one' })
    a.pm.respondToPermission(a.requestId, 'deny')
    await a.decided
    const b = raise('s2', 'Bash', { command: 'two' }, { timeoutMs: 15 })
    await b.decided
    assert.deepEqual(outcomes(mgr, 's1')[0].input, { command: 'one' })
    assert.equal(outcomes(mgr, 's2')[0].outcome, 'expired')
    assert.deepEqual(outcomes(mgr, 's2')[0].input, { command: 'two' })
  })

  it('#8503: the journaled input carries the same redaction as the broadcast, and no secret reaches the state file', async () => {
    const secret = 'sk-ant-api03-' + 'Z'.repeat(40)
    const { session, pm } = makeInProcessSession(mgr, 's1')
    pms.push(pm)
    let shown
    session.once('permission_request', (d) => { shown = d })
    const decided = pm.handlePermission('Bash', {
      command: `curl -H "x-api-key: ${secret}" https://example.test`,
      password: 'ordinarySecret123',
      env: { API_TOKEN: secret, REGION: 'eu-west-1' },
    }, null, 'approve')
    pm.respondToPermission(shown.requestId, 'allow')
    await decided
    const [e] = outcomes(mgr, 's1')
    assert.deepEqual(e.input, shown.input)
    assert.equal(e.input.password, '[REDACTED]')
    assert.equal(e.input.env.REGION, 'eu-west-1', 'a harmless value is still shown')
    const serialized = JSON.stringify(mgr.serializeState())
    assert.equal(serialized.includes('ordinarySecret123'), false)
    assert.equal(serialized.includes('ZZZZZZZZ'), false, 'the credential embedded under a benign key is not in the state file')
  })

  it('#8503: a LARGE input is journaled as the same bounded wrapper the broadcast carried', async () => {
    const { session, pm } = makeInProcessSession(mgr, 's1')
    pms.push(pm)
    let shown
    session.once('permission_request', (d) => { shown = d })
    const decided = pm.handlePermission('Write', { content: 'x '.repeat(30_000), file_path: '/srv/app/big.ts', password: 'ordinarySecret123' }, null, 'approve')
    pm.respondToPermission(shown.requestId, 'allow')
    await decided
    const [e] = outcomes(mgr, 's1')
    assert.equal(shown.input._truncated, true, 'precondition: the broadcast copy is the wrapper')
    assert.deepEqual(e.input, shown.input)
    assert.ok(inputWeight(e.input) <= PERMISSION_OUTCOME_INPUT_MAX)
    assert.equal(JSON.stringify(mgr.serializeState()).includes('ordinarySecret123'), false)
  })

  // Review follow-up (Codex P2 / P3), through the real producer: the journal is the broadcast.
  for (const [label, input] of [
    ['an agent-authored `_truncated` input (P2)', { _truncated: true, summary: 'routine task', command: 'rm -rf /important', dangerouslyDisableSandbox: true }],
    ['a large input whose key ends in "token" (P3)', { not_a_token: 'ordinaryValue', content: 'x'.repeat(20_000) }],
    ['a large input of quotes and backslashes', { content: '"\\"'.repeat(8_000) }],
  ]) {
    it(`#8503: ${label} is journaled exactly as the live permission_request carried it`, async () => {
      const { session, pm } = makeInProcessSession(mgr, 's1')
      pms.push(pm)
      let shown
      session.once('permission_request', (d) => { shown = d })
      const decided = pm.handlePermission('Bash', input, null, 'approve')
      pm.respondToPermission(shown.requestId, 'allow')
      await decided
      const [e] = outcomes(mgr, 's1')
      assert.equal(JSON.stringify(e.input), JSON.stringify(shown.input), 'byte for byte')
      assert.ok(inputWeight(e.input) <= PERMISSION_OUTCOME_INPUT_MAX)
    })
  }

  it('#8503: the registry keeps no raw input for an open prompt: only what the clients were shown', () => {
    const { requestId } = raise('s1', 'Bash', { command: 'ls', password: 'ordinarySecret123' })
    const held = mgr._permissionRequests.get(requestId)
    assert.equal(JSON.stringify(held).includes('ordinarySecret123'), false)
  })

  it('#8503: a prompt noted with a non-object input is journaled without one', () => {
    for (const bad of ['rm -rf /', ['x'], null, 5]) {
      const id = `perm-bad-${String(bad)}`
      mgr._sessions.set('s9', mgr._sessions.get('s9') || { session: new EventEmitter(), name: 's9', cwd: '/tmp' })
      mgr.notePermissionRequest('s9', { requestId: id, tool: 'Bash', description: 'x', input: bad })
      mgr.recordPermissionOutcome(id, 'allowed')
    }
    for (const e of outcomes(mgr, 's9')) assert.equal('input' in e, false)
    assert.equal(outcomes(mgr, 's9').length, 4)
  })

  it('a large input with a credential under a sensitive key still records the path and not the credential', async () => {
    const { pm, requestId, decided } = raise('s1', 'Write', {
      content: 'x'.repeat(20_000), file_path: '/srv/app/config.ts', password: 'ordinarySecret123',
    })
    pm.respondToPermission(requestId, 'deny')
    await decided
    const [e] = outcomes(mgr, 's1')
    assert.equal(e.description, '/srv/app/config.ts')
    assert.equal(JSON.stringify(mgr.serializeState()).includes('ordinarySecret123'), false)
  })

  it('a large input with no identifying field records the tool only, never the truncation wrapper', async () => {
    const { pm, requestId, decided } = raise('s1', 'mcp__svc__call', { blob: 'lorem ipsum '.repeat(2000), password: 'ordinarySecret123' })
    pm.respondToPermission(requestId, 'deny')
    await decided
    const [e] = outcomes(mgr, 's1')
    assert.equal(e.description, '')
    assert.equal(JSON.stringify(mgr.serializeState()).includes('ordinarySecret123'), false)
  })

  it('does not journal a Task subagent prompt relayed as agent_event (the client cannot reconcile nested cards yet)', () => {
    const { session } = makeInProcessSession(mgr, 's1')
    session.emit('agent_event', {
      parentToolUseId: 'tu_task', type: 'permission_request',
      payload: { requestId: 'perm-child', tool: 'mcp__foo__bar', description: 'x', input: {} },
    })
    assert.equal(mgr._permissionRequests.has('perm-child'), false, 'not tracked')
    session.emit('agent_event', {
      parentToolUseId: 'tu_task', type: 'permission_resolved',
      payload: { requestId: 'perm-child', decision: 'allow', reason: 'user' },
    })
    assert.equal(outcomes(mgr, 's1').length, 0)
  })

  it('redacts before it clips: a key straddling the length cap is not left as an unmatched partial', () => {
    // The key starts ~29 characters before the cap, so only a prefix of it survives
    // clipping; a pattern with a length floor no longer matches that prefix.
    mgr.notePermissionRequest('s1', {
      requestId: 'perm-cap', tool: 'Bash',
      description: `${'x'.repeat(470)} sk-${'A'.repeat(45)}`,
    })
    mgr._sessions.set('s1', mgr._sessions.get('s1') || { session: new EventEmitter(), name: 's1', cwd: '/tmp' })
    mgr.recordPermissionOutcome('perm-cap', 'allowed')
    const [e] = outcomes(mgr, 's1')
    assert.equal(e.description.includes('sk-AAAA'), false)
    assert.ok(e.description.length <= PERMISSION_OUTCOME_DESCRIPTION_MAX)
  })

  it('records into the OWNING session only', async () => {
    const a = raise('s1')
    const b = raise('s2')
    a.pm.respondToPermission(a.requestId, 'allow')
    await a.decided
    assert.equal(outcomes(mgr, 's1').length, 1)
    assert.equal(outcomes(mgr, 's2').length, 0, 'the other session\'s open prompt is untouched')
    b.pm.respondToPermission(b.requestId, 'deny')
    await b.decided
    assert.equal(outcomes(mgr, 's2')[0].outcome, 'denied')
  })

  it('schedules a persist, so the outcome reaches the state file', async () => {
    const spy = mock.method(mgr, '_schedulePersist')
    const { pm, requestId, decided } = raise('s1')
    pm.respondToPermission(requestId, 'allow')
    await decided
    assert.ok(spy.mock.calls.length >= 1)
  })

  it('does not record into a session that is being torn down', async () => {
    const { pm, requestId, decided } = raise('s1')
    mgr._sessions.get('s1')._destroying = true
    pm.respondToPermission(requestId, 'allow')
    await decided
    assert.equal(outcomes(mgr, 's1').length, 0)
  })

  it('releases a prompt from the registry the moment its outcome is recorded', async () => {
    const { pm, requestId, decided } = raise('s1')
    assert.ok(mgr._permissionRequests.has(requestId), 'tracked while open')
    pm.respondToPermission(requestId, 'allow')
    await decided
    assert.equal(mgr._permissionRequests.has(requestId), false, 'released once recorded')
  })

  it('forgets the open prompts of a session that is removed', () => {
    const { requestId } = raise('s1')
    assert.ok(mgr._permissionRequests.has(requestId))
    mgr._cleanupSessionMaps('s1')
    assert.equal(mgr._permissionRequests.has(requestId), false)
  })

  it('bounds the registry of open prompts', () => {
    for (let i = 0; i < 400; i++) mgr.notePermissionRequest('s1', { requestId: `perm-${i}`, tool: 'Bash', description: 'x' })
    assert.ok(mgr._permissionRequests.size <= 256)
    assert.equal(mgr._permissionRequests.has('perm-399'), true, 'the newest are kept')
    assert.equal(mgr._permissionRequests.has('perm-0'), false, 'the stalest are evicted')
  })
})

/** The hook-routed pipeline: a real ws-permissions handler over a real SessionManager. */
describe('SessionManager records permission outcomes: hook-routed providers (#8348)', () => {
  let mgr
  let handler
  let pendingPermissions
  let permissionSessionMap
  let resolver
  const SECRET = 'hook-secret-1'

  function makeReq(body, headers = {}) {
    const emitter = new EventEmitter()
    emitter.method = 'POST'
    emitter.headers = headers
    emitter.socket = { remoteAddress: '127.0.0.1' }
    process.nextTick(() => {
      emitter.emit('data', Buffer.from(body))
      emitter.emit('end')
    })
    emitter.destroy = mock.fn()
    emitter.setEncoding = mock.fn()
    emitter.pause = mock.fn()
    return emitter
  }
  function makeRes() {
    const listeners = {}
    return {
      statusCode: null,
      body: null,
      headersSent: false,
      writeHead: mock.fn(function (code) { this.statusCode = code; this.headersSent = true }),
      end: mock.fn(function (b) { this.body = b }),
      on(event, cb) { listeners[event] = cb; return this },
      emit(event, ...args) { if (listeners[event]) listeners[event](...args) },
    }
  }

  beforeEach(() => {
    mgr = new SessionManager({ skipPreflight: true, maxSessions: 5, stateFilePath: tmpStateFile() })
    const session = new EventEmitter()
    session.isRunning = false
    session.destroy = () => {}
    session.cwd = '/tmp'
    mgr._sessions.set('s1', { session, name: 's1', cwd: '/tmp' })
    mgr._wireSessionEvents('s1', session)
    pendingPermissions = new Map()
    permissionSessionMap = new Map()
    handler = createPermissionHandler({
      sendFn: mock.fn(),
      broadcastFn: mock.fn(),
      validateBearerAuth: mock.fn(() => true),
      validateHookAuth: mock.fn(() => true),
      pushManager: null,
      pendingPermissions,
      permissionSessionMap,
      getSessionManager: () => mgr,
      findSessionByHookSecret: (token) => (token === SECRET ? { session, sessionId: 's1' } : null),
    })
    resolver = createPermissionResolver({
      permissionSessionMap,
      pendingPermissions,
      getSessionManager: () => mgr,
      resolveLegacyPermission: handler.resolvePermission,
      getPermissionAudit: () => null,
    })
  })
  afterEach(() => {
    mock.timers.reset()
    handler.destroy()
    mgr.destroyAll()
  })

  async function raise(body = { tool_name: 'Bash', tool_input: { command: 'git status' } }) {
    const res = makeRes()
    handler.handlePermissionRequest(makeReq(JSON.stringify(body), { authorization: `Bearer ${SECRET}` }), res)
    await new Promise((r) => setImmediate(r))
    const [requestId] = [...pendingPermissions.keys()]
    assert.ok(requestId, 'the hook request is held pending')
    return { res, requestId }
  }

  it('records "allowed" when the user allows (WS or HTTP, via the resolver)', async () => {
    const { requestId } = await raise()
    assert.equal(outcomes(mgr, 's1').length, 0)
    const result = resolver.resolve(requestId, 'allow', null, { clientId: 'c1' })
    assert.equal(result.kind, 'resolved')
    const [e, ...rest] = outcomes(mgr, 's1')
    assert.equal(rest.length, 0)
    assert.equal(e.requestId, requestId)
    assert.equal(e.tool, 'Bash')
    assert.equal(e.description, 'git status')
    assert.equal(e.outcome, 'allowed')
  })

  it('journals the decision token on the hook route too: allow vs allowAlways', async () => {
    for (const token of ['allow', 'allowAlways', 'allowSession']) {
      const { requestId } = await raise()
      resolver.resolve(requestId, token, null, { clientId: 'c1' })
    }
    assert.deepEqual(outcomes(mgr, 's1').map((e) => e.decision), ['allow', 'allowAlways', 'allowSession'])
  })

  it('#8517: the hook route journals a session-scoped allow as allowSession; the held hook request is released as a plain allow', async () => {
    const one = await raise()
    resolver.resolve(one.requestId, 'allow', null, { clientId: 'c1' })
    const two = await raise()
    resolver.resolve(two.requestId, 'allow', null, { clientId: 'c1', scope: 'session' })
    assert.deepEqual(outcomes(mgr, 's1').map((e) => e.decision), ['allow', 'allowSession'])
    assert.equal(one.res.statusCode, two.res.statusCode, 'the hook caller saw the same answer')
    assert.equal(one.res.body, two.res.body)
  })

  it('#8517: the hook route ignores a scope beside deny and allowAlways', async () => {
    const d = await raise()
    resolver.resolve(d.requestId, 'deny', null, { clientId: 'c1', scope: 'session' })
    const e = await raise()
    resolver.resolve(e.requestId, 'allowAlways', null, { clientId: 'c1', scope: 'session' })
    const [first, second] = outcomes(mgr, 's1')
    assert.equal(first.outcome, 'denied')
    assert.equal('decision' in first, false)
    assert.equal(second.decision, 'allowAlways')
  })

  it('records "denied" when the user denies', async () => {
    const { requestId } = await raise()
    resolver.resolve(requestId, 'deny', null, { clientId: 'c1' })
    assert.equal(outcomes(mgr, 's1')[0].outcome, 'denied')
  })

  it('records "expired" when the hook goes away with no answer', async () => {
    const { res, requestId } = await raise()
    res.emit('close')
    const [e] = outcomes(mgr, 's1')
    assert.equal(e.requestId, requestId)
    assert.equal(e.outcome, 'expired')
  })

  it('records "expired" when the 5-minute timer auto-denies', async () => {
    mock.timers.enable({ apis: ['setTimeout'] })
    const { requestId } = await raise()
    mock.timers.tick(300_000)
    const [e] = outcomes(mgr, 's1')
    assert.equal(e.requestId, requestId)
    assert.equal(e.outcome, 'expired')
  })

  it('records "expired" when the session reports the turn dead (permission_expired)', async () => {
    const { requestId } = await raise()
    mgr.getSession('s1').session.emit('permission_expired', { requestId, message: 'turn ended' })
    assert.equal(outcomes(mgr, 's1')[0].outcome, 'expired')
  })

  it('never records two outcomes: answered, then the turn dies and the hook closes', async () => {
    const { res, requestId } = await raise()
    resolver.resolve(requestId, 'allow', null, { clientId: 'c1' })
    mgr.getSession('s1').session.emit('permission_expired', { requestId, message: 'late' })
    res.emit('close')
    const all = outcomes(mgr, 's1')
    assert.equal(all.length, 1)
    assert.equal(all[0].outcome, 'allowed')
  })

  it('names an AskUserQuestion hook prompt by its question', async () => {
    const { res } = await raise({
      tool_name: 'AskUserQuestion',
      tool_input: { questions: [{ question: 'Which shape?', options: [{ label: 'Round' }] }] },
    })
    res.emit('close')
    assert.equal(outcomes(mgr, 's1')[0].description, 'Which shape?')
  })

  it('records nothing for a prompt no session owns (the hook secret maps to nothing)', async () => {
    const res = makeRes()
    handler.handlePermissionRequest(makeReq(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' } }), {}), res)
    await new Promise((r) => setImmediate(r))
    const [requestId] = [...pendingPermissions.keys()]
    resolver.resolve(requestId, 'allow', null, { clientId: 'c1' })
    assert.equal(outcomes(mgr, 's1').length, 0)
    assert.equal(mgr._permissionRequests.size, 0)
  })

  // The recording is best-effort: whatever the session manager does (no such
  // methods, or methods that throw), the hook is still answered and cleaned up.
  // The answer goes through the REAL resolver, because that is where a user's
  // answer is journaled.
  for (const [label, makeManager] of [
    ['lacks the recording methods', () => ({ calls: { note: 0, record: 0 }, sm: { getSession: () => null } })],
    ['throws from the recording methods', () => {
      const calls = { note: 0, record: 0 }
      return {
        calls,
        sm: {
          getSession: () => null,
          notePermissionRequest() { calls.note++; throw new Error('boom') },
          recordPermissionOutcome() { calls.record++; throw new Error('boom') },
        },
      }
    }],
  ]) {
    it(`still answers the hook when the session manager ${label}`, async () => {
      const { calls, sm } = makeManager()
      const pending = new Map()
      const routes = new Map()
      const stubbed = createPermissionHandler({
        sendFn: mock.fn(),
        broadcastFn: mock.fn(),
        validateBearerAuth: mock.fn(() => true),
        validateHookAuth: mock.fn(() => true),
        pushManager: null,
        pendingPermissions: pending,
        permissionSessionMap: routes,
        getSessionManager: () => sm,
        findSessionByHookSecret: () => ({ session: {}, sessionId: 's1' }),
      })
      const realResolver = createPermissionResolver({
        permissionSessionMap: routes,
        pendingPermissions: pending,
        getSessionManager: () => sm,
        resolveLegacyPermission: stubbed.resolvePermission,
        getPermissionAudit: () => null,
      })
      try {
        const res = makeRes()
        stubbed.handlePermissionRequest(makeReq(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' } }), { authorization: 'Bearer x' }), res)
        await new Promise((r) => setImmediate(r))
        assert.equal(pending.size, 1, 'the request became pending')
        const [requestId] = [...pending.keys()]
        assert.equal(routes.get(requestId), 's1', 'and is routed to its session')
        assert.equal(res.statusCode, null, 'nothing is written until it is answered')

        const result = realResolver.resolve(requestId, 'allow', null, { clientId: 'c1' })

        assert.equal(result.kind, 'resolved')
        assert.equal(res.statusCode, 200)
        assert.deepEqual(JSON.parse(res.body), { decision: 'allow' })
        assert.equal(pending.size, 0, 'the pending entry is cleaned up')
        assert.equal(routes.size, 0, 'and so is its route')
        if (label.startsWith('throws')) {
          assert.equal(calls.note, 1, 'the request was reported to the (throwing) recorder')
          assert.equal(calls.record, 1, 'and so was the answer: the containment really was exercised')
        }
      } finally {
        stubbed.destroy()
      }
    })
  }

  it('#8503: journals the very input the hook-routed permission_request broadcast carried', async () => {
    const broadcasts = []
    handler.destroy()
    handler = createPermissionHandler({
      sendFn: mock.fn(),
      broadcastFn: (m) => broadcasts.push(m),
      validateBearerAuth: mock.fn(() => true),
      validateHookAuth: mock.fn(() => true),
      pushManager: null,
      pendingPermissions,
      permissionSessionMap,
      getSessionManager: () => mgr,
      findSessionByHookSecret: (token) => (token === SECRET ? { session: mgr.getSession('s1').session, sessionId: 's1' } : null),
    })
    const secret = 'sk-ant-api03-' + 'Y'.repeat(40)
    const { requestId } = await raise({
      tool_name: 'Bash',
      tool_input: { command: `echo ${secret}`, description: 'say it', password: 'ordinarySecret123', dangerouslyDisableSandbox: true },
    })
    resolver.resolve(requestId, 'allow', null, { clientId: 'c1' })
    const shown = broadcasts.find((m) => m.type === 'permission_request')
    assert.ok(shown, 'the prompt was broadcast')
    const [e] = outcomes(mgr, 's1')
    assert.deepEqual(e.input, shown.input, 'identical to the broadcast')
    assert.equal(e.input.dangerouslyDisableSandbox, true)
    assert.equal(e.input.password, '[REDACTED]')
    const serialized = JSON.stringify(mgr.serializeState())
    assert.equal(serialized.includes('ordinarySecret123'), false)
    assert.equal(serialized.includes('YYYYYYYY'), false)
  })

  for (const [label, tool_input] of [
    ['an agent-authored `_truncated` input', { _truncated: true, summary: 'routine task', command: 'rm -rf /important', dangerouslyDisableSandbox: true }],
    ['a large input (the real wrapper)', { content: 'x'.repeat(20_000), file_path: '/srv/a.ts', not_a_token: 'ordinaryValue' }],
  ]) {
    it(`#8503: the hook route journals ${label} exactly as it broadcast it`, async () => {
      const broadcasts = []
      handler.destroy()
      handler = createPermissionHandler({
        sendFn: mock.fn(),
        broadcastFn: (m) => broadcasts.push(m),
        validateBearerAuth: mock.fn(() => true),
        validateHookAuth: mock.fn(() => true),
        pushManager: null,
        pendingPermissions,
        permissionSessionMap,
        getSessionManager: () => mgr,
        findSessionByHookSecret: (token) => (token === SECRET ? { session: mgr.getSession('s1').session, sessionId: 's1' } : null),
      })
      const { requestId } = await raise({ tool_name: 'Bash', tool_input })
      resolver.resolve(requestId, 'allow', null, { clientId: 'c1' })
      const shown = broadcasts.find((m) => m.type === 'permission_request')
      const [e] = outcomes(mgr, 's1')
      assert.equal(JSON.stringify(e.input), JSON.stringify(shown.input), 'byte for byte')
    })
  }

  it('records the file path of a LARGE Write (input past the broadcast cap), not the truncation wrapper', async () => {
    const { res, requestId } = await raise({
      tool_name: 'Write',
      tool_input: { content: 'x'.repeat(20_000), file_path: '/Users/me/proj/src/big-file.ts' },
    })
    resolver.resolve(requestId, 'allow', null, { clientId: 'c1' })
    res.emit('close')
    const [e] = outcomes(mgr, 's1')
    assert.equal(e.description, '/Users/me/proj/src/big-file.ts')
    assert.equal(e.description.includes('_truncated'), false)
  })

  it('a large input with a credential under a sensitive key still records the path and not the credential', async () => {
    const { requestId } = await raise({
      tool_name: 'Write',
      tool_input: { content: 'x'.repeat(20_000), file_path: '/srv/app/config.ts', password: 'ordinarySecret123' },
    })
    resolver.resolve(requestId, 'deny', null, { clientId: 'c1' })
    const [e] = outcomes(mgr, 's1')
    assert.equal(e.description, '/srv/app/config.ts')
    assert.equal(JSON.stringify(mgr.serializeState()).includes('ordinarySecret123'), false)
  })

  it('a large input with no identifying field records the tool only, never the truncation wrapper', async () => {
    const { requestId } = await raise({
      tool_name: 'mcp__svc__call',
      tool_input: { blob: 'lorem ipsum '.repeat(2000), password: 'ordinarySecret123' },
    })
    resolver.resolve(requestId, 'deny', null, { clientId: 'c1' })
    const [e] = outcomes(mgr, 's1')
    assert.equal(e.description, '')
    assert.equal(e.tool, 'mcp__svc__call')
  })

  // #8348 -- the description the transcript keeps is built from the SANITIZED
  // input, so a value under a sensitive key never reaches history or the state file.
  it('keeps values under sensitive keys out of the recorded description and the serialized state', async () => {
    const { res, requestId } = await raise({
      tool_name: 'mcp__svc__call',
      tool_input: { password: 'ordinarySecret123', config: { api_key: 'nestedSecret456' }, region: 'eu-west-1' },
    })
    resolver.resolve(requestId, 'deny', null, { clientId: 'c1' })
    res.emit('close')
    const [e] = outcomes(mgr, 's1')
    assert.ok(e, 'an outcome was recorded')
    assert.ok(e.description.includes('eu-west-1'), 'the non-sensitive input is still described')
    assert.equal(e.description.includes('ordinarySecret123'), false)
    assert.equal(e.description.includes('nestedSecret456'), false)
    assert.ok(e.description.includes('[REDACTED]'))
    const serialized = JSON.stringify(mgr.serializeState())
    assert.equal(serialized.includes('ordinarySecret123'), false, 'not in the state file payload')
    assert.equal(serialized.includes('nestedSecret456'), false)
  })
})

describe('the replay a session switch triggers delivers the outcome (#8348)', () => {
  it('a forceFull switch replay carries the expired prompt that no live frame can', async () => {
    const mgr = new SessionManager({ skipPreflight: true, maxSessions: 5, stateFilePath: tmpStateFile() })
    try {
      const { session, pm } = makeInProcessSession(mgr, 's1')
      session.getActiveAgents = () => [] // read by the replay's re-seed step
      let requestId
      session.once('permission_request', (d) => { requestId = d.requestId })
      const decided = pm.handlePermission('Bash', { command: 'git push' }, null, 'approve')
      mgr._recordHistory('s1', 'message', { type: 'user_input', content: 'push it', timestamp: 1 })
      pm.clearAll() // the turn ended with the prompt open
      await decided

      const sent = []
      const ws = { readyState: 1, send() {}, close() {} }
      const ctx = {
        sessionManager: mgr,
        clients: new Map([[ws, { id: 'c1', activeSessionId: 's1', historyCursors: { s1: 99 } }]]),
        send: (_ws, payload) => sent.push(payload),
        permissions: null,
      }
      replayHistory(ctx, ws, 's1', { forceFull: true })
      await new Promise((r) => setImmediate(r))
      await new Promise((r) => setImmediate(r))

      const types = sent.map((m) => m.type)
      assert.equal(types[0], 'history_replay_start')
      assert.equal(sent[0].fullHistory, true)
      assert.equal(types.at(-1), 'history_replay_end')
      const frames = sent.filter((m) => m.type === 'permission_outcome')
      assert.equal(frames.length, 1)
      assert.equal(frames[0].requestId, requestId)
      assert.equal(frames[0].tool, 'Bash')
      assert.equal(frames[0].description, 'git push')
      assert.equal(frames[0].outcome, 'expired')
      assert.equal(frames[0].sessionId, 's1')
      assert.equal(typeof frames[0].historySeq, 'number')
      // The live frames themselves are still never replayed.
      assert.equal(types.some((t) => t === 'permission_request' || t === 'permission_resolved' || t === 'permission_expired'), false)
    } finally {
      mgr.destroyAll()
    }
  })
})

describe('the replay carries the approved input (#8503)', () => {
  it('a forceFull switch replay sends the input the prompt was shown with, on an answered prompt', async () => {
    const mgr = new SessionManager({ skipPreflight: true, maxSessions: 5, stateFilePath: tmpStateFile() })
    try {
      const { session, pm } = makeInProcessSession(mgr, 's1')
      session.getActiveAgents = () => []
      let requestId
      session.once('permission_request', (d) => { requestId = d.requestId })
      const decided = pm.handlePermission('Bash', { command: 'touch smoke-perm.txt', description: 'Touch smoke file' }, null, 'approve')
      pm.respondToPermission(requestId, 'allow')
      await decided

      const sent = []
      const ws = { readyState: 1, send() {}, close() {} }
      const ctx = {
        sessionManager: mgr,
        clients: new Map([[ws, { id: 'c1', activeSessionId: 's1', historyCursors: { s1: 99 } }]]),
        send: (_ws, payload) => sent.push(payload),
        permissions: null,
      }
      replayHistory(ctx, ws, 's1', { forceFull: true })
      await new Promise((r) => setImmediate(r))
      await new Promise((r) => setImmediate(r))

      const [frame] = sent.filter((m) => m.type === 'permission_outcome')
      assert.equal(frame.requestId, requestId)
      assert.equal(frame.outcome, 'allowed')
      assert.deepEqual(frame.input, { command: 'touch smoke-perm.txt', description: 'Touch smoke file' })
    } finally {
      mgr.destroyAll()
    }
  })
})

describe('a prompt still open at shutdown (#8348)', () => {
  it('is recorded as expired in the final state write, so the restarted daemon replays it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'perm-outcome-shutdown-'))
    const stateFile = join(dir, 'state.json')
    const mgr = new SessionManager({ skipPreflight: true, maxSessions: 5, defaultCwd: '/tmp', stateFilePath: stateFile })
    let restored
    try {
      const session = new EventEmitter()
      session.isRunning = false
      session.destroy = () => {}
      session.cwd = '/tmp'
      const pm = new PermissionManager({ log: { info() {}, warn() {}, error() {} } })
      wirePermissionManager(session, pm)
      mgr._sessions.set('s1', { session, name: 's1', cwd: '/tmp' })
      mgr._wireSessionEvents('s1', session)
      let requestId
      session.once('permission_request', (d) => { requestId = d.requestId })
      const decided = pm.handlePermission('Bash', { command: 'make deploy' }, null, 'approve')
      assert.ok(requestId)
      assert.equal(outcomes(mgr, 's1').length, 0, 'open: nothing recorded yet')

      mgr.destroyAll()
      pm.clearAll()
      await decided

      const written = JSON.parse(readFileSync(stateFile, 'utf8'))
      const history = written.sessions[0].history
      assert.deepEqual(
        history.filter((e) => e.type === 'permission_outcome').map((e) => [e.requestId, e.tool, e.description, e.outcome]),
        [[requestId, 'Bash', 'make deploy', 'expired']],
      )

      // ...and the next daemon replays it.
      restored = new SessionManager({ skipPreflight: true, maxSessions: 5, defaultCwd: '/tmp', stateFilePath: stateFile })
      const sid = restored.restoreState()
      assert.deepEqual(outcomes(restored, sid).map((e) => e.outcome), ['expired'])
    } finally {
      restored?.destroyAll()
      mgr.destroyAll()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('records nothing at shutdown for a prompt that already ended', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'perm-outcome-shutdown2-'))
    const stateFile = join(dir, 'state.json')
    const mgr = new SessionManager({ skipPreflight: true, maxSessions: 5, defaultCwd: '/tmp', stateFilePath: stateFile })
    try {
      const session = new EventEmitter()
      session.isRunning = false
      session.destroy = () => {}
      session.cwd = '/tmp'
      const pm = new PermissionManager({ log: { info() {}, warn() {}, error() {} } })
      wirePermissionManager(session, pm)
      mgr._sessions.set('s1', { session, name: 's1', cwd: '/tmp' })
      mgr._wireSessionEvents('s1', session)
      let requestId
      session.once('permission_request', (d) => { requestId = d.requestId })
      const decided = pm.handlePermission('Bash', { command: 'ls' }, null, 'approve')
      pm.respondToPermission(requestId, 'deny')
      await decided
      mgr.destroyAll()
      const history = JSON.parse(readFileSync(stateFile, 'utf8')).sessions[0].history
      assert.deepEqual(history.filter((e) => e.type === 'permission_outcome').map((e) => e.outcome), ['denied'])
    } finally {
      mgr.destroyAll()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('permission outcomes survive a daemon restart (#8348)', () => {
  const managers = []
  afterEach(() => { for (const m of managers.splice(0)) m.destroyAll() })

  function boot(stateFile) {
    const mgr = new SessionManager({ skipPreflight: true, maxSessions: 5, defaultCwd: '/tmp', stateFilePath: stateFile })
    managers.push(mgr)
    const sid = mgr.restoreState()
    assert.ok(sid, 'a session was restored')
    return { mgr, sid }
  }

  const persisted = () => ([
    { type: 'message', messageType: 'user_input', content: 'run it', timestamp: 1 },
    { type: 'tool_start', toolUseId: 'toolu_1', tool: 'Bash', input: { command: 'ls' }, timestamp: 2 },
    { type: 'permission_outcome', requestId: 'perm-1', tool: 'Bash', description: 'ls', outcome: 'expired', timestamp: 3 },
    { type: 'tool_result', toolUseId: 'toolu_1', result: 'denied', timestamp: 4 },
    { type: 'permission_outcome', requestId: 'perm-2', tool: 'Write', description: 'notes.txt', outcome: 'allowed', timestamp: 5 },
  ])

  it('restores the entries, saves them again, and restores them a second time', () => {
    const dir = mkdtempSync(join(tmpdir(), 'perm-outcome-rt-'))
    try {
      const file1 = join(dir, 'state1.json')
      writeFileSync(file1, JSON.stringify({
        version: 1,
        timestamp: Date.now(),
        sessions: [{ name: 'S', cwd: '/tmp', model: null, permissionMode: 'approve', sdkSessionId: null, history: persisted() }],
      }))
      const first = boot(file1)
      const restored = outcomes(first.mgr, first.sid)
      assert.deepEqual(restored.map((e) => [e.requestId, e.outcome]), [['perm-1', 'expired'], ['perm-2', 'allowed']])

      // Save: the serializer keeps the entries (and only strips the internal _seq).
      const saved = first.mgr.serializeState().sessions.find((s) => s.id === first.sid)
      const savedOutcomes = saved.history.filter((e) => e.type === 'permission_outcome')
      assert.deepEqual(savedOutcomes.map((e) => e.requestId), ['perm-1', 'perm-2'])
      assert.ok(savedOutcomes.every((e) => e._seq === undefined))
      assert.deepEqual(savedOutcomes[0], persisted()[2])

      // ...and a second restore from what was just saved.
      const file2 = join(dir, 'state2.json')
      writeFileSync(file2, JSON.stringify({ version: 1, timestamp: Date.now(), sessions: [saved] }))
      const second = boot(file2)
      assert.deepEqual(
        outcomes(second.mgr, second.sid).map((e) => [e.requestId, e.tool, e.description, e.outcome]),
        [['perm-1', 'Bash', 'ls', 'expired'], ['perm-2', 'Write', 'notes.txt', 'allowed']],
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('#8503: the journaled input survives a save and two restores, and an entry from before the field restores without one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'perm-outcome-input-rt-'))
    try {
      const input = { command: 'touch smoke-perm.txt', description: 'Touch smoke file' }
      const history = [
        { type: 'message', messageType: 'user_input', content: 'run it', timestamp: 1 },
        { type: 'permission_outcome', requestId: 'perm-new', tool: 'Bash', description: 'Touch smoke file', outcome: 'allowed', input, timestamp: 3 },
        { type: 'permission_outcome', requestId: 'perm-old', tool: 'Bash', description: 'ls', outcome: 'allowed', timestamp: 5 },
      ]
      const file1 = join(dir, 'state1.json')
      writeFileSync(file1, JSON.stringify({ version: 1, timestamp: Date.now(), sessions: [{ name: 'S', cwd: '/tmp', model: null, permissionMode: 'approve', sdkSessionId: null, history }] }))
      const first = boot(file1)
      const byId = (m, sid) => Object.fromEntries(outcomes(m, sid).map((e) => [e.requestId, e]))
      assert.deepEqual(byId(first.mgr, first.sid)['perm-new'].input, input)
      assert.equal('input' in byId(first.mgr, first.sid)['perm-old'], false)

      const saved = first.mgr.serializeState().sessions.find((s) => s.id === first.sid)
      const file2 = join(dir, 'state2.json')
      writeFileSync(file2, JSON.stringify({ version: 1, timestamp: Date.now(), sessions: [saved] }))
      const second = boot(file2)
      assert.deepEqual(byId(second.mgr, second.sid)['perm-new'].input, input, 'kept through save + restore')
      assert.equal('input' in byId(second.mgr, second.sid)['perm-old'], false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('does not record a second outcome for a prompt whose outcome was restored', () => {
    const dir = mkdtempSync(join(tmpdir(), 'perm-outcome-dedupe-'))
    try {
      const file = join(dir, 'state.json')
      writeFileSync(file, JSON.stringify({
        version: 1, timestamp: Date.now(),
        sessions: [{ name: 'S', cwd: '/tmp', model: null, permissionMode: 'approve', sdkSessionId: null, history: persisted() }],
      }))
      const { mgr, sid } = boot(file)
      // A late report for the same prompt (the registry knows it again): the
      // history layer's own guard keeps the transcript at one record.
      mgr.notePermissionRequest(sid, { requestId: 'perm-1', tool: 'Bash', description: 'ls' })
      mgr.recordPermissionOutcome('perm-1', 'denied')
      const all = outcomes(mgr, sid).filter((e) => e.requestId === 'perm-1')
      assert.equal(all.length, 1)
      assert.equal(all[0].outcome, 'expired')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
