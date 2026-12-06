/**
 * ExpoPushSink — Expo Push API delivery channel (#5413 Phase 1).
 *
 * Extracted from push.js: everything Expo-specific lives here — the push
 * token registry (with disk persistence and owner ref-counting), token
 * format validation, the HTTPS POST to exp.host with timeout/backoff
 * retry, ticket-based pruning of invalid tokens, and the iOS Live
 * Activity token path.
 *
 * Sink-agnostic gating (category prefs, quiet hours, rate limits) stays
 * upstream in PushManager; the one per-DEVICE concern — "is this category
 * muted on this specific phone?" — is evaluated here per token via the
 * `context` evaluators the pipeline passes to send() (see sink.js for the
 * contract).
 *
 * No Expo account or additional infrastructure required — uses the free
 * Expo Push Service (HTTPS POST to exp.host).
 */

import { readFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { writeFileRestricted } from '../platform.js'
import { createLogger } from '../logger.js'
import { metrics } from '../metrics.js'
import { sleep, backoffDelay } from '../utils/sleep.js'
import { NotificationSink } from './sink.js'

const log = createLogger('push')

const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send'

// Fetch timeout and retry configuration
const FETCH_TIMEOUT_MS = 10_000
const MAX_RETRIES = 3
const BACKOFF_BASE_MS = 1_000

/**
 * Fetch with timeout and exponential backoff retry.
 * Retries on 5xx responses and timeout/network errors.
 * Does NOT retry on 4xx client errors.
 */
async function fetchWithRetry(url, options) {
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)

    try {
      const res = await fetch(url, { ...options, signal: controller.signal })
      clearTimeout(timer)

      if (res.ok || (res.status >= 400 && res.status < 500)) {
        return res
      }

      // 5xx — retry if attempts remain
      if (attempt < MAX_RETRIES) {
        const delay = backoffDelay(attempt, BACKOFF_BASE_MS)
        log.warn(`Expo API returned ${res.status}, retrying in ${delay}ms (attempt ${attempt}/${MAX_RETRIES})`)
        await sleep(delay)
        continue
      }

      return res
    } catch (err) {
      clearTimeout(timer)

      if (attempt < MAX_RETRIES) {
        const delay = backoffDelay(attempt, BACKOFF_BASE_MS)
        log.warn(`Fetch failed (${err.name}: ${err.message}), retrying in ${delay}ms (attempt ${attempt}/${MAX_RETRIES})`)
        await sleep(delay)
        continue
      }

      throw err
    }
  }
}

// Exported for testing (re-exported from push.js for existing importers)
export { fetchWithRetry, FETCH_TIMEOUT_MS, MAX_RETRIES, BACKOFF_BASE_MS }

// The owner recorded for a registration restored from disk (see _loadFromDisk).
const RESTORED_OWNER = Symbol('restored-registration')

// #9530: a durable owner is a stored credential, not a connection: `pair:<id>`
// for a paired device's session token, `primary:<digest>` for the primary token.
// Only these keys may be written to (or read back from) disk.
const DURABLE_OWNER_RE = /^(pair|primary):[0-9a-f]{16}$/

export class ExpoPushSink extends NotificationSink {
  constructor({ storagePath } = {}) {
    super({ name: 'expo-push' })
    this._storagePath = storagePath || null
    this.tokens = new Set()
    this._liveActivityTokens = new Set()
    // Owner tracking for session-binding + prune-on-disconnect (audit
    // blocker 6). `_tokenOwners` maps token -> Set<ownerId> so that when
    // a client disconnects we can decrement its ownership and only
    // actually prune the token from `this.tokens` when the last owner
    // goes away. Without ref-counting, two connections registering the
    // same token would cause the first disconnect to strip the token
    // even though the second connection is still active (found by Copilot
    // review on PR #2806). Owner IDs are client connection IDs in
    // production; tests can use any unique string.
    this._tokenOwners = new Map()
    // Session scope of a registration: token -> Map<ownerId, sessionId> for the
    // owners that registered it on behalf of ONE session (a session-scoped
    // connection). An owner absent from the inner map registered it unscoped.
    // See `_sessionsFor`.
    this._ownerSessions = new Map()
    // #9530: owners that are stored credentials rather than connections. A
    // registration they hold outlives the connection that made it (a suspended
    // phone keeps getting pushes) and is written to disk, and it ends only when
    // the credential does (releaseOwner / pruneDurableOwners).
    this._durableOwners = new Set()
    this._loadFromDisk()
  }

  /** Load tokens from disk if storagePath is set */
  _loadFromDisk() {
    if (!this._storagePath) return
    try {
      const data = JSON.parse(readFileSync(this._storagePath, 'utf-8'))
      // Support legacy format (plain array) and new format (object with keys)
      const pushTokens = Array.isArray(data) ? data : (data.tokens || [])
      const laTokens = Array.isArray(data) ? [] : (data.liveActivityTokens || [])
      // #9530: registrations held by a stored credential, restored with that
      // owner (and scope) so revoking the credential can still release them.
      // Malformed entries are skipped, never trusted.
      const durable = Array.isArray(data?.durable) ? data.durable : []
      const durablyOwned = new Set()
      for (const entry of durable) {
        const token = entry?.token
        const owner = entry?.owner
        const sessionId = entry?.sessionId ?? null
        if (typeof token !== 'string' || !ExpoPushSink.isValidPushTokenFormat(token)) continue
        if (typeof owner !== 'string' || !DURABLE_OWNER_RE.test(owner)) continue
        if (sessionId !== null && (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > 256)) continue
        this.tokens.add(token)
        this._durableOwners.add(owner)
        let owners = this._tokenOwners.get(token)
        if (!owners) {
          owners = new Set()
          this._tokenOwners.set(token, owners)
        }
        owners.add(owner)
        durablyOwned.add(token)
        if (sessionId !== null) {
          let scoped = this._ownerSessions.get(token)
          if (!scoped) {
            scoped = new Map()
            this._ownerSessions.set(token, scoped)
          }
          scoped.set(owner, sessionId)
        }
      }
      for (const token of pushTokens) {
        if (typeof token === 'string' && token.length > 0) {
          this.tokens.add(token)
          // A token a stored credential holds lasts as long as that credential and
          // keeps that credential's scope. Whatever unscoped connection also held
          // it when the file was written is gone now, so it must not come back as
          // a permanent unscoped owner (#9530).
          if (durablyOwned.has(token)) continue
          // A destination restored from disk was registered unscoped, by the host.
          // Record that as an owner so a session-scoped registration of the same
          // token can neither narrow it nor remove it when that connection leaves.
          let owners = this._tokenOwners.get(token)
          if (!owners) {
            owners = new Set()
            this._tokenOwners.set(token, owners)
          }
          owners.add(RESTORED_OWNER)
        }
      }
      for (const token of laTokens) {
        if (typeof token === 'string' && token.length > 0) {
          this._liveActivityTokens.add(token)
        }
      }
    } catch {
      // File missing or corrupt — start with empty set
    }
  }

  /** Persist current tokens to disk if storagePath is set */
  _persistToDisk() {
    if (!this._storagePath) return
    try {
      mkdirSync(dirname(this._storagePath), { recursive: true })
      writeFileRestricted(this._storagePath, JSON.stringify({
        // A session-scoped registration lasts as long as its connection (it is
        // released when that connection goes), so it is never written down:
        // restored from disk it would come back without its scope.
        tokens: [...this.tokens].filter((t) => this._sessionsFor(t) === null),
        liveActivityTokens: [...this._liveActivityTokens],
        // #9530: each registration held by a stored credential, with its scope,
        // so it survives a restart and can still be released by that credential.
        durable: this._durableEntries(),
      }))
    } catch (err) {
      log.error(`Failed to persist tokens: ${err.message}`)
    }
  }

  /** #9530: the (token, durable owner, scope) triples to persist. */
  _durableEntries() {
    const out = []
    for (const [token, owners] of this._tokenOwners) {
      for (const owner of owners) {
        if (typeof owner !== 'string' || !this._durableOwners.has(owner)) continue
        const sessionId = this._ownerSessions.get(token)?.get(owner) ?? null
        out.push({ token, owner, sessionId })
      }
    }
    return out
  }

  /**
   * Register a push token from a client.
   *
   * Accepts Expo push tokens (`ExponentPushToken[...]`) and FCM tokens
   * (Firebase Cloud Messaging for Android) — both work with the Expo
   * Push API. Rejects obviously-malformed values.
   *
   * Per the 2026-04-11 production readiness audit (blocker 6), the old
   * implementation accepted ANY non-empty string, which let an
   * authenticated attacker register their own `ExponentPushToken[attacker]`
   * and intercept every future permission-prompt push notification. This
   * method now validates the format and (via the caller) binds each
   * registered token to an owner: the connection that registered it, so the
   * token is pruned on disconnect, or (#9530, `durable`) the stored credential
   * it was registered with, so it lasts exactly as long as that credential.
   */
  registerToken(token, ownerId = null, { sessionId = null, durable = false } = {}) {
    // A registration made on behalf of one session (`sessionId`) needs an owner:
    // its scope is tracked per owner and ends with it. Without one there would be
    // nothing to release it, and it would outlive the connection unscoped.
    if (sessionId != null && ownerId == null) {
      log.warn('Rejected session-scoped push credential without an owner')
      return false
    }
    // #9530: a durable owner must be a credential key, which is what gets written
    // to disk; anything else would persist a connection id.
    if (durable && (typeof ownerId !== 'string' || !DURABLE_OWNER_RE.test(ownerId))) {
      log.warn('Rejected durable push registration without a credential owner')
      return false
    }
    if (typeof token !== 'string' || token.length === 0) {
      log.warn(`Rejected invalid push credential: ${String(token).slice(0, 40)}`)
      return false
    }
    if (!ExpoPushSink.isValidPushTokenFormat(token)) {
      log.warn(`Rejected malformed push credential (unrecognized format): ${token.slice(0, 40)}`)
      return false
    }
    const isNew = !this.tokens.has(token)
    if (isNew) this.tokens.add(token)
    // An unscoped owner joining a token that only scoped owners held makes it
    // unscoped, which is what the persisted set is keyed on.
    const widens = sessionId == null && this._ownerSessions.has(token)
    // #9530: a new durable claim (or a changed scope on one) changes what is on disk.
    const priorScope = ownerId != null ? (this._ownerSessions.get(token)?.get(ownerId) ?? null) : null
    const durableChange = durable && (!this._tokenOwners.get(token)?.has(ownerId) || priorScope !== (sessionId ?? null))
    if (durable) this._durableOwners.add(ownerId)
    // Track ownership for ref-counted prune-on-disconnect (2026-04-11
    // audit blocker 6 + Copilot review on PR #2806). Multiple clients
    // may register the same token (reconnect race, multi-device); the
    // token is only pruned when the last owner disconnects.
    if (ownerId != null) {
      let owners = this._tokenOwners.get(token)
      if (!owners) {
        owners = new Set()
        this._tokenOwners.set(token, owners)
      }
      owners.add(ownerId)
      let scoped = this._ownerSessions.get(token)
      if (sessionId != null) {
        if (!scoped) {
          scoped = new Map()
          this._ownerSessions.set(token, scoped)
        }
        scoped.set(ownerId, sessionId)
      } else if (scoped) {
        scoped.delete(ownerId)
        if (scoped.size === 0) this._ownerSessions.delete(token)
      }
    }
    // After the owner and scope bookkeeping above: what is written to disk
    // depends on it (a session-scoped registration is never persisted).
    if (isNew || widens || durableChange) this._persistToDisk()
    log.info(`Registered push credential ${token.slice(0, 30)}...`)
    return true
  }

  /**
   * The sessions a registered token may receive notifications for, or null when
   * it may receive all of them.
   *
   * A token is limited only when EVERY owner holding it registered it for a
   * session; one unscoped owner (the host's own device) makes it unscoped, and a
   * token with no recorded owner (restored from disk) is unscoped. So a
   * session-scoped connection can narrow what it receives but can never widen the
   * delivery of a token someone else registered.
   * @param {string} token
   * @returns {Set<string>|null}
   */
  _sessionsFor(token) {
    const scoped = this._ownerSessions.get(token)
    if (!scoped || scoped.size === 0) return null
    const owners = this._tokenOwners.get(token)
    if (!owners || owners.size === 0) return null
    const sessions = new Set()
    for (const owner of owners) {
      const sid = scoped.get(owner)
      if (sid === undefined) return null
      sessions.add(sid)
    }
    return sessions
  }

  /**
   * Release one owner's claim on a token. If the last owner goes away,
   * the token is removed from the registry entirely. Returns true if
   * the token was actually pruned (last owner), false if it's still
   * held by someone else.
   *
   * Used by WsServer._handleClientDeparture to prune on disconnect
   * without breaking legitimate multi-connection scenarios.
   */
  releaseTokenOwner(token, ownerId) {
    const owners = this._tokenOwners.get(token)
    if (!owners) {
      // No owner tracking — legacy / test path. Remove unconditionally.
      return this.removeToken(token)
    }
    owners.delete(ownerId)
    const scoped = this._ownerSessions.get(token)
    if (scoped) {
      scoped.delete(ownerId)
      if (scoped.size === 0) this._ownerSessions.delete(token)
    }
    if (owners.size === 0) {
      this._tokenOwners.delete(token)
      return this.removeToken(token)
    }
    // What is on disk depends on who still holds the token: a scoped claim leaving
    // may make it unscoped, a durable claim is on disk itself, and an unscoped
    // claim leaving may leave only scoped ones, which must not come back from disk
    // as unscoped (#9530). Persist whenever a claim ends and the token remains.
    this._persistToDisk()
    return false
  }

  /**
   * #9530: end every registration a stored credential holds — the credential was
   * revoked, expired or replaced. Returns the number of tokens pruned outright.
   * @param {string} ownerId
   * @returns {number}
   */
  releaseOwner(ownerId) {
    let pruned = 0
    for (const [token, owners] of [...this._tokenOwners]) {
      if (owners.has(ownerId) && this.releaseTokenOwner(token, ownerId)) pruned++
    }
    this._durableOwners.delete(ownerId)
    return pruned
  }

  /** #9530: whether any registration is held by a stored credential. */
  hasDurableOwners() {
    return this._durableOwners.size > 0
  }

  /**
   * #9530: release every durable owner for which `isLive(ownerId)` is false. Run
   * at startup (the credential may have been revoked or rotated while the daemon
   * was down) and on primary-token rotation.
   * @param {(ownerId: string) => boolean} isLive
   * @returns {number} tokens pruned outright
   */
  pruneDurableOwners(isLive) {
    let pruned = 0
    for (const owner of [...this._durableOwners]) {
      let live = false
      try { live = isLive(owner) === true } catch { live = false }
      if (!live) pruned += this.releaseOwner(owner)
    }
    return pruned
  }

  /**
   * Validate a push-token string. This is a soft defense — it rejects
   * obviously-malformed input (empty strings, whitespace, JSON
   * punctuation, URLs) so typos and automated fuzzers don't land in
   * the token set. The REAL defense against push-token hijack is the
   * ownership added in the same audit fix (blocker 6): a token registered by
   * a client is removed on disconnect, or, when it was registered with a
   * durable credential (#9530), when that credential is revoked or expires.
   *
   * Policy: any non-empty string that is >= 20 characters, free of
   * whitespace/control characters, and free of JSON/URL punctuation
   * that would never appear in a real Expo or FCM token. Real tokens:
   *
   * - Expo: `ExponentPushToken[...]` (50+ chars)
   * - FCM: base64url-ish, ~150 chars typically but as short as 40 in
   *   some SDKs
   * - Legacy device tokens via the Firebase-Expo passthrough: variable
   */
  static isValidPushTokenFormat(token) {
    if (typeof token !== 'string') return false
    if (token.length < 20) return false
    // Reject whitespace (including tabs/newlines), quotes, braces,
    // angle brackets, forward slashes, and shell metacharacters that
    // signal the caller sent garbage (a URL, a JSON blob, an error
    // message, a shell-injection attempt) rather than a real push
    // token. Real Expo/FCM push tokens use only alphanumerics + a
    // restricted set of punctuation ([_-.:~%]) — the characters in
    // this reject list never appear in them.
    if (/[\s"'`<>{}&|;/\\?#]/.test(token)) return false
    return true
  }

  /**
   * Remove a push token unconditionally. Most callers should use
   * releaseTokenOwner() instead so multi-owner tokens aren't stripped
   * when one connection drops.
   */
  removeToken(token) {
    if (this.tokens.delete(token)) {
      this._tokenOwners.delete(token)
      this._ownerSessions.delete(token)
      this._persistToDisk()
      return true
    }
    return false
  }

  /**
   * Register a Live Activity push token (iOS).
   * Stored separately from regular push tokens.
   *
   * Applies the same format check as registerToken so the Live Activity
   * path can't be used as a bypass for the 2026-04-11 audit blocker 6
   * hardening. No WS handler currently exposes this path (verified on
   * PR #2806) but the check is cheap regression prevention.
   */
  registerLiveActivityToken(token) {
    if (typeof token !== 'string' || token.length === 0) {
      log.warn(`Rejected invalid Live Activity credential: ${String(token).slice(0, 40)}`)
      return false
    }
    if (!ExpoPushSink.isValidPushTokenFormat(token)) {
      log.warn(`Rejected malformed Live Activity credential (unrecognized format): ${token.slice(0, 40)}`)
      return false
    }
    if (!this._liveActivityTokens.has(token)) {
      this._liveActivityTokens.add(token)
      this._persistToDisk()
    }
    log.info(`Registered Live Activity credential ${token.slice(0, 30)}...`)
    return true
  }

  /** Remove a Live Activity push token */
  unregisterLiveActivityToken(token) {
    if (this._liveActivityTokens.delete(token)) {
      this._persistToDisk()
    }
  }

  /** Check if we have any registered tokens */
  get hasTokens() {
    return this.tokens.size > 0
  }

  /** Check if we have any registered Live Activity tokens */
  get hasLiveActivityTokens() {
    return this._liveActivityTokens.size > 0
  }

  /** Sink contract: configured iff at least one push token is registered */
  isConfigured() {
    return this.tokens.size > 0
  }

  /**
   * Sink contract: deliver one approved notification to every registered
   * token, applying the per-DEVICE prefs evaluators from `context` (#4542
   * per-category mute + #4544 quiet-hours gate, evaluated PER TOKEN so a
   * desktop and a phone with different prefs both get the right behaviour
   * from a single pipeline call). The quiet-hours gate is conditional: a
   * category in the device's bypass list (default permission +
   * activity_error) still fires even at 3am. Missing evaluators fail open
   * (see sink.js).
   */
  async send(notification, context = {}) {
    const { category, title, body, data = {}, categoryId } = notification
    const now = context.now ?? Date.now()
    const isCategoryEnabled = context.isCategoryEnabled ?? (() => true)
    const isInQuietHours = context.isInQuietHours ?? (() => false)
    const shouldBypassQuietHours = context.shouldBypassQuietHours ?? (() => false)

    const eligibleTokens = []
    const notificationSession = typeof data?.sessionId === 'string' ? data.sessionId : null
    for (const token of this.tokens) {
      // A token registered for specific sessions receives only notifications
      // that name one of them. One with no session (a host-wide notice) is not
      // for it.
      const sessions = this._sessionsFor(token)
      if (sessions && !(notificationSession !== null && sessions.has(notificationSession))) continue
      if (!isCategoryEnabled(category, token)) continue
      if (isInQuietHours(now, token) && !shouldBypassQuietHours(category, token)) continue
      eligibleTokens.push(token)
    }
    if (eligibleTokens.length === 0) {
      // Every token filtered — no Expo POST. Returning `true` matches the
      // existing "nothing to send is not a failure" contract.
      return true
    }

    // Expo tokens look the same on both platforms, so one message shape serves
    // iOS and Android. `priority: 'high'` matters on Android: Expo's default
    // there is FCM "normal", which Doze holds back on a locked, idle phone, and
    // these pushes exist to reach a locked phone. `channelId: 'default'` is the
    // HIGH-importance channel the app creates before it fetches a token
    // (registerForPushNotifications), so the push sounds and shows on the lock
    // screen. iOS ignores channelId and already sends alerts at APNs priority 10.
    const messages = eligibleTokens.map((token) => ({
      to: token,
      sound: 'default',
      priority: 'high',
      channelId: 'default',
      title,
      body,
      data: { ...data, category },
      ...(categoryId && { categoryId }),
    }))

    return await this._sendToTokenSet(this.tokens, messages, category, 'notification')
  }

  /**
   * Send a Live Activity update to all registered Live Activity tokens.
   * Expo-only side channel — not part of the NotificationSink contract
   * (rate limiting for it stays upstream in PushManager).
   * @param {string} state - Current activity state (e.g. 'thinking', 'writing', 'idle')
   * @param {string} detail - Human-readable detail text
   */
  async sendLiveActivityUpdate(state, detail) {
    const messages = [...this._liveActivityTokens].map((token) => ({
      to: token,
      sound: 'default',
      title: 'Live Activity',
      body: detail,
      data: { state, detail, category: 'live_activity' },
    }))

    await this._sendToTokenSet(this._liveActivityTokens, messages, 'live_activity', 'update')
  }

  /**
   * Post messages to the Expo Push API and prune any tokens that come back
   * with an error status. Shared by send() and sendLiveActivityUpdate().
   *
   * @param {Set<string>} tokenSet - The Set to prune invalid tokens from
   * @param {object[]} messages - Pre-built Expo push message objects
   * @param {string} category - Category label used in log output
   * @param {string} logLabel - Human-readable label for log messages (e.g. 'notification', 'Live Activity update')
   * @returns {Promise<boolean>} `true` if Expo accepted the post (even when
   *   individual tokens came back with per-message errors — those are
   *   handled by pruning, not by reporting hard failure). `false` when the
   *   HTTPS POST itself failed (non-2xx, network/timeout caught here).
   *   Surfacing this lets callers (#3870) release per-session dedupe
   *   latches on real delivery failure so the next idle cycle can retry.
   */
  async _sendToTokenSet(tokenSet, messages, category, logLabel) {
    try {
      const res = await fetchWithRetry(EXPO_PUSH_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(messages),
      })

      if (!res.ok) {
        metrics.inc('push.failures')
        log.error(`Expo Push API returned ${res.status}`)
        return false
      }

      const result = await res.json()

      // Prune tokens that returned errors (invalid/expired)
      let pruned = false
      if (result.data) {
        for (let i = 0; i < result.data.length; i++) {
          const ticket = result.data[i]
          if (ticket.status === 'error') {
            const token = messages[i].to
            log.warn(`Removing invalid push credential ${token.slice(0, 30)}... (${ticket.message})`)
            tokenSet.delete(token)
            pruned = true
          }
        }
      }
      if (pruned) this._persistToDisk()

      metrics.inc('push.sent')
      log.info(`Sent ${category} ${logLabel} to ${messages.length} device(s)`)
      return true
    } catch (err) {
      metrics.inc('push.failures')
      log.error(`Failed to send ${logLabel}: ${err.message}`)
      return false
    }
  }
}
