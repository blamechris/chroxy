// #9948 — the Maestro mock's two-session reconnect scenario that
// packages/app/.maestro/reply-after-reconnect.yaml drives on a device. These
// tests pin the wire half (what the mock sends, records and refuses) and the two
// fault modes that make the device flow fail; the flow itself needs a simulator.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'
import WebSocket from 'ws'
import yaml from 'js-yaml'

const root = resolve(import.meta.dirname, '../../..')
const maestroDir = resolve(root, 'packages/app/.maestro')
const mockServer = resolve(maestroDir, 'mock-server.mjs')
const updateScript = readFileSync(resolve(maestroDir, 'scripts/two-session-update.js'), 'utf8')
const deliveriesScript = readFileSync(resolve(maestroDir, 'scripts/two-session-deliveries.js'), 'utf8')
const resetScript = readFileSync(resolve(maestroDir, 'scripts/two-session-reset.js'), 'utf8')
const A = 'mock-sess-1'
const B = 'mock-sess-2'

async function startMock(t, fault = '', extraEnv = {}) {
  const child = spawn(process.execPath, [mockServer, '--port', '0'], {
    cwd: root,
    env: { ...process.env, MAESTRO_MOCK_TWO_SESSION_FAULT: fault, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let logs = ''
  t.after(async () => {
    if (child.exitCode === null) child.kill()
    if (child.exitCode === null) {
      try { await once(child, 'exit', { signal: AbortSignal.timeout(2000) }) } catch { child.kill('SIGKILL') }
    }
  })
  const port = await new Promise((resolvePort, reject) => {
    const timer = setTimeout(() => reject(new Error(`mock never reported a port\n${logs}`)), 10000)
    child.stdout.on('data', chunk => {
      logs += chunk
      const match = /listening on port (\d+)/.exec(logs)
      if (match) { clearTimeout(timer); resolvePort(Number(match[1])) }
    })
    child.stderr.on('data', chunk => { logs += chunk })
    child.once('close', code => { clearTimeout(timer); reject(new Error(`mock exited (${code})\n${logs}`)) })
  })
  return { port, base: `http://127.0.0.1:${port}` }
}

/** A client socket that keeps every frame it receives, without seq. */
async function connect(t, port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`)
  t.after(() => ws.terminate())
  const frames = []
  ws.on('message', raw => {
    const { seq: _seq, ...frame } = JSON.parse(raw.toString())
    frames.push(frame)
  })
  await once(ws, 'open', { signal: AbortSignal.timeout(5000) })
  return { ws, frames, send: msg => ws.send(JSON.stringify(msg)) }
}

async function until(predicate, what, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await delay(20)
  }
  assert.fail(`timed out waiting for ${what}`)
}

const contents = (frames, sessionId) => frames
  .filter(f => f.sessionId === sessionId && typeof f.content === 'string')
  .map(f => f.content)

/** Drop the ordinary connection with the trigger and reconnect into the scenario. */
async function reconnectIntoScenario(t, port) {
  const first = await connect(t, port)
  first.send({ type: 'auth', token: 'test-token-maestro' })
  await until(() => first.frames.some(f => f.type === 'session_switched'), 'the ordinary burst')
  const closed = once(first.ws, 'close', { signal: AbortSignal.timeout(5000) })
  first.send({ type: 'input', data: 'simulate-two-session-reconnect\r', sessionId: A })
  await closed
  const client = await connect(t, port)
  client.send({ type: 'auth', token: 'test-token-maestro' })
  await until(() => client.frames.some(f => f.type === 'history_replay_start' && f.sessionId === A), "A's replay")
  return client
}

/** Arm the scenario and let the drop happen, with no reconnect: the flow gave up. */
async function armAndAbandon(t, port) {
  const first = await connect(t, port)
  first.send({ type: 'auth', token: 'test-token-maestro' })
  await until(() => first.frames.some(f => f.type === 'session_switched'), 'the ordinary burst')
  const closed = once(first.ws, 'close', { signal: AbortSignal.timeout(5000) })
  first.send({ type: 'input', data: 'simulate-two-session-reconnect\r', sessionId: A })
  await closed
}

/** The session names a fresh login is offered. */
async function loginSessionNames(t, port) {
  const next = await connect(t, port)
  next.send({ type: 'auth', token: 'test-token-maestro' })
  await until(() => next.frames.some(f => f.type === 'session_list'), 'the session list')
  return next.frames.find(f => f.type === 'session_list').sessions.map(s => s.name)
}

const postReset = base => fetch(`${base}/maestro/two-session/reset`, { method: 'POST', signal: AbortSignal.timeout(3000) })
const postUpdate = base => fetch(`${base}/maestro/two-session/update`, { method: 'POST', signal: AbortSignal.timeout(3000) })
const getDeliveries = async base =>
  (await (await fetch(`${base}/maestro/two-session/deliveries`, { signal: AbortSignal.timeout(3000) })).json()).deliveries

/** The flow's steps up to its reply, on the wire. */
async function driveToReply(t, base, port, text) {
  const client = await reconnectIntoScenario(t, port)
  client.send({ type: 'subscribe_sessions', sessionIds: [B] })
  await until(() => client.frames.some(f => f.type === 'permission_request' && f.sessionId === B), "B's prompt")
  const update = await postUpdate(base)
  assert.equal(update.status, 200)
  assert.deepEqual(await update.json(), { ok: true })
  await delay(100)
  client.send({ type: 'switch_session', sessionId: B })
  await until(() => client.frames.some(f => f.type === 'agent_idle' && f.sessionId === B), "the end of B's turn, after the replay")
  const beforeReply = client.frames.length
  client.send({ type: 'input', data: `${text}\r`, sessionId: B })
  await until(() => client.frames.slice(beforeReply).some(f => f.type === 'agent_idle'), 'the reply')
  return { client, replyFrames: client.frames.slice(beforeReply) }
}

describe('Maestro mock two-session reconnect scenario (#9948)', () => {
  it('reconnects into named sessions with distinct transcripts, a fresh marker and an attention cue', { timeout: 20000 }, async t => {
    const { base, port } = await startMock(t)
    assert.equal((await postUpdate(base)).status, 409, 'no scenario runs before it is armed')
    const client = await reconnectIntoScenario(t, port)
    const list = client.frames.find(f => f.type === 'session_list')
    assert.deepEqual(list.sessions.map(s => [s.sessionId, s.name]), [[A, 'Alpha'], [B, 'Beta']])
    assert.deepEqual(client.frames.find(f => f.type === 'session_switched'), {
      type: 'session_switched', sessionId: A, name: 'Alpha', cwd: '/tmp/alpha-project', conversationId: null,
    })
    // A's connect replay is open: it ends with the marker numbered by this auth.
    assert.deepEqual(contents(client.frames, A), [
      'alpha-entry-1: tidy the README headings',
      'alpha-entry-2: README headings tidied.',
      'alpha-entry-3: now check the changelog links',
      'two-session reconnect #2',
    ])
    assert.ok(!client.frames.some(f => f.type === 'history_replay_end'), "A's replay stays open until B is picked")

    client.send({ type: 'subscribe_sessions', sessionIds: [B] })
    await until(() => client.frames.some(f => f.type === 'permission_request'), "B's prompt")
    assert.ok(contents(client.frames, B).every(c => c.startsWith('beta-entry-')))
    assert.equal(contents(client.frames, B).length, 4)
    const prompt = client.frames.find(f => f.type === 'permission_request')
    assert.equal(prompt.sessionId, B)
    assert.ok(prompt.remainingMs > 0, 'the prompt is live, so B needs the user')
  })

  it('updates B on request, finishes the replay with B on screen and routes the reply to B', { timeout: 20000 }, async t => {
    const { base, port } = await startMock(t)
    const { client, replyFrames } = await driveToReply(t, base, port, 'route-check-1')
    const resolved = client.frames.find(f => f.type === 'permission_resolved')
    assert.equal(resolved.sessionId, B)
    assert.ok(client.frames.some(f => f.type === 'agent_busy' && f.sessionId === B), "B's card turns to Working")
    // The rest of the connect replay: A's last entries and end, a live A message
    // and B's turn end, which comes last.
    const tail = client.frames.slice(client.frames.findIndex(f => f.type === 'session_switched' && f.sessionId === B))
    const order = tail.map(f => `${f.type}:${f.sessionId === A ? 'A' : 'B'}`)
    assert.ok(order.indexOf('history_replay_end:A') < order.indexOf('history_replay_end:B'))
    assert.ok(contents(tail, A).includes('alpha-live: changelog pushed while you were in Beta.'))
    const betaDone = tail.findIndex(f => f.type === 'stream_delta' && /beta-done/.test(f.delta))
    assert.ok(betaDone > tail.findIndex(f => f.content === 'alpha-live: changelog pushed while you were in Beta.'))

    assert.ok(replyFrames.every(f => f.sessionId === B), 'the reply belongs to B')
    assert.equal(replyFrames.find(f => f.type === 'stream_delta').delta, 'beta-reply: route-check-1')
    assert.deepEqual(await getDeliveries(base), [{ sessionId: B, requestedSessionId: B, text: 'route-check-1\r' }])

    // Back in A, A's history has the live message and none of B's exchange.
    const before = client.frames.length
    client.send({ type: 'switch_session', sessionId: A })
    await until(() => client.frames.slice(before).some(f => f.type === 'history_replay_end'), "A's replay")
    const back = contents(client.frames.slice(before), A)
    assert.ok(back.includes('alpha-live: changelog pushed while you were in Beta.'))
    assert.ok(!back.some(c => c.includes('route-check-1')))
  })

  it('withholds the overview update under the no-update fault', { timeout: 20000 }, async t => {
    const { base, port } = await startMock(t, 'no-update')
    const client = await reconnectIntoScenario(t, port)
    client.send({ type: 'subscribe_sessions', sessionIds: [B] })
    await until(() => client.frames.some(f => f.type === 'permission_request'), "B's prompt")
    const update = await postUpdate(base)
    assert.equal(update.status, 200, 'the fault answers like the normal path')
    await delay(300)
    assert.ok(!client.frames.some(f => f.type === 'permission_resolved' || (f.type === 'agent_busy' && f.sessionId === B)))
  })

  it('delivers the message to A under the route-to-a fault, which the delivery check rejects', { timeout: 20000 }, async t => {
    const { base, port } = await startMock(t, 'route-to-a')
    const { replyFrames } = await driveToReply(t, base, port, 'route-check-2')
    assert.ok(replyFrames.every(f => f.sessionId === A))
    assert.equal(replyFrames.find(f => f.type === 'stream_delta').delta, 'alpha-reply: route-check-2')
    const deliveries = await getDeliveries(base)
    assert.deepEqual(deliveries, [{ sessionId: A, requestedSessionId: B, text: 'route-check-2\r' }])
    const check = () => runInNewContext(deliveriesScript, {
      ROUTE_TOKEN: 'route-check-2', output: {}, JSON, Error, Array,
      http: { get: () => ({ status: 200, body: JSON.stringify({ deliveries }) }) },
    })
    assert.throws(check, /saw 0 in Beta and 1 in Alpha/)
  })

  it('ends the scenario on any other auth, so the next flow sees the ordinary session', { timeout: 20000 }, async t => {
    const { base, port } = await startMock(t)
    const scenario = await reconnectIntoScenario(t, port)
    const closed = once(scenario.ws, 'close', { signal: AbortSignal.timeout(5000) })
    scenario.ws.terminate()
    await closed
    const next = await connect(t, port)
    next.send({ type: 'auth', token: 'test-token-maestro' })
    await until(() => next.frames.some(f => f.type === 'session_list'), 'the ordinary burst')
    assert.deepEqual(next.frames.find(f => f.type === 'session_list').sessions.map(s => s.name), ['Mock Session'])
    assert.equal((await postUpdate(base)).status, 409)
    // Wait for the reply itself, not any agent_idle: the rest of the login burst
    // can still be arriving after session_list.
    const before = next.frames.length
    next.send({ type: 'input', data: 'hello', sessionId: A })
    await until(() => next.frames.slice(before).some(f => f.type === 'stream_delta'), 'the ordinary reply')
    assert.match(next.frames.slice(before).find(f => f.type === 'stream_delta').delta, /mock response/)
  })

  it('drops an arm no reconnect consumed at the flow boundary, so the next login is ordinary', { timeout: 20000 }, async t => {
    const { base, port } = await startMock(t)
    await armAndAbandon(t, port)
    const reset = await postReset(base)
    assert.equal(reset.status, 200)
    assert.deepEqual(await reset.json(), { ok: true })
    assert.deepEqual(await loginSessionNames(t, port), ['Mock Session'])
    assert.equal((await postUpdate(base)).status, 409)
  })

  it('without the reset, an abandoned arm still expires before a later login', { timeout: 20000 }, async t => {
    const { port } = await startMock(t, '', { MAESTRO_MOCK_TWO_SESSION_ARM_MS: '300' })
    await armAndAbandon(t, port)
    await delay(400)
    assert.deepEqual(await loginSessionNames(t, port), ['Mock Session'])
  })

  it('still runs the scenario for a reconnect inside the arm window', { timeout: 20000 }, async t => {
    const { port } = await startMock(t, '', { MAESTRO_MOCK_TWO_SESSION_ARM_MS: '5000' })
    await armAndAbandon(t, port)
    assert.deepEqual(await loginSessionNames(t, port), ['Alpha', 'Beta'])
  })

  it('serves its controls with the right methods', { timeout: 20000 }, async t => {
    const { base } = await startMock(t)
    assert.equal((await fetch(`${base}/maestro/two-session/update`)).status, 405)
    assert.equal((await fetch(`${base}/maestro/two-session/reset`)).status, 405)
    assert.equal((await fetch(`${base}/maestro/two-session/deliveries`, { method: 'POST' })).status, 405)
    assert.deepEqual(await getDeliveries(base), [])
  })

  it('refuses an unknown fault mode at startup', () => {
    const result = spawnSync(process.execPath, [mockServer, '--port', '0'], {
      cwd: root, env: { ...process.env, MAESTRO_MOCK_TWO_SESSION_FAULT: 'sometimes' }, encoding: 'utf8', timeout: 10000,
    })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /MAESTRO_MOCK_TWO_SESSION_FAULT must be empty, no-update or route-to-a/)
    const arm = spawnSync(process.execPath, [mockServer, '--port', '0'], {
      cwd: root, env: { ...process.env, MAESTRO_MOCK_TWO_SESSION_ARM_MS: 'soon' }, encoding: 'utf8', timeout: 10000,
    })
    assert.notEqual(arm.status, 0)
    assert.match(arm.stderr, /MAESTRO_MOCK_TWO_SESSION_ARM_MS must be a positive integer/)
  })

  it('accepts only a confirmed update and an exact delivery count in the flow scripts', () => {
    const update = response => runInNewContext(updateScript, { http: { post: () => response }, JSON, Error })
    assert.doesNotThrow(() => update({ status: 200, body: '{"ok":true}' }))
    assert.throws(() => update({ status: 409, body: '{"ok":false}' }), /update failed \(HTTP 409\)/)
    assert.throws(() => update({ status: 200, body: 'nope' }), /invalid JSON/)

    const deliveries = (list, token = 'route-check-3') => runInNewContext(deliveriesScript, {
      ROUTE_TOKEN: token, output: {}, JSON, Error, Array,
      http: { get: () => ({ status: 200, body: JSON.stringify({ deliveries: list }) }) },
    })
    assert.doesNotThrow(() => deliveries([{ sessionId: B, text: 'route-check-3\r' }, { sessionId: A, text: 'other' }]))
    assert.throws(() => deliveries([]), /saw 0 in Beta and 0 in Alpha/)
    assert.throws(() => deliveries([{ sessionId: B, text: 'route-check-3' }, { sessionId: B, text: 'route-check-3' }]), /saw 2 in Beta/)
    assert.throws(() => deliveries([{ sessionId: B, text: 'route-check-3' }, { sessionId: A, text: 'route-check-3' }]), /1 in Alpha/)
    assert.throws(() => deliveries([], ''), /ROUTE_TOKEN must name/)

    const reset = response => runInNewContext(resetScript, { http: { post: () => response }, Error })
    assert.doesNotThrow(() => reset({ status: 200, body: '{"ok":true}' }))
    assert.throws(() => reset({ status: 404, body: '' }), /reset failed \(HTTP 404\)/)
  })

  it('runs in the mobile suite after the reconnect flow and uses only the mock controls it pins', () => {
    const inventory = yaml.loadAll(readFileSync(resolve(maestroDir, 'run-all.yaml'), 'utf8'))[1].map(step => step.runFlow)
    assert.equal(inventory[inventory.indexOf('reconnect.yaml') + 1], 'reply-after-reconnect.yaml')
    const flow = readFileSync(resolve(maestroDir, 'reply-after-reconnect.yaml'), 'utf8')
    assert.match(flow, /inputText: "simulate-two-session-reconnect"/)
    assert.match(flow, /runScript: scripts\/two-session-update\.js/)
    assert.match(flow, /file: scripts\/two-session-deliveries\.js/)
    const header = yaml.loadAll(flow)[0]
    assert.deepEqual(header.onFlowComplete, [{ runScript: 'scripts/two-session-reset.js' }],
      'the reset runs at the flow boundary whether the flow passes or fails')
    assert.ok(!/MAESTRO_MOCK_TWO_SESSION_FAULT=/.test(flow.split('\n').filter(l => !l.startsWith('#')).join('\n')),
      'the fault modes stay mock switches, never part of the committed flow')
  })
})
