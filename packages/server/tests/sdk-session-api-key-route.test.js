import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SdkSession } from '../src/sdk-session.js'
import { DockerSdkSession } from '../src/docker-sdk-session.js'
import { SessionManager } from '../src/session-manager.js'
import { listProviders } from '../src/providers.js'
import { AgentConnectionRegistry, CLAUDE_SDK_API_KEY_CONNECTION_ID, validateAgentConnections } from '../src/agent-connections.js'
import { deleteStoredCredential, setStoredCredential } from '../src/credential-store.js'
import { assertClaudeUsesApiKey, buildClaudeApiKeyRouteEnv, createKeyedClaudeSpawn } from '../src/utils/claude-api-key-route.js'
import { evaluateDraft } from '../src/prompt-evaluator.js'
import { defaultRunOneShot } from '../src/summarize-session.js'
import { summarizeHandlers } from '../src/handlers/summarize-handlers.js'
import { readCredentialJsonField } from '../src/credentials-file.js'
import { CLAUDE_NATIVE_ROUTE_FORBIDDEN_ENV } from '../src/utils/claude-native-route.js'
import { addLogListener, removeLogListener } from '../src/logger.js'
import { rmDirRobustAsync, waitFor, withEnv } from './test-helpers.js'

/**
 * #9747: one `claude-sdk` session on the stored Anthropic key, every other one
 * on the host login. The sessions here run the real Agent SDK against a fake
 * `claude` that records what actually crossed the process boundary.
 */

const FAKE_CLAUDE = fileURLToPath(new URL('./fixtures/fake-claude-auth.mjs', import.meta.url))
// Built at run time so no key-shaped literal is committed.
const fakeKey = (tag) => ['sk', 'ant', 'api03', tag.repeat(10)].join('-')
const STORED = fakeKey('stored')
const API = CLAUDE_SDK_API_KEY_CONNECTION_ID
const AUTOMATIC = 'legacy:claude-sdk'
const AMBIENT = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR']

describe('claude-sdk on the stored API key (#9747)', () => {
  let dir
  let childLog
  let saved
  let managers
  let logLines
  const onLog = (entry) => logLines.push(JSON.stringify(entry))

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'chroxy-sdk-key-route-'))
    childLog = join(dir, 'child.log')
    managers = []
    logLines = []
    saved = {}
    for (const key of [...AMBIENT, 'CHROXY_CONFIG_DIR', 'FAKE_CLAUDE_LOG', 'FAKE_IGNORE_KEY_FD', 'FAKE_SILENT_INIT']) {
      saved[key] = process.env[key]
      delete process.env[key]
    }
    process.env.CHROXY_CONFIG_DIR = join(dir, 'chroxy')
    process.env.CLAUDE_CONFIG_DIR = join(dir, 'claude')
    process.env.FAKE_CLAUDE_LOG = childLog
    addLogListener(onLog)
  })

  afterEach(async () => {
    removeLogListener(onLog)
    for (const manager of managers) manager.destroyAll()
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rmDirRobustAsync(dir)
  })

  const children = () => (existsSync(childLog)
    ? readFileSync(childLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    : [])

  function manager(name = 'state') {
    const events = []
    const mgr = new SessionManager({ skipPreflight: true, maxSessions: 5, defaultCwd: dir, stateFilePath: join(dir, `${name}.json`) })
    mgr.on('session_event', (e) => events.push(e))
    managers.push(mgr)
    return { mgr, events }
  }

  function useFake(mgr, id) {
    const { session } = mgr.getSession(id)
    session._spawnPreflight = () => FAKE_CLAUDE
    session._fetchSupportedModels = () => {}
    return session
  }

  async function turn(session, text = 'hi') {
    const errors = []
    const onError = (e) => errors.push(e)
    session.on('error', onError)
    await session.sendMessage(text)
    session.off('error', onError)
    return errors
  }

  it('two sessions at once: the key reaches one claude process by pipe and nothing else', async () => {
    setStoredCredential('ANTHROPIC_API_KEY', STORED)
    const { mgr, events } = manager()
    const paid = mgr.createSession({ name: 'paid', provider: 'claude-sdk', connectionId: API })
    const plan = mgr.createSession({ name: 'plan', provider: 'claude-sdk' })
    const errors = await Promise.all([turn(useFake(mgr, paid)), turn(useFake(mgr, plan))])
    assert.deepEqual(errors, [[], []])

    const starts = children().filter((c) => c.event === 'start')
    assert.equal(starts.length, 2)
    const withKey = starts.filter((c) => c.piped === STORED)
    assert.equal(withKey.length, 1, 'exactly one child received the key')
    const other = starts.find((c) => c !== withKey[0])
    assert.equal(other.piped, null)
    assert.equal(other.env.CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR, undefined)
    assert.equal(other.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST, undefined, 'the default session env is unchanged')
    for (const child of starts) {
      assert.ok(!JSON.stringify([child.env, child.argv]).includes(STORED), 'no child has the key in its env or argv')
    }
    assert.equal(children().filter((c) => c.event === 'prompt').length, 2)

    // Billing is per session, on the list and on the live usage event.
    const row = (id) => mgr.listSessions().find((s) => s.sessionId === id)
    assert.equal(row(paid).billingClass, 'api-key')
    assert.equal(row(plan).billingClass, 'subscription')
    const usage = (id) => events.find((e) => e.sessionId === id && e.event === 'session_usage').data
    assert.equal(usage(paid).billingClass, 'api-key')
    assert.equal(usage(plan).billingClass, 'subscription')
    assert.ok(usage(paid).cumulativeUsage.costUsd > 0)

    // Nothing the daemon keeps, sends or prints holds it.
    assert.equal(process.env.ANTHROPIC_API_KEY, undefined)
    const state = JSON.stringify(mgr.serializeState())
    assert.ok(state.includes(API), 'the choice is persisted')
    const leaked = { state, list: JSON.stringify(mgr.listSessions()), events: JSON.stringify(events), logs: logLines.join('\n'), providers: JSON.stringify(listProviders()) }
    assert.ok(logLines.length > 0, 'the log listener saw this run')
    for (const [where, text] of Object.entries(leaked)) assert.ok(!text.includes(STORED), `key found in ${where}`)
    for (const file of readdirSync(dir).filter((f) => f.startsWith('state'))) {
      assert.ok(!readFileSync(join(dir, file), 'utf8').includes(STORED), `key found in ${file}`)
    }
  })

  it('the stored key wins over every competing credential in the daemon env', async () => {
    setStoredCredential('ANTHROPIC_API_KEY', STORED)
    const { mgr } = manager()
    const session = useFake(mgr, mgr.createSession({ provider: 'claude-sdk', connectionId: API }))
    const errors = await withEnv({
      ANTHROPIC_API_KEY: fakeKey('ambient'),
      ANTHROPIC_AUTH_TOKEN: 'ambient-bearer',
      ANTHROPIC_BASE_URL: 'https://proxy.example.test',
      CLAUDE_CODE_OAUTH_TOKEN: 'ambient-oauth',
      CLAUDE_CODE_USE_BEDROCK: '1',
      CLAUDE_CODE_ENTRYPOINT: 'cli',
    }, () => turn(session))
    assert.deepEqual(errors, [])
    const [child] = children()
    assert.equal(child.piped, STORED)
    for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK']) {
      assert.equal(child.env[key], undefined, `${key} must not reach the child`)
    }
    assert.equal(child.env.ANTHROPIC_BASE_URL, 'https://api.anthropic.com')
    assert.equal(child.env.CLAUDE_CODE_ENTRYPOINT, 'sdk-ts', 'the session reports itself as the Agent SDK')
    assert.equal(child.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST, '1', 'settings files cannot replace the credential')
  })

  it('strips the whole competing-credential roster from a hostile env', () => {
    const hostile = Object.fromEntries([...CLAUDE_NATIVE_ROUTE_FORBIDDEN_ENV, 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR', 'CLAUDE_CODE_OAUTH_REFRESH_TOKEN', 'ANTHROPIC_IDENTITY_TOKEN_FILE'].map((k) => [k, 'hostile']))
    const env = buildClaudeApiKeyRouteEnv({ ...hostile, SAFE: 'kept' })
    assert.deepEqual(Object.keys(env).filter((k) => env[k] === 'hostile'), [])
    assert.equal(env.SAFE, 'kept')
  })

  it('refuses to create the session when no key is stored, even if one is exported', async () => {
    const { mgr } = manager()
    await withEnv({ ANTHROPIC_API_KEY: fakeKey('ambient') }, async () => {
      assert.throws(
        () => mgr.createSession({ provider: 'claude-sdk', connectionId: API }),
        (err) => err.code === 'API_CREDENTIAL_MISSING' && /No Anthropic API key is saved/.test(err.message),
      )
    })
    assert.equal(mgr.listSessions().length, 0)
  })

  it('refuses the next turn when the key is removed, and uses a replacement key', async () => {
    setStoredCredential('ANTHROPIC_API_KEY', STORED)
    const { mgr } = manager()
    const session = useFake(mgr, mgr.createSession({ provider: 'claude-sdk', connectionId: API }))
    deleteStoredCredential('ANTHROPIC_API_KEY')
    const errors = await turn(session)
    assert.equal(errors.length, 1)
    assert.equal(errors[0].code, 'API_CREDENTIAL_MISSING')
    assert.ok(/will not use your Claude login/.test(errors[0].message))
    assert.deepEqual(children(), [], 'no claude process was started')
    assert.equal(session.isRunning, false)

    const replacement = fakeKey('replacement')
    setStoredCredential('ANTHROPIC_API_KEY', replacement)
    assert.deepEqual(await turn(session), [])
    assert.equal(children()[0].piped, replacement)
  })

  it('does not send the prompt when claude is not using the key', async () => {
    setStoredCredential('ANTHROPIC_API_KEY', STORED)
    const { mgr } = manager()
    const session = useFake(mgr, mgr.createSession({ provider: 'claude-sdk', connectionId: API }))
    const admissions = []
    const errors = []
    session.on('error', (e) => errors.push(e))
    await withEnv({ FAKE_IGNORE_KEY_FD: '1' }, () => session.sendMessage('hi', undefined, { onAdmission: (a) => admissions.push(a) }))
    assert.deepEqual(errors.map((e) => e.code), ['API_ROUTE_MISMATCH'])
    assert.deepEqual(children().map((c) => c.event), ['start'], 'the prompt never reached the child')
    assert.equal(session.isRunning, false)
    // The session is usable again once the cause is gone.
    assert.deepEqual(await turn(session), [])
  })

  it('a Stop during the credential check ends the turn without sending the prompt', async () => {
    setStoredCredential('ANTHROPIC_API_KEY', STORED)
    const { mgr } = manager()
    const session = useFake(mgr, mgr.createSession({ provider: 'claude-sdk', connectionId: API }))
    const errors = []
    let stopped = 0
    session.on('error', (e) => errors.push(e))
    session.on('stopped', () => { stopped++ })
    let confirm
    const callQuery = session._callQuery.bind(session)
    session._callQuery = (args) => {
      const query = callQuery(args)
      query.accountInfo = () => new Promise((resolve) => { confirm = resolve })
      return query
    }
    const done = session.sendMessage('hi')
    await waitFor(() => confirm, { label: 'credential check started' })
    await session.interrupt()
    confirm({ apiKeySource: 'ANTHROPIC_API_KEY', apiProvider: 'firstParty' })
    await done
    assert.equal(stopped, 1)
    assert.deepEqual(errors, [])
    assert.ok(!children().some((c) => c.event === 'prompt'))
    assert.equal(session.isRunning, false)
  })

  it('accepts only the API key on the first-party API, and gives up after the timeout', async () => {
    const reports = (account) => ({ accountInfo: async () => account })
    await assertClaudeUsesApiKey(reports({ apiKeySource: 'ANTHROPIC_API_KEY', apiProvider: 'firstParty' }))
    for (const account of [undefined, {}, { apiProvider: 'firstParty' }, { apiKeySource: 'apiKeyHelper', apiProvider: 'firstParty' }, { apiKeySource: 'ANTHROPIC_API_KEY', apiProvider: 'bedrock' }, { apiKeySource: 'ANTHROPIC_API_KEY' }]) {
      await assert.rejects(assertClaudeUsesApiKey(reports(account)), { code: 'API_ROUTE_MISMATCH' })
    }
    await assert.rejects(assertClaudeUsesApiKey({ accountInfo: () => new Promise(() => {}) }, { timeoutMs: 20 }), { code: 'API_ROUTE_UNVERIFIED' })
  })

  it('survives a restart as a mode, and a restore without a key is parked instead of switched', async () => {
    setStoredCredential('ANTHROPIC_API_KEY', STORED)
    const first = manager('restart')
    const id = first.mgr.createSession({ name: 'paid', provider: 'claude-sdk', connectionId: API })
    first.mgr.serializeState()

    const second = manager('restart')
    second.mgr.restoreState()
    const row = second.mgr.listSessions().find((s) => s.sessionId === id)
    assert.equal(row.agentConnection.id, API)
    assert.equal(row.billingClass, 'api-key')
    assert.deepEqual(await turn(useFake(second.mgr, id)), [])
    assert.equal(children()[0].piped, STORED)
    second.mgr.serializeState()

    deleteStoredCredential('ANTHROPIC_API_KEY')
    const third = manager('restart')
    third.mgr.restoreState()
    assert.equal(third.mgr.listSessions().length, 0)
    assert.equal(third.mgr.getFailedRestores()[0].errorCode, 'API_CREDENTIAL_MISSING')
  })

  it('offers the host login first, then the stored key, without any config', () => {
    const rows = () => listProviders().find((p) => p.name === 'claude-sdk').connections
    assert.deepEqual(rows().map((c) => c.id), [AUTOMATIC, API])
    assert.equal(rows()[1].readiness.state, 'blocked')
    setStoredCredential('ANTHROPIC_API_KEY', STORED)
    assert.equal(rows()[1].readiness.state, 'ready')
    assert.equal(rows()[1].entitlement.route, 'api')
    for (const provider of listProviders().filter((p) => p.name !== 'claude-sdk')) {
      assert.ok(!provider.connections.some((c) => [AUTOMATIC, API].includes(c.id)), provider.name)
    }
  })

  it('the automatic choice is the same as no choice, including when an environment replaced the provider', () => {
    const { mgr } = manager()
    const chosen = mgr.createSession({ provider: 'claude-sdk', connectionId: AUTOMATIC })
    const silent = mgr.createSession({ provider: 'claude-sdk' })
    const row = (id) => {
      const { agentConnection, billingClass } = mgr.listSessions().find((s) => s.sessionId === id)
      return { billingClass, ...agentConnection, provenance: agentConnection.provenance.source }
    }
    assert.deepEqual(row(chosen), row(silent))
    assert.equal(mgr.getSession(chosen).session._connectionAuthRoute, null)
    const plan = mgr._resolveCreateSessionPlan({ provider: 'claude-cli', connectionId: AUTOMATIC })
    assert.equal(plan.resolvedProvider, 'claude-cli')
    assert.equal(plan.connectionResolution, null)
  })

  it('is not inherited by the Docker variant, and config cannot redefine the built-in ids', () => {
    assert.equal(Object.hasOwn(SdkSession, 'agentConnectionRoutes'), true)
    const registry = new AgentConnectionRegistry({ getProvider: () => DockerSdkSession })
    assert.deepEqual(registry.list(), [])
    const warnings = []
    for (const id of [API, AUTOMATIC]) {
      assert.deepEqual(validateAgentConnections([{ id, label: 'x', runtime: 'codex', authRoute: 'api' }], warnings), [])
    }
    assert.equal(warnings.filter((w) => w.includes('reserved')).length, 2)
  })

  // The title and the summary are separate claude calls made for a session.
  for (const [call, run] of [
    ['title', (mgr, id) => mgr._generateSemanticTitle(id, 'hello there', 'hello there')],
    ['summary', async (mgr, id) => {
      const sent = []
      await summarizeHandlers.summarize_session({}, { id: 'c1' }, { type: 'summarize_session', sessionId: id, requestId: 'r1' }, {
        services: { config: {} },
        sessions: { sessionManager: mgr },
        transport: { send: (_ws, m) => sent.push(m) },
      })
      return sent
    }],
  ]) {
    it(`the ${call} of a session is paid by the account of that session`, async () => {
      setStoredCredential('ANTHROPIC_API_KEY', STORED)
      const { mgr } = manager()
      mgr.verifyOneShotExecutable = () => FAKE_CLAUDE
      const paid = mgr.createSession({ name: 'hello there', provider: 'claude-sdk', connectionId: API })
      const plan = mgr.createSession({ name: 'hello there', provider: 'claude-sdk' })
      for (const id of [paid, plan]) mgr.recordUserInput(id, 'hello there')

      await run(mgr, paid)
      assert.deepEqual(children().map((c) => [c.event, c.piped]), [['start', STORED], ['prompt', STORED]])
      assert.ok(!JSON.stringify(children().map((c) => [c.env, c.argv])).includes(STORED))
      await run(mgr, plan)
      assert.deepEqual(children().slice(2).map((c) => [c.event, c.piped]), [['start', null], ['prompt', null]])

      // Nothing is sent on a credential that is not the key, or without one.
      const before = children().length
      await withEnv({ FAKE_IGNORE_KEY_FD: '1' }, () => run(mgr, paid))
      assert.deepEqual(children().slice(before).map((c) => c.event), ['start'])
      deleteStoredCredential('ANTHROPIC_API_KEY')
      const refused = await run(mgr, paid)
      assert.equal(children().length, before + 1, 'no claude process without the key')
      if (call === 'summary') assert.ok(/stored Anthropic API key/.test(refused[0].message))
    })
  }

  it('a session closed while its title call is being set up does not move that call to the host login', async () => {
    setStoredCredential('ANTHROPIC_API_KEY', STORED)
    const { mgr } = manager()
    mgr.verifyOneShotExecutable = () => FAKE_CLAUDE
    const id = mgr.createSession({ name: 'hello there', provider: 'claude-sdk', connectionId: API })
    const title = mgr._generateSemanticTitle(id, 'hello there', 'hello there')
    mgr.destroySession(id)
    await title
    assert.ok(children().length > 0, 'the call was made')
    assert.ok(children().every((c) => c.piped === STORED))
  })

  it('the prompt evaluator of a session on the key uses that key, on Anthropic, or nothing', async () => {
    setStoredCredential('ANTHROPIC_API_KEY', STORED)
    const requests = []
    const realFetch = globalThis.fetch
    globalThis.fetch = async (url, init) => {
      requests.push({ url: String(url), headers: new Headers(init.headers) })
      return new Response(JSON.stringify({ content: [{ type: 'text', text: '{"verdict":"forward","reasoning":"ok"}' }] }), { headers: { 'content-type': 'application/json' } })
    }
    try {
      await withEnv({ ANTHROPIC_API_KEY: fakeKey('ambient'), ANTHROPIC_AUTH_TOKEN: 'ambient-bearer', ANTHROPIC_BASE_URL: 'https://proxy.example.test' }, async () => {
        assert.equal((await evaluateDraft({ draft: 'd', storedApiKey: true })).verdict, 'forward')
        assert.ok(requests[0].url.startsWith('https://api.anthropic.com/'))
        assert.equal(requests[0].headers.get('x-api-key'), STORED)
        assert.equal(requests[0].headers.get('authorization'), null)
        deleteStoredCredential('ANTHROPIC_API_KEY')
        await assert.rejects(evaluateDraft({ draft: 'd', storedApiKey: true }), { code: 'API_CREDENTIAL_MISSING' })
        assert.equal(requests.length, 1)
      })
    } finally {
      globalThis.fetch = realFetch
    }
  })

  it('a child that ignores SIGTERM is killed after an abort', async () => {
    const controller = new AbortController()
    const child = createKeyedClaudeSpawn(STORED, { killGraceMs: 50 })({
      command: process.execPath,
      args: ['-e', "process.on('SIGTERM', () => {}); process.stdout.write('up'); setInterval(() => {}, 1000)"],
      cwd: dir, env: process.env, signal: controller.signal,
    })
    child.on('error', () => {})
    await new Promise((resolve) => child.stdout.once('data', resolve))
    const exited = new Promise((resolve) => child.once('exit', (_code, signal) => resolve(signal)))
    const guard = setTimeout(() => process.kill(child.pid, 'SIGINT'), 5000)
    controller.abort()
    assert.equal(await exited, process.platform === 'win32' ? 'SIGTERM' : 'SIGKILL')
    clearTimeout(guard)
  })

  it('a default session on an exported key keeps that key for its title, with or without a stored one', async () => {
    const { mgr } = manager()
    mgr.verifyOneShotExecutable = () => FAKE_CLAUDE
    const exported = fakeKey('ambient')
    await withEnv({ ANTHROPIC_API_KEY: exported }, async () => {
      const id = mgr.createSession({ name: 'hello there', provider: 'claude-sdk' })
      assert.equal(mgr.getSession(id).agentConnection.entitlement.route, 'api', 'precondition: the host route is the API')
      await mgr._generateSemanticTitle(id, 'hello there', 'hello there')
      setStoredCredential('ANTHROPIC_API_KEY', STORED)
      await mgr._generateSemanticTitle(id, 'hello there', 'hello there')
    })
    const prompts = children().filter((c) => c.event === 'prompt')
    assert.deepEqual(prompts.map((c) => [c.piped, c.env.ANTHROPIC_API_KEY]), [[null, exported], [null, exported]])
  })

  it('a one-shot call on the key gives back the answer text', async () => {
    setStoredCredential('ANTHROPIC_API_KEY', STORED)
    assert.equal(await defaultRunOneShot({ prompt: 'p', storedApiKey: true, resolveExecutable: () => FAKE_CLAUDE }), 'ok')
  })

  it('a closed conversation remembers its connection, through a daemon restart too', async () => {
    setStoredCredential('ANTHROPIC_API_KEY', STORED)
    const conversation = '00000000-0000-4000-8000-0000000000AB'
    const { mgr } = manager('archive')
    const close = (connectionId) => {
      const id = mgr.createSession({ provider: 'claude-sdk', connectionId, resumeSessionId: conversation })
      mgr.recordUserInput(id, 'hello')
      mgr.destroySession(id)
    }
    const expected = { connectionId: API, provider: 'claude-sdk' }
    assert.equal(mgr.archivedConversationConnection(conversation), null)
    close(API)
    assert.deepEqual(mgr.archivedConversationConnection(conversation), expected, 'while the record is still being written')
    await mgr.whenArchiveIdle()
    assert.deepEqual(manager('archive').mgr.archivedConversationConnection(conversation.toLowerCase()), expected)
    const [row] = mgr.listArchivedSessions().sessions
    assert.ok(!('connectionId' in row) && !('conversationId' in row), 'the roster sent to clients is unchanged')
    // The newest record decides.
    await new Promise((resolve) => setTimeout(resolve, 5))
    close(undefined)
    await mgr.whenArchiveIdle()
    assert.equal(mgr.archivedConversationConnection(conversation), null)
  })

  it('a credentials file that cannot be parsed is reported without quoting it', () => {
    setStoredCredential('ANTHROPIC_API_KEY', STORED)
    const file = join(dir, 'chroxy', 'credentials.json')
    writeFileSync(file, `{"anthropicApiKey":"${STORED}", "other": undefined}`, { mode: 0o600 })
    const row = listProviders().find((p) => p.name === 'claude-sdk').connections[1]
    assert.equal(row.readiness.state, 'blocked')
    assert.ok(row.readiness.message.endsWith('unreadable or not valid JSON'), 'fixed text only')
    // Windows reports every file as 0666, so this reader refuses on the mode there
    // and never reaches the parser.
    if (process.platform !== 'win32') {
      assert.equal(readCredentialJsonField(file, 'anthropicApiKey').reason, `${file} unreadable or not valid JSON`)
    }
  })

  it('names the stored key when Anthropic rejects it', () => {
    const session = new SdkSession({ cwd: dir, connectionAuthRoute: 'api' })
    const payload = session._authRequiredPayload()
    assert.equal(payload.authCause, 'api_key')
    assert.ok(/credential store/.test(payload.message))
    session.destroy()
  })
})
