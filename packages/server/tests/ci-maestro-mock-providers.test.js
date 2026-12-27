// #10065 — the Maestro mock's list_providers answers and tool-permission trigger
// that packages/app/.maestro/providers-blocked-create.yaml drives on a device.
// These tests pin the wire half; the flow itself needs a simulator.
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
import { AgentConnectionSchema, ServerPermissionRequestSchema, ServerProviderListSchema } from '@chroxy/protocol'
import { isMaestroControlPeer } from '../../app/.maestro/scripts/maestro-control-loopback.mjs'

const root = resolve(import.meta.dirname, '../../..')
const maestroDir = resolve(root, 'packages/app/.maestro')
const mockServer = resolve(maestroDir, 'mock-server.mjs')
const armScript = readFileSync(resolve(maestroDir, 'scripts/providers-blocked-arm.js'), 'utf8')
const resetScript = readFileSync(resolve(maestroDir, 'scripts/providers-blocked-reset.js'), 'utf8')

async function startMock(t, extraEnv = {}) {
  const child = spawn(process.execPath, [mockServer, '--port', '0'], {
    cwd: root,
    env: { ...process.env, ...extraEnv },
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

async function login(t, port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`)
  t.after(() => ws.terminate())
  const frames = []
  ws.on('message', raw => frames.push(JSON.parse(raw.toString())))
  await once(ws, 'open', { signal: AbortSignal.timeout(5000) })
  ws.send(JSON.stringify({ type: 'auth', token: 'test-token-maestro' }))
  await until(() => frames.some(f => f.type === 'session_switched'), 'the login burst')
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

/** Ask for providers on a fresh login, as New Session does when it opens. */
async function listProviders(t, port) {
  const client = await login(t, port)
  const before = client.frames.length
  client.send({ type: 'list_providers' })
  await until(() => client.frames.slice(before).some(f => f.type === 'provider_list'), 'provider_list')
  return client.frames.slice(before).find(f => f.type === 'provider_list')
}

const post = (base, path) => fetch(`${base}/maestro/providers-blocked/${path}`, { method: 'POST', signal: AbortSignal.timeout(3000) })
const byName = list => Object.fromEntries(list.providers.map(p => [p.name, p]))

describe('Maestro mock list_providers (#10065)', () => {
  it('answers with a default ready set', { timeout: 20000 }, async t => {
    const { port } = await startMock(t)
    const list = await listProviders(t, port)
    // The whole frame, auth descriptors included, as a client that validates would see it.
    ServerProviderListSchema.parse(list)
    assert.equal(list.defaultProvider, null)
    assert.deepEqual(list.providers.map(p => p.name), ['claude-sdk', 'codex'])
    assert.ok(list.providers.every(p => p.auth.ready === true))
    assert.ok(list.providers.every(p => p.capabilities && typeof p.capabilities === 'object'))
  })

  it('arms the blocked scenario: an unready provider and a BYOK provider with blocked connections', { timeout: 20000 }, async t => {
    const { base, port } = await startMock(t)
    const armed = await post(base, 'arm')
    assert.equal(armed.status, 200)
    assert.deepEqual(await armed.json(), { ok: true })
    const armedList = await listProviders(t, port)
    ServerProviderListSchema.parse(armedList)
    const providers = byName(armedList)

    assert.equal(providers['claude-sdk'].auth.ready, true)
    assert.equal(providers.codex.auth.ready, false)
    assert.equal(providers.codex.auth.hint, 'Run codex login on the host.')

    const byok = providers['claude-byok']
    assert.equal(byok.auth.ready, true)
    assert.deepEqual(byok.connections.map(c => [c.id, c.readiness.state]), [
      ['blk-a', 'blocked'], ['blk-b', 'blocked'], ['ok-c', 'ready'],
    ])
    assert.equal(byok.connections[0].readiness.message, 'ANTHROPIC_API_KEY is not set on the host.')
    assert.equal(byok.connections[1].label, 'Backup API key')
    for (const connection of byok.connections) {
      assert.equal(connection.provider, 'claude-byok')
      AgentConnectionSchema.parse(connection)
    }
  })

  it('reset returns to the default set', { timeout: 20000 }, async t => {
    const { base, port } = await startMock(t)
    await post(base, 'arm')
    assert.ok(byName(await listProviders(t, port))['claude-byok'])
    assert.equal((await post(base, 'reset')).status, 200)
    assert.deepEqual((await listProviders(t, port)).providers.map(p => p.name), ['claude-sdk', 'codex'])
  })

  it('an arm no flow reset expires, so a later New Session sees the default set', { timeout: 20000 }, async t => {
    const { base, port } = await startMock(t, { MAESTRO_MOCK_PROVIDERS_BLOCKED_ARM_MS: '300' })
    await post(base, 'arm')
    await delay(400)
    assert.deepEqual((await listProviders(t, port)).providers.map(p => p.name), ['claude-sdk', 'codex'])
  })

  it('still answers blocked inside the arm window', { timeout: 20000 }, async t => {
    const { base, port } = await startMock(t, { MAESTRO_MOCK_PROVIDERS_BLOCKED_ARM_MS: '5000' })
    await post(base, 'arm')
    assert.ok(byName(await listProviders(t, port))['claude-byok'])
  })

  it('serves its controls with POST only, and gates them to a loopback peer', { timeout: 20000 }, async t => {
    const { base } = await startMock(t)
    assert.equal((await fetch(`${base}/maestro/providers-blocked/arm`)).status, 405)
    assert.equal((await fetch(`${base}/maestro/providers-blocked/reset`)).status, 405)
    // A non-loopback peer cannot be produced from the test host; pin the predicate
    // the handler uses and that the handler consults it before acting.
    for (const address of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) assert.equal(isMaestroControlPeer(address), true)
    for (const address of ['192.0.2.1', '10.0.0.5', undefined]) assert.equal(isMaestroControlPeer(address), false)
    const source = readFileSync(mockServer, 'utf8')
    const handler = source.slice(source.indexOf("req.url === '/maestro/providers-blocked/arm'"))
    assert.ok(handler.indexOf('isMaestroControlPeer(req.socket.remoteAddress)') < handler.indexOf('providersBlockedArmedAt = arm'))
    assert.match(handler, /isMaestroControlPeer\(req\.socket\.remoteAddress\)\) \{\s*res\.writeHead\(403\)/)
  })

  it('refuses a bad arm window at startup', () => {
    const result = spawnSync(process.execPath, [mockServer, '--port', '0'], {
      cwd: root, env: { ...process.env, MAESTRO_MOCK_PROVIDERS_BLOCKED_ARM_MS: 'soon' }, encoding: 'utf8', timeout: 10000,
    })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /MAESTRO_MOCK_PROVIDERS_BLOCKED_ARM_MS must be a positive integer/)
  })

  it('arm and reset scripts accept only HTTP 200', () => {
    const run = (script, response) => runInNewContext(script, { http: { post: () => response }, Error })
    assert.doesNotThrow(() => run(armScript, { status: 200 }))
    assert.doesNotThrow(() => run(resetScript, { status: 200 }))
    assert.throws(() => run(armScript, { status: 403 }), /arm failed \(HTTP 403\)/)
    assert.throws(() => run(resetScript, { status: 404 }), /reset failed \(HTTP 404\)/)
  })

  it('the flow is in the mobile suite and resets the scenario whether it passes or fails', () => {
    const inventory = yaml.loadAll(readFileSync(resolve(maestroDir, 'run-all.yaml'), 'utf8'))[1].map(step => step.runFlow)
    assert.ok(inventory.includes('providers-blocked-create.yaml'))
    const flow = readFileSync(resolve(maestroDir, 'providers-blocked-create.yaml'), 'utf8')
    assert.deepEqual(yaml.loadAll(flow)[0].onFlowComplete, [{ runScript: 'scripts/providers-blocked-reset.js' }])
    assert.match(flow, /runScript: scripts\/providers-blocked-arm\.js/)
    assert.match(flow, /create-disabled-reason/)
    assert.match(flow, /connection-blocked-note-blk-b/)
  })
})

describe('Maestro mock permission trigger (#10065)', () => {
  it("'show-permission-request' raises a permission_request, not a user_question", { timeout: 20000 }, async t => {
    const { port } = await startMock(t)
    const client = await login(t, port)
    const before = client.frames.length
    client.send({ type: 'input', data: 'show-permission-request\r', sessionId: 'mock-sess-1' })
    await until(() => client.frames.slice(before).some(f => f.type === 'permission_request'), 'permission_request')
    const frames = client.frames.slice(before)
    assert.ok(!frames.some(f => f.type === 'user_question'))
    const { seq: _seq, ...frame } = frames.find(f => f.type === 'permission_request')
    assert.deepEqual(frame, {
      type: 'permission_request',
      sessionId: 'mock-sess-1',
      requestId: 'perm-mock-1',
      tool: 'Bash',
      description: 'Run the staging deploy check',
      input: { command: 'npm run deploy:check' },
      remainingMs: 300000,
      floored: false,
    })
    ServerPermissionRequestSchema.parse(frame)

    client.send({ type: 'input', data: 'show-permission-request\r', sessionId: 'mock-sess-1' })
    await until(() => client.frames.filter(f => f.type === 'permission_request').length === 2, 'a second request')
    assert.equal(client.frames.filter(f => f.type === 'permission_request')[1].requestId, 'perm-mock-2')
  })
})
