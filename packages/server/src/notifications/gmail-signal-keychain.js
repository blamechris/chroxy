import { execFile, spawnSync } from 'node:child_process'
import { promisify } from 'node:util'

export const GMAIL_SEND_SCOPE = 'https://www.googleapis.com/auth/gmail.send'
const SERVICE = 'com.chroxy.session-signal-gmail'
const ACCOUNT = 'sender'
const SECURITY = '/usr/bin/security'
const KEYCHAIN_TIMEOUT_MS = 7_000

export function gmailAccount(value) {
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9.]{0,62}@gmail\.com$/i.test(value)) return null
  return value.toLowerCase()
}

function credentialShape(value) {
  const account = gmailAccount(value?.account)
  if (!account || value.scope !== GMAIL_SEND_SCOPE ||
      typeof value.grantId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value.grantId) ||
      !/^[a-zA-Z0-9._-]{1,250}\.apps\.googleusercontent\.com$/.test(value.clientId ?? '') ||
      typeof value.clientSecret !== 'string' || !/^[\x21-\x7e]{1,512}$/.test(value.clientSecret) ||
      typeof value.refreshToken !== 'string' || !/^[\x21-\x7e]{1,2048}$/.test(value.refreshToken)) return null
  return {
    account, scope: GMAIL_SEND_SCOPE, grantId: value.grantId,
    clientId: value.clientId, clientSecret: value.clientSecret, refreshToken: value.refreshToken,
  }
}

export function gmailKeychainAvailable() {
  return process.platform === 'darwin' && process.env.CHROXY_DISABLE_KEYCHAIN !== '1'
}

export function createGmailSignalKeychain({
  available = gmailKeychainAvailable,
  runRead = promisify(execFile),
  runWrite = spawnSync,
} = {}) {
  async function read() {
    if (!available()) return null
    try {
      const { stdout } = await runRead(SECURITY, ['-q', 'find-generic-password', '-s', SERVICE, '-a', ACCOUNT, '-w'], {
        encoding: 'utf8', timeout: KEYCHAIN_TIMEOUT_MS, maxBuffer: 8192,
      })
      const encoded = stdout.trim()
      if (!/^[A-Za-z0-9_-]{1,4000}$/.test(encoded)) return null
      return credentialShape(JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')))
    } catch {
      // Child tooling can attach stdout/stderr to exceptions. Never surface it.
      return null
    }
  }

  async function store(value) {
    const credential = credentialShape(value)
    if (!available() || !credential) return false
    const encoded = Buffer.from(JSON.stringify(credential)).toString('base64url')
    // Apple's interactive parser has a 4096-byte line limit. Use a base64url
    // word over stdin, so secret bytes never reach argv or the shell grammar.
    const command = `add-generic-password -U -s ${SERVICE} -a ${ACCOUNT} -w ${encoded}\n`
    if (Buffer.byteLength(command) >= 4096) return false
    try {
      const result = runWrite(SECURITY, ['-q', '-i'], {
        input: command,
        stdio: ['pipe', 'ignore', 'ignore'],
        timeout: KEYCHAIN_TIMEOUT_MS,
      })
      // Interactive mode can exit zero on EOF after a failed command.
      return result.status === 0 && JSON.stringify(await read()) === JSON.stringify(credential)
    } catch {
      return false
    }
  }
  return { read, store }
}
