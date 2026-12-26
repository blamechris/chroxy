import { describe, it, before, after, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionManager, SessionLimitError } from '../src/session-manager.js'
import { normalizeSessionLimit, formatSessionCount, formatSessionCountBare } from '../src/session-limit.js'
import { createDaemonSessionManager } from '../src/server-cli.js'
import { registerProvider } from '../src/providers.js'
import { declareUnknownCustomization } from './helpers/provider-customization.js'
import { addLogListener, removeLogListener } from '../src/logger.js'
import { mergeConfig, validateConfig } from '../src/config.js'

// Chroxy puts no limit on open sessions unless `maxSessions` is configured.

class NoopProvider extends EventEmitter {
  constructor(opts) {
    super()
    this.cwd = opts.cwd
    this.model = opts.model || null
    this.permissionMode = opts.permissionMode || 'approve'
    this.isRunning = false
    this.resumeSessionId = opts.resumeSessionId || null
  }
  static get capabilities() { return { resume: true } }
  start() {}
  destroy() {}
  sendMessage() {}
  interrupt() {}
  setModel() {}
  setPermissionMode() {}
}
declareUnknownCustomization(NoopProvider)

const PROVIDER = 'test-noop-no-default-limit'
before(() => { registerProvider(PROVIDER, NoopProvider) })

const dirs = []
const managers = []
afterEach(() => {
  for (const m of managers.splice(0)) {
    try { m.destroyAll() } catch { /* ignore */ }
  }
})
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

function makeSm(opts = {}, stateDir) {
  const dir = stateDir || realpathSync(mkdtempSync(join(tmpdir(), 'sm-nolimit-')))
  if (!stateDir) dirs.push(dir)
  const sm = new SessionManager({
    skipPreflight: true,
    defaultCwd: dir,
    stateFilePath: join(dir, 'state.json'),
    providerType: PROVIDER,
    ...opts,
  })
  managers.push(sm)
  return sm
}
const create = (sm) => sm.createSession({ provider: PROVIDER })

describe('no default session limit', () => {
  it('a manager built without maxSessions creates far more than the old default of 5 (and 12)', () => {
    const sm = makeSm()
    for (let i = 0; i < 40; i++) create(sm)
    assert.equal(sm.listSessions().length, 40)
    assert.equal(sm.maxSessions, null)
  })

  it('0, null, Infinity and NaN all mean no limit and never leave Infinity on the manager', () => {
    for (const maxSessions of [0, null, undefined, Infinity, NaN]) {
      const sm = makeSm({ maxSessions })
      for (let i = 0; i < 7; i++) create(sm)
      assert.equal(sm.listSessions().length, 7, `maxSessions ${String(maxSessions)}`)
      assert.equal(sm.maxSessions, null)
    }
  })

  it('an explicit cap still rejects the session past it, with the same code and message', () => {
    const sm = makeSm({ maxSessions: 3 })
    for (let i = 0; i < 3; i++) create(sm)
    assert.throws(() => create(sm), (err) => {
      assert.ok(err instanceof SessionLimitError)
      assert.equal(err.code, 'SESSION_LIMIT_REACHED')
      assert.equal(err.message, 'Maximum sessions (3) reached')
      assert.equal(err.maxSessions, 3)
      return true
    })
    assert.equal(sm.listSessions().length, 3)
  })

  it('restore keeps every saved session when no cap is set', () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sm-nolimit-restore-')))
    dirs.push(dir)
    const first = makeSm({}, dir)
    for (let i = 0; i < 14; i++) create(first)
    first.serializeState({ durable: true })
    first.destroyAll()
    const second = makeSm({}, dir)
    second.restoreState()
    assert.equal(second.listSessions().length, 14)
  })

  it('log lines print the bare count when unlimited and count/cap when capped; never Infinity/null/undefined', () => {
    const lines = []
    const listener = (entry) => lines.push(JSON.stringify(entry))
    addLogListener(listener)
    try {
      const open = makeSm()
      const id = create(open)
      open.destroySession(id)
      const capped = makeSm({ maxSessions: 1 })
      create(capped)
      assert.throws(() => create(capped), SessionLimitError)
    } finally {
      removeLogListener(listener)
    }
    const joined = lines.join('\n')
    assert.match(joined, /Created session .*\(1\)/)
    assert.match(joined, /Destroyed session .*\(0\)/)
    assert.match(joined, /limit reached \(1\/1\)/)
    assert.doesNotMatch(joined, /Infinity|\(\d+\/(null|undefined)\)/)
  })

  it('the limit helpers: only a positive finite number is a cap', () => {
    assert.equal(normalizeSessionLimit(5), 5)
    for (const v of [0, -1, NaN, Infinity, null, undefined, '0', '-3', 'Infinity', 'NaN', '', '  ', 'many', '1e2', '0x10', '0b11', '2.5', '12abc', {}, [], true]) {
      assert.equal(normalizeSessionLimit(v), null, String(v))
    }
    assert.equal(normalizeSessionLimit('12'), 12)
    assert.equal(normalizeSessionLimit(' 12 '), 12)
    assert.equal(formatSessionCountBare(3, null), '3')
    assert.equal(formatSessionCountBare(3, 5), '3/5')
    assert.equal(formatSessionCount(3, null), '(3)')
    assert.equal(formatSessionCount(3, 5), '(3/5)')
  })
})

describe('the daemon session manager reads maxSessions from the raw config', () => {
  const build = (config) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sm-nolimit-daemon-')))
    dirs.push(dir)
    const { sessionManager } = createDaemonSessionManager(config, {
      skipPreflight: true, defaultCwd: dir, stateFilePath: join(dir, 'state.json'), providerType: PROVIDER,
    })
    managers.push(sessionManager)
    return sessionManager
  }

  it('absent and 0 mean no limit; a positive number is the cap', () => {
    assert.equal(build({}).maxSessions, null)
    assert.equal(build({ maxSessions: 0 }).maxSessions, null)
    assert.equal(build({ maxSessions: 12 }).maxSessions, 12)
    assert.equal(build({ maxSessions: '12' }).maxSessions, 12)
  })
})

describe('maxSessions config', () => {
  const saved = process.env.CHROXY_MAX_SESSIONS
  afterEach(() => {
    if (saved === undefined) delete process.env.CHROXY_MAX_SESSIONS
    else process.env.CHROXY_MAX_SESSIONS = saved
  })

  it('absent stays absent through mergeConfig (no injected default)', () => {
    delete process.env.CHROXY_MAX_SESSIONS
    assert.equal(mergeConfig({}).maxSessions, undefined)
  })

  it('a valid cap from the file and from CHROXY_MAX_SESSIONS is kept as a number', () => {
    delete process.env.CHROXY_MAX_SESSIONS
    assert.equal(mergeConfig({ fileConfig: { maxSessions: 12 } }).maxSessions, 12)
    process.env.CHROXY_MAX_SESSIONS = '8'
    assert.equal(mergeConfig({}).maxSessions, 8)
  })

  it('0 means no limit and is valid; negatives, NaN and non-numbers are still rejected', () => {
    assert.equal(validateConfig({ maxSessions: 0 }).valid, true)
    assert.equal(validateConfig({ maxSessions: 1 }).valid, true)
    for (const maxSessions of [-1, -Infinity]) {
      const r = validateConfig({ maxSessions })
      assert.equal(r.valid, false)
      assert.ok(r.warnings.some((w) => w.includes('maxSessions') && w.includes('>= 1') && w.includes('0 for no limit')))
    }
    const typed = validateConfig({ maxSessions: 'many' })
    assert.equal(typed.valid, false)
    assert.ok(typed.warnings.some((w) => w.includes("Invalid type for 'maxSessions'")))
  })
})
