import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createInterface } from 'node:readline/promises'
import { Writable } from 'node:stream'
import { promisify } from 'node:util'
import { configPath } from '../config-dir.js'
import { createGmailSignalKeychain, GMAIL_SEND_SCOPE, gmailAccount, gmailKeychainAvailable } from '../notifications/gmail-signal-keychain.js'
import { createGmailSignalSender, exchangeGmailToken, GMAIL_TEST_EVENT } from '../notifications/gmail-session-signal.js'

const CONSENT_URL = 'https://accounts.google.com/o/oauth2/v2/auth'
const CALLBACK = '/oauth2/callback'
const LISTEN_TIMEOUT_MS = 180_000

async function readHidden(prompt) {
  const input = process.stdin
  const terminal = createInterface({
    input, output: new Writable({ write(_data, _encoding, done) { done() } }),
    terminal: true, historySize: 0,
  })
  const controller = new AbortController()
  terminal.once('close', () => controller.abort())
  terminal.once('SIGINT', () => controller.abort())
  try {
    process.stdout.write(prompt + ' ')
    return (await terminal.question('', { signal: controller.signal })).trim()
  } finally {
    terminal.close()
    process.stdout.write('\n')
  }
}

export async function requestGmailConsent({
  account, clientId,
  openBrowser = (url) => promisify(execFile)('/usr/bin/open', [url], { timeout: 8_000 }),
  timeoutMs = LISTEN_TIMEOUT_MS,
}) {
  const verifier = randomBytes(32).toString('base64url')
  const state = randomBytes(32).toString('base64url')
  let redirectUri
  let accepted = false
  let finish
  const returnedCode = new Promise(resolve => { finish = resolve })

  const server = createServer({ maxHeaderSize: 8192, requestTimeout: 5_000, headersTimeout: 5_000 }, (req, res) => {
    const base = redirectUri && new URL(redirectUri)
    const target = base && req.url?.startsWith('/') && URL.canParse(req.url, base) && new URL(req.url, base)
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('Content-Type', 'text/plain; charset=utf-8')
    if (req.method !== 'GET' || !target || req.headers.host !== base.host || target.origin !== base.origin ||
        target.pathname !== CALLBACK || target.searchParams.get('state') !== state || accepted) {
      res.writeHead(404).end('No matching authorization request.')
      return
    }
    const code = target.searchParams.get('code')
    if (!code && !target.searchParams.has('error')) {
      res.writeHead(400).end('Missing authorization result.')
      return
    }
    accepted = true
    res.end('Authorization response received. Return to Terminal for the result.', () => finish(code))
  })

  let timer
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    redirectUri = `http://127.0.0.1:${server.address().port}${CALLBACK}`
    const url = new URL(CONSENT_URL)
    url.search = new URLSearchParams({
      client_id: clientId, redirect_uri: redirectUri, response_type: 'code',
      scope: GMAIL_SEND_SCOPE, access_type: 'offline', prompt: 'consent', login_hint: account,
      state, code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
    }).toString()
    timer = setTimeout(() => finish(null), timeoutMs)
    await openBrowser(url.href)
    const code = await returnedCode
    return code ? { code, verifier, redirectUri } : null
  } finally {
    clearTimeout(timer)
    server.close()
    server.closeAllConnections()
  }
}

export async function authorizeRelayGmail(account, {
  available = gmailKeychainAvailable,
  isTerminal = process.stdin.isTTY && process.stdout.isTTY,
  prompt = readHidden,
  consent = requestGmailConsent,
  exchange = exchangeGmailToken,
  keychain = createGmailSignalKeychain(),
} = {}) {
  const selected = gmailAccount(account)
  if (!available() || !isTerminal || !selected) return 'prerequisite'
  const clientId = await prompt('Google Cloud Desktop client ID')
  const clientSecret = await prompt('Google Cloud Desktop client secret (hidden)')
  if (!/^[a-zA-Z0-9._-]{1,250}\.apps\.googleusercontent\.com$/.test(clientId) ||
      !/^[\x21-\x7e]{1,512}$/.test(clientSecret)) return 'invalid-client'

  const grant = await consent({ account: selected, clientId })
  if (!grant) return 'consent-incomplete'
  const token = await exchange({
    grant_type: 'authorization_code', client_id: clientId, client_secret: clientSecret,
    code: grant.code, code_verifier: grant.verifier, redirect_uri: grant.redirectUri,
  })
  if (token?.scope !== GMAIL_SEND_SCOPE || !token.refresh_token) return 'grant-incomplete'
  return await keychain.store({
    account: selected, clientId, clientSecret, refreshToken: token.refresh_token, scope: GMAIL_SEND_SCOPE,
  }) ? 'stored' : 'keychain-failed'
}

const authorizationMessages = {
  prerequisite: 'Use an interactive macOS Terminal with Keychain available and the Gmail address to authorize.',
  'invalid-client': 'Enter the client ID and secret from a Google Cloud Desktop OAuth client.',
  'consent-incomplete': 'Gmail authorization expired or consent was declined.',
  'grant-incomplete': 'Google did not return an offline send-only Gmail grant.',
  'keychain-failed': 'The send-only grant could not be verified in macOS Keychain.',
  stored: 'Verified the send-only Gmail grant in macOS Keychain.',
}

export function registerRelayGmailCommand(program) {
  const gmail = program.command('relay').description('Manage session signal delivery')
    .command('gmail').description('Manage the send-only Gmail relay transport')
  gmail.command('authorize <gmail-address>')
    .description('Open Google consent and store the send-only grant in macOS Keychain')
    .action(async (address) => {
      try {
        const result = await authorizeRelayGmail(address)
        console.log(authorizationMessages[result])
        if (result !== 'stored') process.exitCode = 1
      } catch {
        console.error('Gmail authorization could not be completed.')
        process.exitCode = 1
      }
    })
  gmail.command('test').description('Request acceptance of one fixed test message')
    .action(async () => {
      try {
        if (!gmailKeychainAvailable()) throw new Error('Keychain unavailable')
        const send = createGmailSignalSender({ directory: configPath('session-signals') })
        const result = await send(GMAIL_TEST_EVENT, {
          sessionName: 'Chroxy relay test', project: 'Chroxy', state: 'finished', time: new Date().toISOString(),
        })
        if (result.outcome === 'accepted' || result.outcome === 'previously-accepted') {
          console.log(result.outcome === 'accepted' ? 'Gmail accepted the test message.' : 'Gmail previously accepted the test message.')
          return
        }
        console.error(`Gmail test outcome: ${result.outcome}.`)
      } catch {
        console.error('Gmail test acceptance could not be confirmed.')
      }
      process.exitCode = 1
    })
}
