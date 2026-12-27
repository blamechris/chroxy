import { describe, it, beforeEach, afterEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { addLogListener, removeLogListener } from '../src/logger.js'
import { runDoctorChecks } from '../src/doctor.js'
import { SdkSession } from '../src/sdk-session.js'
import { CliSession } from '../src/cli-session.js'
import { SessionManager } from '../src/session-manager.js'
import { _resetClaudeLoginKindForTests, _setClaudeLoginKindForTests, CLAUDE_LOGIN_KINDS, isApiKeySource } from '../src/claude-login-kind.js'
import { makeTempDir } from './helpers/entry-point-call-site.js'

const sessionCwd = makeTempDir('chroxy-session-cwd-')
after(() => rmSync(sessionCwd, { recursive: true, force: true }))

/**
 * #9659 — the billing label follows the kind of login the host `claude` uses,
 * not the mere presence of OAuth credentials.
 *
 * Every login here is injected: nothing runs `claude auth status`, and no test
 * depends on this machine's login.
 */

let _tmp
function tmpStateFile() {
  if (!_tmp) _tmp = mkdtempSync(join(tmpdir(), 'billing-label-login-'))
  return join(_tmp, `state-${Date.now()}-${Math.random().toString(36).slice(2)}.json`)
}
after(() => { if (_tmp) rmSync(_tmp, { recursive: true, force: true }) })

const subscriptionJson = JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', subscriptionType: 'max' })
const consoleKeyJson = JSON.stringify({ loggedIn: true, authMethod: 'api_key', apiProvider: 'firstParty', apiKeySource: '/login managed key' })

const withEnv = async (vars, fn) => {
  const saved = {}
  for (const k of Object.keys(vars)) {
    saved[k] = process.env[k]
    if (vars[k] === null) delete process.env[k]
    else process.env[k] = vars[k]
  }
  try { return await fn() } finally {
    for (const k of Object.keys(vars)) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  }
}
const CLEAN_ENV = { ANTHROPIC_API_KEY: null, CLAUDE_CODE_OAUTH_TOKEN: null, CHROXY_PROGRAMMATIC_CREDIT_ERA: null }

describe('doctor Billing row follows the host login (#9659)', () => {
  const rows = async (provider, exec, resolveBinary = () => '/fixture/claude') => withEnv(CLEAN_ENV, async () => {
    const { checks } = await runDoctorChecks({
      providers: [provider],
      claudeLoginDeps: { exec, resolveBinary, candidates: [] },
    })
    return { billing: checks.find((c) => c.name === 'Billing'), login: checks.find((c) => c.name === 'Claude login') }
  })

  for (const provider of ['claude-sdk', 'claude-cli']) {
    it(`${provider}: an API-key login does not pass as subscription, and names the login`, async () => {
      const { billing, login } = await rows(provider, () => consoleKeyJson)
      assert.equal(billing.status, 'warn')
      assert.ok(/api_key/.test(billing.message), billing.message)
      assert.ok(/\/login managed key/.test(billing.message), billing.message)
      assert.equal(/Included \(subscription\)/.test(billing.message), false, billing.message)
      // The contradiction the issue describes is resolved: the login row still says
      // it is logged in, and the Billing row no longer agrees that it is a subscription.
      // (Only claude-sdk and claude-tui defaults get a Claude login row at all.)
      if (provider === 'claude-sdk') {
        assert.ok(login, 'the Claude login row exists')
        assert.equal(login.status, 'pass')
        assert.ok(/api_key/.test(login.message), login.message)
      }
    })

    it(`${provider}: a claude.ai subscription login is unchanged`, async () => {
      const { billing } = await rows(provider, () => subscriptionJson)
      assert.equal(billing.status, 'pass')
      assert.equal(billing.message, `Default provider '${provider}' — Included (subscription) — no per-turn dollar charge`)
    })
  }

  it('a login it cannot read is reported as unconfirmed, not as subscription and not as a failure', async () => {
    const { billing } = await rows('claude-sdk', () => 'not json')
    assert.equal(billing.status, 'warn')
    assert.ok(/could not be confirmed/.test(billing.message), billing.message)
    assert.equal(/Included \(subscription\)/.test(billing.message), false, billing.message)

    const timedOut = await rows('claude-sdk', () => { throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }) })
    assert.equal(timedOut.billing.status, 'warn')
    assert.ok(/could not be confirmed/.test(timedOut.billing.message))
  })

  it('an unrecognised answer is unconfirmed too', async () => {
    const { billing } = await rows('claude-sdk', () => JSON.stringify({ loggedIn: true }))
    assert.equal(billing.status, 'warn')
    assert.ok(/could not be confirmed/.test(billing.message), billing.message)
  })

  it('a logged-out host keeps the existing Billing row (the login row carries the warning)', async () => {
    const loggedOut = () => { throw Object.assign(new Error('exit 1'), { status: 1, stdout: JSON.stringify({ loggedIn: false }) }) }
    const { billing, login } = await rows('claude-sdk', loggedOut)
    assert.equal(billing.status, 'pass')
    assert.equal(login.status, 'warn')
  })

  it('reads claude auth status once for both rows', async () => {
    let execs = 0
    await rows('claude-sdk', () => { execs++; return consoleKeyJson })
    assert.equal(execs, 1)
  })

  it('a claude-sdk default authed by ANTHROPIC_API_KEY never reads the login', async () => {
    let execs = 0
    const out = await withEnv({ ...CLEAN_ENV, ANTHROPIC_API_KEY: ['sk', 'ant', 'fixture'].join('-') }, async () => {
      const { checks } = await runDoctorChecks({
        providers: ['claude-sdk'],
        claudeLoginDeps: { exec: () => { execs++; return consoleKeyJson }, resolveBinary: () => '/fixture/claude', candidates: [] },
      })
      return checks.find((c) => c.name === 'Billing')
    })
    assert.equal(execs, 0)
    assert.equal(out.status, 'pass')
    assert.ok(/API key/.test(out.message))
  })

  it('claude-tui is untouched (it refuses a non-subscription route itself)', async () => {
    const { billing } = await rows('claude-tui', () => consoleKeyJson)
    assert.equal(billing.status, 'pass')
    assert.ok(/Included \(subscription\)/.test(billing.message))
  })

  it('a missing claude binary does not claim the login kind either way', async () => {
    const { billing } = await withEnv(CLEAN_ENV, async () => {
      const { checks } = await runDoctorChecks({
        providers: ['claude-sdk'],
        claudeLoginDeps: { exec: () => { throw Object.assign(new Error('nope'), { code: 'ENOENT' }) }, resolveBinary: () => '/fixture/claude', candidates: [] },
      })
      return { billing: checks.find((c) => c.name === 'Billing') }
    })
    assert.equal(/Included \(subscription\)/.test(billing.message), false, billing.message)
  })
})

describe('doctor Billing row, default claude-sdk: the whole table (#9659)', () => {
  // Expected values are written by hand. What origin/main printed for claude-sdk:
  //   era off  -> pass "Included (subscription)" in EVERY login cell (the login was never read)
  //   era on   -> warn "metered programmatic-credit pool" in EVERY login cell
  // The new code differs ONLY where intended: an API-key login warns and names the
  // login (both eras), and a row that would claim "Included (subscription)" while the
  // login kind is unknown says it could not be confirmed. A warning main prints is
  // never replaced by the unknown wording or turned into a pass.
  const ERA_ON_NOW = Date.UTC(2026, 5, 16)
  const exec = {
    subscription: () => subscriptionJson,
    apiKey: () => consoleKeyJson,
    loggedOut: () => { throw Object.assign(new Error('exit 1'), { status: 1, stdout: JSON.stringify({ loggedIn: false }) }) },
    unreadable: () => 'not json',
    noBinary: () => { throw Object.assign(new Error('nope'), { code: 'ENOENT' }) },
  }
  const MET = /metered programmatic-credit pool/
  const INCLUDED = /Included \(subscription\)/
  const KEY = /host claude login is an API key \(api_key/
  const UNCONFIRMED = /login kind could not be confirmed/
  const table = [
    // [era, login, status, must match, must not match]
    ['off', 'subscription', 'pass', INCLUDED, null],
    ['off', 'apiKey', 'warn', KEY, INCLUDED],
    ['off', 'loggedOut', 'pass', INCLUDED, null],
    ['off', 'unreadable', 'warn', UNCONFIRMED, INCLUDED],
    ['off', 'noBinary', 'pass', UNCONFIRMED, INCLUDED],
    ['on', 'subscription', 'warn', MET, null],
    ['on', 'apiKey', 'warn', KEY, MET],
    ['on', 'loggedOut', 'warn', MET, null],
    ['on', 'unreadable', 'warn', MET, UNCONFIRMED],
    ['on', 'noBinary', 'warn', MET, UNCONFIRMED],
  ]
  for (const [era, login, status, must, mustNot] of table) {
    it(`era ${era} x ${login}: ${status}`, async () => {
      const env = { ...CLEAN_ENV, ...(era === 'on' ? { CHROXY_PROGRAMMATIC_CREDIT_ERA: '1' } : {}) }
      const billing = await withEnv(env, async () => {
        const { checks } = await runDoctorChecks({
          providers: ['claude-sdk'],
          ...(era === 'on' ? { now: ERA_ON_NOW } : {}),
          claudeLoginDeps: { exec: exec[login], resolveBinary: () => '/fixture/claude', candidates: [] },
        })
        return checks.find((c) => c.name === 'Billing')
      })
      assert.equal(billing.status, status, billing.message)
      assert.ok(must.test(billing.message), billing.message)
      if (mustNot) assert.equal(mustNot.test(billing.message), false, billing.message)
    })
  }
})

describe('provider billing label follows the host login (#9659)', () => {
  beforeEach(() => _resetClaudeLoginKindForTests())
  afterEach(() => _resetClaudeLoginKindForTests())
  const oauthPresent = { hasClaudeOAuthCreds: () => true }

  it('claude-sdk: OAuth credentials on disk plus an API-key login is api-key, not subscription', () => {
    _setClaudeLoginKindForTests({ kind: CLAUDE_LOGIN_KINDS.API_KEY, authMethod: 'api_key', apiKeySource: '/login managed key' })
    const auth = SdkSession.resolveAuth({}, oauthPresent)
    assert.equal(auth.billingClass, 'api-key')
    assert.equal(auth.ready, true)
    assert.ok(/API key/.test(auth.detail) && /api_key/.test(auth.detail), auth.detail)
    assert.ok(/claude auth logout/.test(auth.hint), auth.hint)
  })

  for (const kind of [CLAUDE_LOGIN_KINDS.SUBSCRIPTION, CLAUDE_LOGIN_KINDS.UNKNOWN, CLAUDE_LOGIN_KINDS.LOGGED_OUT]) {
    it(`claude-sdk: with a ${kind} login the label is exactly what it was`, () => {
      _setClaudeLoginKindForTests({ kind })
      const auth = SdkSession.resolveAuth({}, oauthPresent)
      assert.equal(auth.billingClass, 'subscription')
      assert.equal(auth.source, 'oauth')
      assert.equal(auth.detail, 'Claude subscription (OAuth from `claude auth login`)')
    })
  }

  it('claude-sdk: the environment variables still win over the login kind', () => {
    _setClaudeLoginKindForTests({ kind: CLAUDE_LOGIN_KINDS.API_KEY })
    const key = ['sk', 'ant', 'fixture'].join('-')
    assert.equal(SdkSession.resolveAuth({ ANTHROPIC_API_KEY: key }, oauthPresent).detail, 'Anthropic API (ANTHROPIC_API_KEY set)')
    const token = SdkSession.resolveAuth({ CLAUDE_CODE_OAUTH_TOKEN: 'fixture-token' }, oauthPresent)
    assert.equal(token.billingClass, 'subscription')
  })

  it('claude (CLI): an ANTHROPIC_API_KEY in the daemon env does not decide the label (it is stripped before spawn)', async () => {
    await withEnv({ ANTHROPIC_API_KEY: ['sk', 'ant', 'fixture'].join('-') }, () => {
      _setClaudeLoginKindForTests({ kind: CLAUDE_LOGIN_KINDS.SUBSCRIPTION })
      assert.equal(CliSession.resolveAuth().billingClass, 'subscription')
      _setClaudeLoginKindForTests({ kind: CLAUDE_LOGIN_KINDS.API_KEY, authMethod: 'api_key' })
      assert.equal(CliSession.resolveAuth().billingClass, 'api-key')
    })
  })

  it('claude (CLI): an API-key login is api-key; every other kind is unchanged', () => {
    _setClaudeLoginKindForTests({ kind: CLAUDE_LOGIN_KINDS.API_KEY, authMethod: 'api_key', apiKeySource: '/login managed key' })
    const bad = CliSession.resolveAuth()
    assert.equal(bad.billingClass, 'api-key')
    assert.ok(/api_key/.test(bad.detail), bad.detail)
    for (const kind of [CLAUDE_LOGIN_KINDS.SUBSCRIPTION, CLAUDE_LOGIN_KINDS.UNKNOWN]) {
      _setClaudeLoginKindForTests({ kind })
      const auth = CliSession.resolveAuth()
      assert.equal(auth.billingClass, 'subscription')
      assert.equal(auth.detail, 'Claude subscription (CLI strips ANTHROPIC_API_KEY before spawn)')
    }
  })
})

describe('SDK sessions record the credential they use (#9659)', () => {
  let session
  beforeEach(() => {
    _resetClaudeLoginKindForTests()
    session = new SdkSession({ cwd: sessionCwd, stateFilePath: tmpStateFile() })
    session._fetchSupportedModels = () => {}
  })
  afterEach(() => { session.destroy(); _resetClaudeLoginKindForTests() })

  // Drives a real `system`/`init` message through the query loop, so it fails if the
  // call that records `apiKeySource` is removed from the init handler.
  const observedAfterInit = async (apiKeySource) => {
    session._callQuery = () => {
      const gen = (async function* () {
        yield { type: 'system', subtype: 'init', session_id: 'sdk-1', model: 'claude-x', tools: [], apiKeySource }
        yield { type: 'result', subtype: 'success', session_id: 'sdk-1', is_error: false, duration_ms: 5, num_turns: 1, total_cost_usd: 0.01, usage: {} }
      })()
      return { [Symbol.asyncIterator]() { return gen }, interrupt: async () => {}, close: () => {} }
    }
    await session.sendMessage('hello')
    return session.observedApiKeySource
  }

  it('records a key source from the init message', async () => {
    assert.equal(await observedAfterInit('user'), 'user')
  })

  for (const source of ['none', 'oauth']) {
    it(`records "${source}" as given, and it does not count as a key`, async () => {
      assert.equal(await observedAfterInit(source), source)
      assert.equal(isApiKeySource(session.observedApiKeySource), false)
    })
  }

  it('cleans and caps what the init message carries before storing it', async () => {
    const observed = await observedAfterInit(`\u001b[31mkey${'x'.repeat(500)}`)
    assert.equal(/[\u0000-\u001f]/.test(observed), false)
    assert.ok(observed.length <= 80, `length ${observed.length}`)
  })

  it('a blank or oauth-less init records no key source', () => {
    session._recordObservedApiKeySource('')
    assert.equal(session.observedApiKeySource, null)
    session._recordObservedApiKeySource(undefined)
    assert.equal(session.observedApiKeySource, null)
    session._recordObservedApiKeySource('oauth')
    assert.equal(session.observedApiKeySource, 'oauth')
  })
})

describe('session list shows the credential the session used (#9659)', () => {
  const mismatchWarnings = []
  const listener = (e) => { if (e.component === 'session-manager' && e.level === 'warn' && e.message.includes('Billing label mismatch')) mismatchWarnings.push(e.message) }
  beforeEach(() => { mismatchWarnings.length = 0; addLogListener(listener) })
  afterEach(() => removeLogListener(listener))

  const withManager = async (env, fn) => withEnv({ ...CLEAN_ENV, ...env }, async () => {
    _resetClaudeLoginKindForTests()
    const mgr = new SessionManager({ skipPreflight: true, maxSessions: 5, defaultCwd: sessionCwd, stateFilePath: tmpStateFile() })
    try {
      mgr.createSession({ name: 'billing', cwd: sessionCwd, provider: 'claude-sdk' })
      const [entry] = mgr._sessions.values()
      return await fn(mgr, entry)
    } finally {
      mgr.destroyAll()
    }
  })

  it('a key in use under a subscription label is listed as api-key, and logged once per session', async () => {
    await withManager({}, (mgr, entry) => {
      const before = mgr.listSessions()[0].billingClass
      assert.notEqual(before, 'api-key', 'precondition: the advertised label is not already api-key')
      entry.session.observedApiKeySource = 'user'
      for (let i = 0; i < 3; i++) assert.equal(mgr.listSessions()[0].billingClass, 'api-key')
      assert.equal(mismatchWarnings.length, 1, `logged once, got ${mismatchWarnings.length}`)
      assert.ok(/apiKeySource=user/.test(mismatchWarnings[0]) && /billingClass=/.test(mismatchWarnings[0]), mismatchWarnings[0])
    })
  })

  it('an oauth credential changes nothing and logs nothing', async () => {
    await withManager({}, (mgr, entry) => {
      const before = mgr.listSessions()[0].billingClass
      entry.session.observedApiKeySource = 'oauth'
      assert.equal(mgr.listSessions()[0].billingClass, before)
      assert.equal(mismatchWarnings.length, 0)
    })
  })

  it('a key under a label that already says api-key logs nothing', async () => {
    await withManager({ ANTHROPIC_API_KEY: ['sk', 'ant', 'fixture'].join('-') }, (mgr, entry) => {
      entry.session.observedApiKeySource = 'user'
      assert.equal(mgr.listSessions()[0].billingClass, 'api-key')
      assert.equal(mismatchWarnings.length, 0)
    })
  })
})
