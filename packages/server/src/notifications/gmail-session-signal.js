import { createHash } from 'node:crypto'
import { readdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { readBoundedJson, writeFileAtomic } from '../utils/small-file.js'
import { createGmailSignalKeychain, GMAIL_SEND_SCOPE } from './gmail-signal-keychain.js'
import { privateSignalDirectory, publishSignalFile, signalLabel } from './session-signal-files.js'
import { MAILBOX_NOTE_ID, resolveGmailSignalRoute } from './session-signals-config.js'

const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token'
const GMAIL_API_ROOT = 'https://gmail.googleapis.com/gmail/v1/users/'
const REQUEST_TIMEOUT_MS = 12_000
export const GMAIL_SEND_INTERVAL_MS = 10 * 60_000
export const GMAIL_SUBJECT_PREFIX = '[chroxy-relay]'
const EVENT_ID = /^[a-f0-9]{64}$/
const STATES = new Set(['finished', 'blocked', 'needs-chris'])

export async function exchangeGmailToken(fields, fetchImpl = fetch) {
  try {
    const response = await fetchImpl(GOOGLE_TOKEN_URL, {
      method: 'POST', body: new URLSearchParams(fields), redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    if (response.status === 200) {
      const token = await response.json()
      if (token.scope === GMAIL_SEND_SCOPE && token.token_type === 'Bearer' &&
          typeof token.access_token === 'string' && /^[\x21-\x7e]{1,8192}$/.test(token.access_token)) return token
    } else {
      await response.body?.cancel()
    }
  } catch {
    // Errors from fetch or JSON parsing can contain headers, bodies or URLs.
  }
  return null
}

function refreshGmailToken(credential, fetchImpl) {
  return exchangeGmailToken({
    grant_type: 'refresh_token', client_id: credential.clientId,
    client_secret: credential.clientSecret, refresh_token: credential.refreshToken,
  }, fetchImpl)
}

function gmailSignalMessage({ sender, recipient }, eventId, signal, test) {
  const mailboxNote = signal?.eventType === 'mailbox-note'
  if (!EVENT_ID.test(eventId) || (!mailboxNote && !STATES.has(signal?.state)) ||
      (mailboxNote && (typeof signal.noteId !== 'string' || !MAILBOX_NOTE_ID.test(signal.noteId))) ||
      typeof signal.time !== 'string' || !Number.isFinite(Date.parse(signal.time))) return null
  const time = new Date(signal.time)
  const metadata = mailboxNote ? {
    eventType: 'mailbox-note',
    noteId: signal.noteId,
    sender: signalLabel(signal.sender, 'Sender withheld'),
    folder: signalLabel(signal.folder, 'Folder withheld'),
    time: time.toISOString(),
    eventId,
  } : {
    sessionName: signalLabel(signal.sessionName, 'Session withheld'),
    project: signalLabel(signal.project, 'Project withheld'),
    eventType: signal.state,
    time: time.toISOString(),
    eventId,
  }
  const body = Buffer.from(JSON.stringify(metadata, null, 2) + '\n').toString('base64').match(/.{1,76}/g).join('\r\n')
  const subject = test ? 'Test' : mailboxNote ? 'mailbox-note' : signal.state
  const message = [
    `From: ${sender}`,
    `To: ${recipient}`,
    `Subject: ${GMAIL_SUBJECT_PREFIX} ${subject}`,
    `Date: ${time.toUTCString()}`,
    `Message-ID: <${eventId}@chroxy.local>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    body,
    '',
  ].join('\r\n')
  return Buffer.from(message).toString('base64url')
}

export function createGmailSignalSender({
  directory, gmailSender, gmailRecipient, keychain = createGmailSignalKeychain(), fetchImpl = fetch, now = Date.now,
}) {
  const route = resolveGmailSignalRoute({ gmailSender, gmailRecipient })
  const stateDir = join(directory, 'gmail')
  const slots = join(stateDir, 'slots')
  const receipts = join(stateDir, 'receipts')
  let authRetryAt = 0

  return async function sendSignal(eventId, signal, { test = false, isCurrent } = {}) {
    if (typeof eventId !== 'string' || !EVENT_ID.test(eventId)) throw new Error('Invalid signal event ID')
    if (!route) return { outcome: 'route-unavailable' }
    for (const path of [directory, stateDir, slots, receipts]) privateSignalDirectory(path)
    const receipt = join(receipts, `${eventId}.json`)
    const prior = readBoundedJson(receipt)
    if (prior.state === 'ok' && prior.value.outcome === 'accepted') return { outcome: 'previously-accepted' }
    if (prior.state !== 'none') return { outcome: 'unconfirmed' }

    const startedAt = now()
    const window = Math.floor(startedAt / GMAIL_SEND_INTERVAL_MS)
    const slot = join(slots, `${window}.json`)
    const nextWindow = (window + 1) * GMAIL_SEND_INTERVAL_MS
    const reserved = readBoundedJson(slot)
    if (reserved.state !== 'none') return { outcome: 'rate-limited', retryAt: nextWindow }
    if (startedAt < authRetryAt) return { outcome: 'credential-unavailable', retryAt: authRetryAt }

    const credential = await keychain.read()
    const raw = gmailSignalMessage(route, eventId, signal, test)
    const token = credential?.account === route.sender && raw && await refreshGmailToken(credential, fetchImpl)
    // A session can recover while the refresh is in flight. Check before
    // claiming the send slot or making any Gmail request.
    const sendStartedAt = now()
    if (isCurrent && !isCurrent(sendStartedAt)) return { outcome: 'superseded' }
    if (!token) {
      authRetryAt = now() + GMAIL_SEND_INTERVAL_MS
      return { outcome: 'credential-unavailable', retryAt: authRetryAt }
    }

    // Reserve immediately before the request, even if refreshing crossed a
    // window boundary. Persist claims so overlap and restart share the cap.
    const sendWindow = Math.floor(sendStartedAt / GMAIL_SEND_INTERVAL_MS)
    const retryAt = (sendWindow + 1) * GMAIL_SEND_INTERVAL_MS
    if (!publishSignalFile(join(slots, `${sendWindow}.json`), {})) return { outcome: 'rate-limited', retryAt }
    for (const file of readdirSync(slots)) {
      if (/^[0-9]+\.json$/.test(file) && Number.parseInt(file, 10) < sendWindow - 1) {
        try { unlinkSync(join(slots, file)) } catch (err) { if (err.code !== 'ENOENT') throw err }
      }
    }
    if (!publishSignalFile(receipt, { outcome: 'attempting' })) return { outcome: 'unconfirmed' }

    // Gmail offers no send idempotency key. A timeout, 5xx or crash can land
    // after acceptance, so retain that claim for the operator to reconcile.
    try {
      const response = await fetchImpl(`${GMAIL_API_ROOT}${encodeURIComponent(route.sender)}/messages/send`, {
        method: 'POST', redirect: 'error',
        headers: { Authorization: `Bearer ${token.access_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ raw }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
      if (response.status === 200) {
        const message = await response.json()
        if (typeof message.id === 'string' && message.id) {
          writeFileAtomic(receipt, '{"outcome":"accepted"}\n', { flush: true })
          return { outcome: 'accepted' }
        }
      } else {
        await response.body?.cancel()
        if ([400, 401, 403, 404, 429].includes(response.status)) {
          unlinkSync(receipt)
          return { outcome: 'rejected', retryAt }
        }
      }
    } catch {
      // Leave the claim, and never log the transport exception or response.
    }
    return { outcome: 'unconfirmed' }
  }
}

/** One accepted test per Keychain grant and configured route. A receipt for
 * another grant or recipient cannot confirm the current sender and recipient.
 */
export async function sendGmailSignalTest({
  directory, gmailSender, gmailRecipient, keychain = createGmailSignalKeychain(), fetchImpl = fetch, now = Date.now,
}) {
  const route = resolveGmailSignalRoute({ gmailSender, gmailRecipient })
  if (!route) return { outcome: 'route-unavailable' }
  const credential = await keychain.read()
  if (credential?.account !== route.sender) return { outcome: 'credential-unavailable' }
  const eventId = createHash('sha256').update(JSON.stringify(['chroxy-gmail-test', credential.grantId, route])).digest('hex')
  const sendSignal = createGmailSignalSender({ directory, gmailSender, gmailRecipient,
    keychain: { read: () => credential }, fetchImpl, now })
  const result = await sendSignal(eventId, {
    sessionName: 'Chroxy relay test', project: 'Chroxy', state: 'finished', time: new Date(now()).toISOString(),
  }, { test: true })
  if (result.outcome === 'previously-accepted' && !await refreshGmailToken(credential, fetchImpl)) {
    return { outcome: 'credential-unavailable', eventId }
  }
  if (['accepted', 'previously-accepted'].includes(result.outcome)) {
    const current = await keychain.read()
    if (current?.grantId !== credential.grantId) return { outcome: 'grant-changed', eventId }
  }
  return { ...result, eventId }
}
