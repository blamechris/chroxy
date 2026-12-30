import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Command } from 'commander'
import { authorizeRelayGmail, registerRelayGmailCommand, requestGmailConsent } from '../src/cli/relay-gmail-cmd.js'
import { createGmailSignalKeychain, GMAIL_SEND_SCOPE } from '../src/notifications/gmail-signal-keychain.js'
import { createGmailSignalSender, GMAIL_SEND_INTERVAL_MS, sendGmailSignalTest } from '../src/notifications/gmail-session-signal.js'

const CREDENTIAL = {
  account: 'test.signal.relay.fixture@gmail.com',
  clientId: 'fixture-client.apps.googleusercontent.com',
  clientSecret: 'fixture-client-secret',
  refreshToken: 'fixture-refresh-token',
  scope: GMAIL_SEND_SCOPE,
  grantId: '9c0768b0-4cbd-42ee-96b2-0425d334e31b',
}
const ACCESS_TOKEN = 'fixture-access-token'
const RECIPIENT = 'claude+signals@example.invalid'
const EVENT = 'a'.repeat(64)
const SIGNAL = {
  sessionName: 'Test session', project: 'Sample project', state: 'needs-chris',
  time: '2026-01-01T12:30:00.000Z', folder: '/path/with/private-folder',
  message: 'private transcript', path: '/home/user/secret', command: 'private command',
}

function fixture(t, { replies = [200], scope = GMAIL_SEND_SCOPE } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'chroxy-gmail-signal-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  let now = GMAIL_SEND_INTERVAL_MS * 5
  const requests = []
  let replyIndex = 0
  let credential = CREDENTIAL
  let refreshDenied = false
  const options = {
    directory,
    gmailSender: CREDENTIAL.account,
    gmailRecipient: RECIPIENT,
    keychain: { read: async () => credential },
    now: () => now,
    fetchImpl: async (url, options) => {
      requests.push({ url, ...options })
      if (url === 'https://oauth2.googleapis.com/token') {
        const response = { access_token: ACCESS_TOKEN, token_type: 'Bearer', scope }
        return refreshDenied ? Response.json({}, { status: 401 }) : Response.json(response)
      }
      const status = replies[replyIndex++]
      if (status === 'timeout') throw new Error('private remote error')
      return Response.json(status === 200 ? { id: 'gmail-acceptance' } : {}, { status })
    },
  }
  const makeSender = () => createGmailSignalSender(options)
  const sends = () => requests.filter(request => request.url.startsWith('https://gmail.googleapis.com/'))
  return {
    directory, options, makeSender, requests, sends,
    advance: (duration = GMAIL_SEND_INTERVAL_MS) => { now += duration },
    setCredential: (value) => { credential = value },
    denyRefresh: () => { refreshDenied = true },
  }
}

test('one Gmail POST uses the configured sender and Claude recipient with only the five metadata fields', async (t) => {
  const f = fixture(t)
  const send = f.makeSender()
  assert.deepEqual(await send(EVENT, SIGNAL), { outcome: 'accepted' })
  const [refresh, request] = f.requests
  assert.equal(refresh.method, 'POST')
  assert.equal(refresh.redirect, 'error')
  assert.equal(refresh.body.get('grant_type'), 'refresh_token')
  assert.equal(refresh.body.get('refresh_token'), CREDENTIAL.refreshToken)
  assert.equal(request.url, 'https://gmail.googleapis.com/gmail/v1/users/test.signal.relay.fixture%40gmail.com/messages/send')
  assert.equal(request.method, 'POST')
  assert.equal(request.redirect, 'error')
  assert.equal(request.headers.Authorization, `Bearer ${ACCESS_TOKEN}`)
  const mime = Buffer.from(JSON.parse(request.body).raw, 'base64url').toString('utf8')
  const [headers, body] = mime.split('\r\n\r\n')
  assert.equal(headers.split('\r\n').slice(0, 3).join('\n'),
    'From: test.signal.relay.fixture@gmail.com\nTo: claude+signals@example.invalid\nSubject: [chroxy-relay] needs-chris')
  assert.ok(headers.includes(`Message-ID: <${EVENT}@chroxy.local>`))
  assert.deepEqual(JSON.parse(Buffer.from(body, 'base64').toString('utf8')), {
    sessionName: 'Test session', project: 'Sample project', eventType: 'needs-chris',
    time: SIGNAL.time, eventId: EVENT,
  })
  assert.deepEqual(await f.makeSender()(EVENT, SIGNAL), { outcome: 'previously-accepted' })
  assert.equal(f.sends().length, 1)
  assert.equal(readFileSync(join(f.directory, 'gmail', 'receipts', `${EVENT}.json`), 'utf8'), '{"outcome":"accepted"}\n')
})

test('mailbox-note Gmail message has its own subject and only note metadata', async (t) => {
  const f = fixture(t, { replies: [200, 200] })
  const signal = {
    ...SIGNAL, eventType: 'mailbox-note', noteId: 'codex-indy-1798611045385',
    sender: 'codex-indy', folder: 'claude-side-projects',
  }
  assert.equal((await f.makeSender()(EVENT, signal)).outcome, 'accepted')
  const mime = Buffer.from(JSON.parse(f.sends()[0].body).raw, 'base64url').toString('utf8')
  const [headers, body] = mime.split('\r\n\r\n')
  assert.ok(headers.includes('Subject: [chroxy-relay] mailbox-note'))
  assert.deepEqual(JSON.parse(Buffer.from(body, 'base64').toString('utf8')), {
    eventType: 'mailbox-note', noteId: signal.noteId, sender: signal.sender,
    folder: signal.folder, time: signal.time, eventId: EVENT,
  })
  assert.equal((await f.makeSender()('b'.repeat(64), SIGNAL)).outcome, 'rate-limited', 'note mail shares the session send slot')
  f.advance()
  assert.equal((await f.makeSender()('b'.repeat(64), SIGNAL)).outcome, 'accepted', 'note mail shares the session send slot')
})

test('mailbox-note builder rejects bad note IDs before any Gmail request', async (t) => {
  const f = fixture(t)
  for (const noteId of [undefined, 123, 'bad', '../codex-indy-1798611045385', 'codex-indy-1798611045385.json',
    '-1798611045385', `${'a'.repeat(65)}-1798611045385`, 'codex-indy-1798611045385\n']) {
    const result = await f.makeSender()(EVENT, { eventType: 'mailbox-note', noteId, time: SIGNAL.time })
    assert.equal(result.outcome, 'credential-unavailable')
  }
  assert.equal(f.requests.length, 0)
})

test('mailbox-note Gmail labels are sanitized with withheld fallbacks', async (t) => {
  const f = fixture(t)
  await f.makeSender()(EVENT, {
    eventType: 'mailbox-note', noteId: 'codex-indy-1798611045385',
    sender: 'unsafe\nlabel', folder: '/private/path', time: SIGNAL.time,
  })
  const mime = Buffer.from(JSON.parse(f.sends()[0].body).raw, 'base64url').toString('utf8')
  const metadata = JSON.parse(Buffer.from(mime.split('\r\n\r\n')[1], 'base64').toString('utf8'))
  assert.equal(metadata.sender, 'Sender withheld')
  assert.equal(metadata.folder, 'Folder withheld')
})

test('both addresses are required and an invalid recipient cannot reach the Keychain or Google', async (t) => {
  const f = fixture(t)
  for (const override of [
    { gmailSender: undefined }, { gmailRecipient: undefined }, { gmailSender: CREDENTIAL.account + '\n' },
    { gmailRecipient: 'claude@example.invalid\r\nBcc: other@example.invalid' },
    { gmailRecipient: RECIPIENT + '\n' }, { gmailRecipient: `${RECIPIENT},other@example.invalid` },
  ]) {
    const options = { ...f.options, ...override, keychain: { read: () => assert.fail('invalid route read the grant') } }
    assert.equal((await createGmailSignalSender(options)(EVENT, SIGNAL)).outcome, 'route-unavailable')
    assert.equal((await sendGmailSignalTest(options)).outcome, 'route-unavailable')
  }
  assert.equal(f.requests.length, 0)
})

test('a grant for a different mailbox cannot refresh or send for the configured sender', async (t) => {
  const f = fixture(t)
  f.setCredential({ ...CREDENTIAL, account: 'another.fixture@gmail.com' })
  assert.equal((await f.makeSender()(EVENT, SIGNAL)).outcome, 'credential-unavailable')
  assert.equal((await sendGmailSignalTest(f.options)).outcome, 'credential-unavailable')
  assert.equal(f.requests.length, 0)
})

test('the CLI reads both addresses from the selected config for consent and live test', async (t) => {
  const f = fixture(t)
  const configPath = join(f.directory, 'config.json')
  const route = { gmailSender: CREDENTIAL.account, gmailRecipient: RECIPIENT }
  writeFileSync(configPath, JSON.stringify({ notifications: { sessionSignals: route } }))
  const authorized = []
  const tested = []
  t.mock.method(console, 'log', () => {})
  const makeCli = () => {
    const program = new Command()
    registerRelayGmailCommand(program, {
      authorize: (sender) => {
        authorized.push(sender)
        return 'stored'
      },
      testSignal: (config) => {
        tested.push(config)
        return { outcome: 'accepted', eventId: EVENT }
      },
      keychainAvailable: () => true,
    })
    return program
  }
  const args = ['relay', 'gmail', '--config', configPath]
  await makeCli().parseAsync([...args, 'authorize'], { from: 'user' })
  await makeCli().parseAsync([...args, 'test'], { from: 'user' })
  assert.deepEqual(authorized, [CREDENTIAL.account])
  assert.equal(tested.length, 1)
  assert.equal(tested[0].gmailSender, route.gmailSender)
  assert.equal(tested[0].gmailRecipient, route.gmailRecipient)
})

test('the CLI does not report current acceptance after the configured recipient changes', async (t) => {
  const f = fixture(t)
  const configPath = join(f.directory, 'config.json')
  const setRecipient = (gmailRecipient) => writeFileSync(configPath, JSON.stringify({
    notifications: { sessionSignals: { gmailSender: CREDENTIAL.account, gmailRecipient } },
  }))
  setRecipient(RECIPIENT)
  const errors = []
  t.mock.method(console, 'log', () => assert.fail('reported acceptance for the old route'))
  t.mock.method(console, 'error', (message) => errors.push(message))
  const previousExitCode = process.exitCode
  t.after(() => { process.exitCode = previousExitCode })
  const program = new Command()
  registerRelayGmailCommand(program, {
    testSignal: () => {
      setRecipient('replacement@example.invalid')
      return { outcome: 'accepted', eventId: EVENT }
    },
    keychainAvailable: () => true,
  })
  await program.parseAsync(['relay', 'gmail', '--config', configPath, 'test'], { from: 'user' })
  assert.equal(process.exitCode, 1)
  assert.match(errors[0], /changed during the test/)
})

test('a broader OAuth grant fails closed before sending', async (t) => {
  const f = fixture(t, { scope: GMAIL_SEND_SCOPE + ' https://www.googleapis.com/auth/gmail.readonly' })
  assert.equal((await f.makeSender()(EVENT, SIGNAL)).outcome, 'credential-unavailable')
  assert.equal(f.requests.length, 1)
  assert.equal(f.sends().length, 0)
})

test('rate limit survives a restart and applies across sessions', async (t) => {
  const f = fixture(t, { replies: [200, 200] })
  assert.equal((await f.makeSender()(EVENT, SIGNAL)).outcome, 'accepted')
  const other = 'b'.repeat(64)
  assert.equal((await f.makeSender()(other, SIGNAL)).outcome, 'rate-limited')
  assert.equal(f.requests.length, 2, 'rate limiting also avoids refreshing the access token')
  f.advance()
  assert.equal((await f.makeSender()(other, SIGNAL)).outcome, 'accepted')
  assert.equal(f.sends().length, 2)
})

test('a definite rejection can retry, while ambiguous acceptance is retained across restart', async (t) => {
  const f = fixture(t, { replies: [429, 'timeout'] })
  assert.equal((await f.makeSender()(EVENT, SIGNAL)).outcome, 'rejected')
  f.advance()
  assert.equal((await f.makeSender()(EVENT, SIGNAL)).outcome, 'unconfirmed')
  f.advance()
  assert.equal((await f.makeSender()(EVENT, SIGNAL)).outcome, 'unconfirmed')
  assert.equal(f.sends().length, 2)
})

test('the fixed test uses one send per grant and checks the current grant before returning old acceptance', async (t) => {
  const f = fixture(t, { replies: [200, 200] })
  const first = await sendGmailSignalTest(f.options)
  assert.equal(first.outcome, 'accepted')
  const replay = await sendGmailSignalTest(f.options)
  assert.deepEqual(replay, { outcome: 'previously-accepted', eventId: first.eventId })
  assert.equal(f.sends().length, 1)

  f.setCredential({ ...CREDENTIAL, grantId: '07ff77ff-333d-4871-af56-1aa3d8487204' })
  f.advance()
  const second = await sendGmailSignalTest(f.options)
  assert.equal(second.outcome, 'accepted')
  assert.notEqual(second.eventId, first.eventId)

  f.denyRefresh()
  assert.equal((await sendGmailSignalTest(f.options)).outcome, 'credential-unavailable')
  assert.equal(f.sends().length, 2)
  const [request] = f.sends()
  const mime = Buffer.from(JSON.parse(request.body).raw, 'base64url').toString('utf8')
  assert.ok(mime.includes('Subject: [chroxy-relay] Test\r\n'))
})

test('a previous test receipt cannot confirm a changed Claude recipient', async (t) => {
  const f = fixture(t, { replies: [200, 200] })
  const first = await sendGmailSignalTest(f.options)
  f.advance()
  const newRoute = { ...f.options, gmailRecipient: CREDENTIAL.account }
  const second = await sendGmailSignalTest(newRoute)
  assert.equal(second.outcome, 'accepted')
  assert.notEqual(second.eventId, first.eventId)
  assert.equal((await sendGmailSignalTest(newRoute)).outcome, 'previously-accepted')
  assert.equal(f.sends().length, 2)
  const mime = Buffer.from(JSON.parse(f.sends()[1].body).raw, 'base64url').toString('utf8')
  assert.ok(mime.includes(`\r\nTo: ${CREDENTIAL.account}\r\n`), 'a sender can also be the explicitly configured recipient')
})

test('concurrent senders share a single persisted attempt slot', async (t) => {
  const f = fixture(t)
  const results = await Promise.all([f.makeSender()(EVENT, SIGNAL), f.makeSender()('b'.repeat(64), SIGNAL)])
  assert.deepEqual(results.map(r => r.outcome).sort(), ['accepted', 'rate-limited'])
  assert.equal(f.sends().length, 1)
})

test('a refresh that crosses a window boundary reserves the window used for the send', async (t) => {
  const f = fixture(t)
  f.advance(GMAIL_SEND_INTERVAL_MS - 1)
  const send = createGmailSignalSender({
    ...f.options,
    fetchImpl: (url, options) => {
      if (url === 'https://oauth2.googleapis.com/token') f.advance(1)
      return f.options.fetchImpl(url, options)
    },
  })
  assert.equal((await send(EVENT, SIGNAL)).outcome, 'accepted')
  assert.equal((await f.makeSender()('b'.repeat(64), SIGNAL)).outcome, 'rate-limited')
  assert.equal(f.sends().length, 1)
})

test('a blocker superseded during OAuth refresh does not use the Gmail send slot', async (t) => {
  const f = fixture(t)
  let current = true
  const send = createGmailSignalSender({
    ...f.options,
    fetchImpl: async (url, options) => {
      const response = await f.options.fetchImpl(url, options)
      if (url === 'https://oauth2.googleapis.com/token') current = false
      return response
    },
  })
  const blocked = { ...SIGNAL, state: 'blocked' }
  assert.deepEqual(await send(EVENT, blocked, { isCurrent: () => current }), { outcome: 'superseded' })
  assert.equal(f.sends().length, 0)
  assert.deepEqual(await f.makeSender()(EVENT, SIGNAL), { outcome: 'accepted' })
  assert.equal(f.sends().length, 1)
})

test('Keychain uses fixed arguments, secret stdin, and read-back verification', async () => {
  let encoded
  const keychain = createGmailSignalKeychain({
    available: () => true,
    runWrite: (binary, argv, options) => {
      assert.equal(binary, '/usr/bin/security')
      assert.deepEqual(argv, ['-q', '-i'])
      assert.deepEqual(options.stdio, ['pipe', 'ignore', 'ignore'])
      assert.ok(options.input.startsWith('add-generic-password -U -s com.chroxy.session-signal-gmail -a sender -w '))
      encoded = options.input.trim().split(' ').at(-1)
      return { status: 0 }
    },
    runRead: async (binary, argv) => {
      assert.equal(binary, '/usr/bin/security')
      assert.deepEqual(argv, ['-q', 'find-generic-password', '-s', 'com.chroxy.session-signal-gmail', '-a', 'sender', '-w'])
      return { stdout: encoded + '\n' }
    },
  })
  assert.equal(await keychain.store(CREDENTIAL), true)
  assert.deepEqual(await keychain.read(), CREDENTIAL)
  const failed = createGmailSignalKeychain({
    available: () => true, runWrite: () => ({ status: 0 }), runRead: async () => { throw new Error('private') },
  })
  assert.equal(await failed.store(CREDENTIAL), false)
})

test('desktop OAuth accepts a matching loopback callback and requests only send with PKCE', async () => {
  let challenge
  const grant = await requestGmailConsent({
    account: CREDENTIAL.account,
    clientId: CREDENTIAL.clientId,
    timeoutMs: 8000,
    openBrowser: async (input) => {
      const consent = new URL(input)
      assert.equal(consent.origin, 'https://accounts.google.com')
      assert.equal(consent.searchParams.get('scope'), GMAIL_SEND_SCOPE)
      assert.equal(consent.searchParams.get('access_type'), 'offline')
      assert.equal(consent.searchParams.get('login_hint'), CREDENTIAL.account)
      assert.equal(consent.searchParams.get('code_challenge_method'), 'S256')
      assert.equal(consent.searchParams.has('client_secret'), false)
      challenge = consent.searchParams.get('code_challenge')
      const callback = new URL(consent.searchParams.get('redirect_uri'))
      assert.equal(callback.hostname, '127.0.0.1')
      callback.search = new URLSearchParams({ state: 'mismatched', code: 'invalid' })
      const bad = await fetch(callback)
      assert.equal(bad.status, 404)
      await bad.text()
      callback.search = new URLSearchParams({ state: consent.searchParams.get('state'), code: 'test-code' })
      const good = await fetch(callback)
      assert.equal(good.status, 200)
      assert.equal(good.headers.get('Cache-Control'), 'no-store')
      assert.equal((await good.text()).includes('test-code'), false)
    },
  })
  assert.equal(grant.code, 'test-code')
  assert.equal(createHash('sha256').update(grant.verifier).digest('base64url'), challenge)
})

test('authorization stores only a send-only refresh grant after consent', async () => {
  const values = [CREDENTIAL.clientId, CREDENTIAL.clientSecret]
  const stored = []
  const deps = {
    available: () => true,
    isTerminal: true,
    prompt: async () => values.shift(),
    consent: async () => ({ code: 'test-code', verifier: 'test-verifier', redirectUri: 'http://127.0.0.1:1/oauth2/callback' }),
    exchange: async (fields) => {
      assert.equal(fields.code_verifier, 'test-verifier')
      return { scope: GMAIL_SEND_SCOPE, refresh_token: CREDENTIAL.refreshToken, access_token: ACCESS_TOKEN }
    },
    keychain: { store: async (credential) => { stored.push(credential); return true } },
  }
  assert.equal(await authorizeRelayGmail(CREDENTIAL.account, deps), 'stored')
  assert.equal(stored.length, 1)
  const { grantId, ...rest } = stored[0]
  assert.ok(/^[a-f0-9-]{36}$/.test(grantId), 'authorization generates a grant identity')
  assert.deepEqual(rest, Object.fromEntries(Object.entries(CREDENTIAL).filter(([key]) => key !== 'grantId')))
  values.push(CREDENTIAL.clientId, CREDENTIAL.clientSecret)
  assert.equal(await authorizeRelayGmail(CREDENTIAL.account, {
    ...deps, exchange: async () => ({ scope: 'https://mail.google.com/', refresh_token: CREDENTIAL.refreshToken }),
  }), 'grant-incomplete')
  assert.equal(stored.length, 1)
})

test('replacing a grant during prior acceptance refresh requires a new verification', async (t) => {
  const f = fixture(t)
  assert.equal((await sendGmailSignalTest(f.options)).outcome, 'accepted')
  const result = await sendGmailSignalTest({
    ...f.options,
    fetchImpl: async (url, request) => {
      const response = await f.options.fetchImpl(url, request)
      f.setCredential({ ...CREDENTIAL, grantId: 'b6fa259d-a909-447b-b22d-41439214a126' })
      return response
    },
  })
  assert.equal(result.outcome, 'grant-changed')
  assert.equal(f.sends().length, 1)
})

test('removing a grant during the first test POST prevents reporting current acceptance', async (t) => {
  const f = fixture(t)
  const result = await sendGmailSignalTest({
    ...f.options,
    fetchImpl: async (url, request) => {
      const response = await f.options.fetchImpl(url, request)
      if (url.startsWith('https://gmail.googleapis.com/')) f.setCredential(null)
      return response
    },
  })
  assert.equal(result.outcome, 'grant-changed')
  assert.equal(f.sends().length, 1)
})
