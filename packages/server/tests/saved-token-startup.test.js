import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'

const stop = new Error('startup reached token manager')
let stored, readable, confirm, writeFails, captured
const realKeychain = await import('../src/keychain.js')
mock.module('../src/keychain.js', { namedExports: {
  ...realKeychain,
  isKeychainAvailable: () => true,
  getToken: () => readable ? stored : null,
  setToken: token => {
    if (writeFails) throw new Error('keychain write unavailable')
    stored = token
    if (!confirm) readable = false
  },
  migrateToken: config => ({ migrated: false, config }),
} })
const realManager = await import('../src/session-manager.js')
mock.module('../src/session-manager.js', { namedExports: {
  ...realManager,
  SessionManager: class extends EventEmitter {
    constructor(opts) { super(); this.defaultCwd = opts.defaultCwd }
    restoreState() { return 'existing-session' }
    listSessions() { return [] }
  },
} })
const realPush = await import('../src/push.js')
mock.module('../src/push.js', { namedExports: { ...realPush, PushManager: class {} } })
const realTokens = await import('../src/token-manager.js')
mock.module('../src/token-manager.js', { namedExports: {
  ...realTokens,
  TokenManager: class {
    constructor(opts) { captured = new realTokens.TokenManager(opts); throw stop }
  },
} })
for (const [name, replacements] of [
  ['chroxy-host-metadata.js', { getChroxyHostEnv: () => ({}) }],
  ['utils/node-pty-probe.js', { probeNodePtyAvailable: async () => false }],
  ['claude-login-kind.js', { enableDaemonClaudeLoginProbe: () => {} }],
  ['notifications/session-signal-relay.js', { startSessionSignalRelay: () => ({}) }],
  ['event-ingest.js', { ensureIngestSecret: () => {} }],
  ['credential-store.js', { maybeEncryptCredentialsAtRest: () => {} }],
]) {
  const real = await import(`../src/${name}`)
  mock.module(`../src/${name}`, { namedExports: { ...real, ...replacements } })
}
const { startCliServer } = await import('../src/server-cli.js')
const { loadAndMergeConfig } = await import('../src/cli/shared.js')
const hash = token => createHash('sha256').update(token).digest('hex')

// Runs the real startup through its TokenManager construction. Listeners,
// provider processes and networking are never started by the collaborators.
describe('saved token startup wiring', () => {
  let dir, file, env, logs
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'chroxy-token-startup-'))
    file = join(dir, 'config.json')
    env = { ...process.env }
    process.env.CHROXY_CONFIG_DIR = dir
    process.env.CHROXY_NO_FILE_LOGGING = '1'
    delete process.env.API_TOKEN
    delete process.env.CHROXY_DAEMON
    delete process.env.CHROXY_SUPERVISED
    stored = 'A'
    readable = true
    confirm = true
    writeFails = false
    captured = null
    logs = []
    mock.method(console, 'log', (...args) => logs.push(args.join(' ')))
    mock.method(console, 'warn', (...args) => logs.push(args.join(' ')))
    writeFileSync(file, JSON.stringify({ apiToken: 'B', replacedTokenHashes: [hash('A')], port: 54321 }))
  })
  afterEach(() => {
    captured?.destroy()
    mock.restoreAll()
    for (const name of Object.keys(process.env)) if (!(name in env)) delete process.env[name]
    Object.assign(process.env, env)
    rmSync(dir, { recursive: true, force: true })
  })
  const record = () => JSON.parse(readFileSync(file, 'utf8'))
  async function boot(exported) {
    if (exported === undefined) delete process.env.API_TOKEN
    else process.env.API_TOKEN = exported
    process.env.CHROXY_DAEMON = '1'
    const config = loadAndMergeConfig({ config: file })
    await assert.rejects(startCliServer(config), error => error === stop)
    assert.ok(captured, 'startup constructed the token manager')
    return captured
  }
  async function rotate(manager, reason) {
    let event
    manager.once('token_rotated', value => { event = value })
    const token = reason === 'revoke' ? manager.revoke() : manager.rotate()
    await event.persisted
    return token
  }

  it('the startup callback records the active token and overwrites both saved fields together', async () => {
    const manager = await boot('N')
    assert.equal(manager.currentToken, 'N')
    readable = false
    writeFails = true
    const replacement = await rotate(manager, 'revoke')
    assert.equal(record().apiToken, replacement)
    assert.deepEqual(record().replacedTokenHashes, [hash('A'), hash('B'), hash('N')])
    assert.ok(!logs.some(line => line.includes('next start will use it again')))
    manager.destroy()
    assert.equal((await boot('N')).currentToken, replacement)
  })

  it('startup removes a matching file token and its list, and logs removal only once', async () => {
    stored = 'B'
    const first = await boot('A')
    assert.equal(first.currentToken, 'B')
    assert.equal(record().apiToken, undefined)
    assert.equal(record().replacedTokenHashes, undefined)
    assert.equal(logs.filter(line => line.includes('Removed redundant plaintext token')).length, 1)
    first.destroy()
    const second = await boot('B')
    assert.equal(second.currentToken, 'B')
    assert.equal(logs.filter(line => line.includes('Removed redundant plaintext token')).length, 1)
    readable = false
    writeFails = true
    const replacement = await rotate(second, 'revoke')
    assert.deepEqual(record().replacedTokenHashes, [hash('B')])
    second.destroy()
    assert.equal((await boot('B')).currentToken, replacement)
  })

  it('unconfirmed save and later fallback in the same process retain both active tokens', async () => {
    const manager = await boot('N')
    confirm = false
    const b = await rotate(manager, 'revoke')
    assert.equal(stored, b)
    writeFails = true
    const c = await rotate(manager, 'revoke')
    assert.equal(stored, b)
    assert.equal(record().apiToken, c)
    assert.deepEqual(record().replacedTokenHashes, [hash('A'), hash('B'), hash('N'), hash(b)])
    manager.destroy()
    assert.equal((await boot(b)).currentToken, c)
  })

  it('unconfirmed save, full restart and later fallback carry the same history', async () => {
    const first = await boot('A')
    confirm = false
    const b = await rotate(first, 'revoke')
    assert.equal(stored, b)
    assert.deepEqual(record().replacedTokenHashes, [hash('A'), hash('B')])
    first.destroy()
    const second = await boot(b)
    assert.equal(second.currentToken, b)
    writeFails = true
    const c = await rotate(second, 'revoke')
    assert.deepEqual(record().replacedTokenHashes, [hash('A'), hash('B'), hash(b)])
    second.destroy()
    assert.equal((await boot(b)).currentToken, c)
  })
})
