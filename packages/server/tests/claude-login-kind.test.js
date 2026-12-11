import { describe, it, beforeEach, afterEach } from 'node:test'
import { addLogListener, removeLogListener } from '../src/logger.js'
import assert from 'node:assert/strict'
import {
  CLAUDE_LOGIN_KINDS,
  apiKeyLoginAuth,
  claudeAuthStatusArgs,
  classifyClaudeAuthStatus,
  classifyClaudeAuthStatusOutput,
  describeClaudeLogin,
  enableClaudeLoginProbe,
  enableDaemonClaudeLoginProbe,
  getClaudeLoginKind,
  isApiKeySource,
  keySourceContradictsBillingClass,
  refreshClaudeLoginKind,
  _resetClaudeLoginKindForTests,
  _setClaudeLoginKindForTests,
} from '../src/claude-login-kind.js'
import { BILLING_CLASSES } from '../src/billing-class.js'

// Console login as `claude auth status --json` reports it (#9659). No account
// or organisation field is modelled: classification never reads one.
const consoleKeyLogin = { loggedIn: true, authMethod: 'api_key', apiProvider: 'firstParty', apiKeySource: '/login managed key' }
const subscriptionLogin = { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', subscriptionType: 'max' }

describe('classifyClaudeAuthStatus (#9659)', () => {
  it('a claude.ai login with no key source is a subscription', () => {
    const login = classifyClaudeAuthStatus(subscriptionLogin)
    assert.equal(login.kind, CLAUDE_LOGIN_KINDS.SUBSCRIPTION)
    assert.equal(login.subscriptionType, 'max')
  })

  it('treats an absent, empty or "none" key source as no key source', () => {
    for (const apiKeySource of [undefined, null, '', '  ', 'none', 'NONE']) {
      const login = classifyClaudeAuthStatus({ ...subscriptionLogin, apiKeySource })
      assert.equal(login.kind, CLAUDE_LOGIN_KINDS.SUBSCRIPTION, `apiKeySource=${JSON.stringify(apiKeySource)}`)
    }
  })

  it('a Console login (authMethod api_key) is an API key', () => {
    const login = classifyClaudeAuthStatus(consoleKeyLogin)
    assert.equal(login.kind, CLAUDE_LOGIN_KINDS.API_KEY)
    assert.equal(login.authMethod, 'api_key')
    assert.equal(login.apiKeySource, '/login managed key')
  })

  it('a non-empty key source makes it an API key even when the method says claude.ai', () => {
    const login = classifyClaudeAuthStatus({ ...subscriptionLogin, apiKeySource: 'ANTHROPIC_API_KEY' })
    assert.equal(login.kind, CLAUDE_LOGIN_KINDS.API_KEY)
  })

  it('an explicit loggedIn:false is logged-out', () => {
    assert.equal(classifyClaudeAuthStatus({ loggedIn: false }).kind, CLAUDE_LOGIN_KINDS.LOGGED_OUT)
  })

  it('anything it cannot place is unknown, never subscription and never an error', () => {
    const cases = [
      null, undefined, 'x', 42, [], {},
      { loggedIn: true }, // no method
      { loggedIn: true, authMethod: 'oauth_token' }, // a method this reader does not recognise
      { authMethod: 'claude.ai' }, // no logged-in field at all
    ]
    for (const input of cases) {
      assert.equal(classifyClaudeAuthStatus(input).kind, CLAUDE_LOGIN_KINDS.UNKNOWN, JSON.stringify(input))
    }
  })

  it('classifies raw stdout and treats unparseable output as unknown', () => {
    assert.equal(classifyClaudeAuthStatusOutput(JSON.stringify(consoleKeyLogin)).kind, CLAUDE_LOGIN_KINDS.API_KEY)
    for (const out of ['', 'not json', '{', undefined]) {
      assert.equal(classifyClaudeAuthStatusOutput(out).kind, CLAUDE_LOGIN_KINDS.UNKNOWN)
    }
  })

  it('strips control characters and caps the labels it will print', () => {
    const login = classifyClaudeAuthStatus({ ...consoleKeyLogin, authMethod: 'api\u001b[31m_key', apiKeySource: 'x'.repeat(500) })
    assert.equal(/[\u0000-\u001f]/.test(login.authMethod), false)
    assert.ok(login.apiKeySource.length <= 80)
  })

  it('describeClaudeLogin names the method and the key source', () => {
    assert.equal(describeClaudeLogin(classifyClaudeAuthStatus(consoleKeyLogin)), 'api_key, key source /login managed key')
    assert.equal(describeClaudeLogin({ authMethod: 'api_key' }), 'api_key')
  })

  it('the auth status argv is a fresh copy each call', () => {
    const a = claudeAuthStatusArgs()
    assert.deepEqual(a, ['auth', 'status', '--json'])
    a.push('--settings')
    assert.deepEqual(claudeAuthStatusArgs(), ['auth', 'status', '--json'])
  })
})

describe('apiKeyLoginAuth (#9659)', () => {
  it('labels the provider as an API-key login, not a subscription', () => {
    const auth = apiKeyLoginAuth(classifyClaudeAuthStatus(consoleKeyLogin), ['ANTHROPIC_API_KEY'])
    assert.equal(auth.billingClass, BILLING_CLASSES.API_KEY)
    assert.equal(auth.source, 'env') // the existing "API key" tone
    assert.equal(auth.ready, true)
    assert.ok(/API key/.test(auth.detail) && /api_key/.test(auth.detail), auth.detail)
    assert.equal(/Included|subscription\)/.test(auth.detail), false)
  })
})

describe('the credential a session reports (#9659)', () => {
  it('only a key source other than oauth is an API key', () => {
    for (const src of ['user', 'project', 'org', 'temporary']) assert.equal(isApiKeySource(src), true, src)
    for (const src of ['oauth', 'OAuth', 'none', '', null, undefined, 5]) assert.equal(isApiKeySource(src), false, String(src))
  })

  it('is not an allowlist of the SDK enum: the CLI\'s own source strings count as keys', () => {
    const keys = ['/login managed key', 'ANTHROPIC_API_KEY', 'apiKeyHelper', 'user', 'project', 'org', 'temporary']
    const notKeys = ['none', 'NONE', 'oauth', ' oauth ', '', undefined, null]
    for (const src of keys) assert.equal(isApiKeySource(src), true, `key: ${src}`)
    for (const src of notKeys) assert.equal(isApiKeySource(src), false, `not a key: ${String(src)}`)
  })

  it('contradicts only a subscription or credit-pool label', () => {
    assert.equal(keySourceContradictsBillingClass('user', BILLING_CLASSES.SUBSCRIPTION), true)
    assert.equal(keySourceContradictsBillingClass('user', BILLING_CLASSES.PROGRAMMATIC_CREDIT), true)
    assert.equal(keySourceContradictsBillingClass('user', BILLING_CLASSES.API_KEY), false)
    assert.equal(keySourceContradictsBillingClass('oauth', BILLING_CLASSES.SUBSCRIPTION), false)
    assert.equal(keySourceContradictsBillingClass(undefined, BILLING_CLASSES.SUBSCRIPTION), false)
  })
})

describe('the cached login kind (#9659)', () => {
  beforeEach(() => _resetClaudeLoginKindForTests())
  afterEach(() => _resetClaudeLoginKindForTests())

  it('is unknown, and spawns nothing, until the daemon enables the probe', async () => {
    assert.equal(getClaudeLoginKind().kind, CLAUDE_LOGIN_KINDS.UNKNOWN)
    const result = await refreshClaudeLoginKind()
    assert.equal(result.kind, CLAUDE_LOGIN_KINDS.UNKNOWN)
    assert.equal(getClaudeLoginKind().kind, CLAUDE_LOGIN_KINDS.UNKNOWN)
  })

  it('probes once with the shared argv, without ANTHROPIC_API_KEY, and caches the answer', async () => {
    const calls = []
    const saved = process.env.ANTHROPIC_API_KEY
    process.env.ANTHROPIC_API_KEY = ['sk', 'ant', 'fixture'].join('-')
    try {
      enableClaudeLoginProbe({
        resolveBinary: () => '/fixture/claude',
        run: async (opts) => { calls.push(opts); return { status: 0, stdout: JSON.stringify(consoleKeyLogin), stderr: '' } },
      })
      await refreshClaudeLoginKind()
    } finally {
      if (saved === undefined) delete process.env.ANTHROPIC_API_KEY
      else process.env.ANTHROPIC_API_KEY = saved
    }
    assert.equal(calls.length, 1)
    assert.equal(calls[0].binary, '/fixture/claude')
    assert.deepEqual(calls[0].args, ['auth', 'status', '--json'])
    assert.equal(calls[0].env.ANTHROPIC_API_KEY, undefined)
    assert.equal(getClaudeLoginKind().kind, CLAUDE_LOGIN_KINDS.API_KEY)
  })

  it('does not probe again inside the TTL (5 minutes by default), shares one in-flight probe, and re-probes after it', async () => {
    let clock = 1_000
    let calls = 0
    let release
    const gate = new Promise((r) => { release = r })
    enableClaudeLoginProbe({
      resolveBinary: () => '/fixture/claude',
      now: () => clock,
      run: async () => { calls++; await gate; return { status: 0, stdout: JSON.stringify(subscriptionLogin), stderr: '' } },
    })
    const first = refreshClaudeLoginKind()
    const second = refreshClaudeLoginKind()
    release()
    await Promise.all([first, second])
    assert.equal(calls, 1, 'concurrent refreshes share one spawn')
    await refreshClaudeLoginKind()
    assert.equal(calls, 1, 'inside the TTL nothing spawns')
    clock += 299_000
    await refreshClaudeLoginKind()
    assert.equal(calls, 1, 'a minute, or almost five, later it still does not')
    clock += 2_000
    await refreshClaudeLoginKind()
    assert.equal(calls, 2, 'after the TTL it asks again')
  })

  it('a failing probe leaves the login unknown and never rejects', async () => {
    enableClaudeLoginProbe({
      resolveBinary: () => '/fixture/claude',
      run: async () => { throw Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' }) },
    })
    const result = await refreshClaudeLoginKind()
    assert.equal(result.kind, CLAUDE_LOGIN_KINDS.UNKNOWN)
  })

  it('a gate that refuses: nothing is spawned, the login is unknown, and the refusal is logged once', async () => {
    const warnings = []
    const listener = (e) => { if (e.component === 'claude-login-kind' && e.level === 'warn') warnings.push(e.message) }
    addLogListener(listener)
    let runs = 0
    try {
      enableClaudeLoginProbe({
        resolveBinary: () => { throw Object.assign(new Error('hash mismatch'), { code: 'PROVIDER_BINARY_PROVENANCE' }) },
        run: async () => { runs++; return { status: 0, stdout: JSON.stringify(subscriptionLogin) } },
      })
      for (let i = 0; i < 3; i++) {
        const login = await refreshClaudeLoginKind({ force: true })
        assert.equal(login.kind, CLAUDE_LOGIN_KINDS.UNKNOWN)
      }
    } finally {
      removeLogListener(listener)
    }
    assert.equal(runs, 0, 'the runner is never called when the gate refuses')
    assert.equal(warnings.length, 1, `one warning for a repeated refusal, got ${warnings.length}`)
    assert.ok(/PROVIDER_BINARY_PROVENANCE/.test(warnings[0]), warnings[0])
  })

  it('a gate that passes: the runner gets exactly the verified path, not a re-resolved one', async () => {
    const calls = []
    let resolves = 0
    enableClaudeLoginProbe({
      resolveBinary: () => { resolves++; return '/verified/by/gate/claude' },
      run: async (opts) => { calls.push(opts); return { status: 0, stdout: JSON.stringify(subscriptionLogin) } },
    })
    await refreshClaudeLoginKind({ force: true })
    assert.equal(resolves, 1)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].binary, '/verified/by/gate/claude')
  })

  it('a refusal that clears is probed again and logged afresh if it returns', async () => {
    let refuse = true
    let runs = 0
    enableClaudeLoginProbe({
      resolveBinary: () => { if (refuse) throw new Error('quarantined'); return '/verified/claude' },
      run: async () => { runs++; return { status: 0, stdout: JSON.stringify(consoleKeyLogin) } },
    })
    assert.equal((await refreshClaudeLoginKind({ force: true })).kind, CLAUDE_LOGIN_KINDS.UNKNOWN)
    refuse = false
    assert.equal((await refreshClaudeLoginKind({ force: true })).kind, CLAUDE_LOGIN_KINDS.API_KEY)
    assert.equal(runs, 1)
  })

  it('the test seam sets the cached answer', () => {
    _setClaudeLoginKindForTests({ kind: CLAUDE_LOGIN_KINDS.API_KEY })
    assert.equal(getClaudeLoginKind().kind, CLAUDE_LOGIN_KINDS.API_KEY)
  })
})

describe('the daemon wiring (#9659)', () => {
  beforeEach(() => _resetClaudeLoginKindForTests())
  afterEach(() => _resetClaudeLoginKindForTests())

  const fakeManager = (verify) => {
    const asked = []
    return { asked, verifyOneShotExecutable: (ProviderClass) => { asked.push(ProviderClass); return verify(ProviderClass) } }
  }
  const CliClass = function CliClass() {}
  const okRun = (calls) => async (opts) => { calls.push(opts); return { status: 0, stdout: JSON.stringify(consoleKeyLogin) } }

  it('asks the manager about the class it was given, and runs exactly the path the manager returned', async () => {
    const mgr = fakeManager(() => '/gate/verified/claude')
    const calls = []
    const login = await enableDaemonClaudeLoginProbe({ sessionManager: mgr, getCliProviderClass: () => CliClass, run: okRun(calls) })
    assert.deepEqual(mgr.asked, [CliClass])
    assert.equal(calls.length, 1)
    assert.equal(calls[0].binary, '/gate/verified/claude')
    assert.equal(login.kind, CLAUDE_LOGIN_KINDS.API_KEY)
  })

  it('a manager that refuses means the runner is never called and the kind is unknown', async () => {
    const mgr = fakeManager(() => { throw Object.assign(new Error('quarantined'), { code: 'PROVIDER_BINARY_QUARANTINED' }) })
    const calls = []
    const login = await enableDaemonClaudeLoginProbe({ sessionManager: mgr, getCliProviderClass: () => CliClass, run: okRun(calls) })
    assert.equal(calls.length, 0)
    assert.equal(login.kind, CLAUDE_LOGIN_KINDS.UNKNOWN)
  })

  it('a provider lookup that throws is a refusal, not a daemon-start failure', async () => {
    const mgr = fakeManager(() => '/never/asked')
    const calls = []
    let login
    await assert.doesNotReject(async () => {
      login = await enableDaemonClaudeLoginProbe({ sessionManager: mgr, getCliProviderClass: () => { throw new Error('no such provider') }, run: okRun(calls) })
    })
    assert.equal(calls.length, 0)
    assert.equal(mgr.asked.length, 0)
    assert.equal(login.kind, CLAUDE_LOGIN_KINDS.UNKNOWN)
  })
})
