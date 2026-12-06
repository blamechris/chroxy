/**
 * Connect / disconnect OpenRouter from the dashboard (#9579).
 *
 * Pure-ish logic with injected dependencies; the WebSocket plumbing and the
 * authority gate live in handlers/provider-connect-handlers.js. This module owns
 * the order of operations, which is the part that matters for secrets:
 *
 *   1. validate the key against OpenRouter BEFORE persisting anything;
 *   2. store it through the credential store (`openrouterApiKey`, encrypted at
 *      rest where the host supports it) — never in config.json;
 *   3. write the SAME `providers.anthropicCompatible` entry the CLI preset
 *      writes (`applyOpenRouterPreset`) — there is no second preset;
 *   4. register the provider live, so no restart is needed, and feed its
 *      discovered catalog into the picker registry.
 *
 * The key is never logged, never returned, and never put in an error message.
 * Fetch response BODIES are never logged or relayed either — only a status
 * class decides the outcome. All URLs here are constants: nothing the client
 * sends can steer a request.
 */
import { mkdirSync } from 'fs'
import { dirname } from 'path'
import { applyOpenRouterPreset, removeOpenRouterPreset, OPENROUTER_PRESET } from './cli/providers-cmd.js'
import { readConfigForMerge } from './config.js'
import { configPath } from './config-dir.js'
import { writeFileRestricted } from './platform.js'
import { readStoredField, setStoredField, deleteStoredField } from './credential-store.js'
import { fetchModelCatalog, resetModelDiscoverySlot } from './model-discovery.js'
import { registerAnthropicCompatibleProviders, resolveAnthropicCompatibleApiKey } from './anthropic-compatible-session.js'
import { getRegisteredProviderNames, getProvider, unregisterConfigProvider } from './providers.js'
import { createLogger } from './logger.js'

const log = createLogger('openrouter-connect')

export const OPENROUTER_PROVIDER_ID = OPENROUTER_PRESET.id
export const OPENROUTER_KEY_FIELD = OPENROUTER_PRESET.credentialsKey
export const OPENROUTER_KEY_ENV = OPENROUTER_PRESET.apiKeyEnv
/** Key-info endpoint: 200 for a live key, 401/403 for a bad one, 402 for no credit. */
export const OPENROUTER_KEY_CHECK_URL = 'https://openrouter.ai/api/v1/key'
export const OPENROUTER_KEY_CHECK_TIMEOUT_MS = 8000
const KEY_PREFIX = 'sk-or-'

const KEYS_URL = 'https://openrouter.ai/settings/keys'
const CREDITS_URL = 'https://openrouter.ai/settings/credits'

const fail = (code, message) => ({ ok: false, code, message })

function envKeyIsSet() {
  const v = process.env[OPENROUTER_KEY_ENV]
  return typeof v === 'string' && v.length > 0
}

function defaultWriteConfig(path, config) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileRestricted(path, JSON.stringify(config, null, 2))
}

function resolveDeps(deps = {}) {
  return {
    fetchFn: deps.fetchFn || globalThis.fetch,
    configPath: deps.configPath || configPath('config.json'),
    writeConfig: deps.writeConfig || defaultWriteConfig,
    timeoutMs: typeof deps.timeoutMs === 'number' ? deps.timeoutMs : OPENROUTER_KEY_CHECK_TIMEOUT_MS,
  }
}

// One connect/disconnect at a time: each is a read-modify-write of config.json
// and of the credential store.
let _chain = Promise.resolve()
function serialized(fn) {
  const run = _chain.then(fn, fn)
  _chain = run.catch(() => {})
  return run
}

/**
 * Ask OpenRouter whether `apiKey` is live. Never throws; never carries the key
 * or a response body into the result.
 *
 * @returns {Promise<{ ok: true } | { ok: false, code: string, message: string }>}
 */
export async function validateOpenRouterKey(apiKey, { fetchFn, timeoutMs }) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let res
  try {
    res = await fetchFn(OPENROUTER_KEY_CHECK_URL, {
      method: 'GET',
      signal: controller.signal,
      headers: { accept: 'application/json', authorization: `Bearer ${apiKey}` },
    })
  } catch (err) {
    log.warn(`OpenRouter key check failed: ${err?.name === 'AbortError' ? 'timeout' : 'network error'}`)
    return fail('PROVIDER_UNREACHABLE', 'Could not reach OpenRouter to check the key. Check this machine\'s network connection and try again.')
  } finally {
    clearTimeout(timer)
  }
  const status = res?.status
  if (status === 401 || status === 403) {
    return fail('PROVIDER_KEY_REJECTED', `OpenRouter rejected this key — check it at ${KEYS_URL}`)
  }
  if (status === 402) {
    return fail('PROVIDER_NO_CREDIT', `This OpenRouter key has no credit left — add credits at ${CREDITS_URL}`)
  }
  if (!res?.ok) {
    return fail('PROVIDER_UNREACHABLE', `OpenRouter did not answer the key check (HTTP ${Number.isInteger(status) ? status : 'unknown'}). Try again in a moment.`)
  }
  let body = null
  try { body = await res.json() } catch { /* a 200 with no readable body is still a live key */ }
  const remaining = body?.data?.limit_remaining
  if (typeof remaining === 'number' && remaining <= 0) {
    return fail('PROVIDER_NO_CREDIT', `This OpenRouter key has no credit left — add credits at ${CREDITS_URL}`)
  }
  return { ok: true }
}

function registeredProviderClass() {
  if (!getRegisteredProviderNames().includes(OPENROUTER_PROVIDER_ID)) return null
  const cls = getProvider(OPENROUTER_PROVIDER_ID)
  return cls && cls.compatEntry ? cls : null
}

function allowedModelCount(ProviderClass) {
  const ids = typeof ProviderClass?.getAllowedModels === 'function' ? ProviderClass.getAllowedModels() : null
  return Array.isArray(ids) ? ids.length : null
}

/**
 * Validate + persist + register. See the module comment for the ordering.
 *
 * @param {string} rawKey
 * @param {object} [deps] - { fetchFn, configPath, writeConfig, timeoutMs }
 * @returns {Promise<{ ok: true, connection: object } | { ok: false, code: string, message: string }>}
 */
export function connectOpenRouter(rawKey, deps) {
  return serialized(() => _connect(rawKey, resolveDeps(deps)))
}

async function _connect(rawKey, d) {
  const key = typeof rawKey === 'string' ? rawKey.trim() : ''
  if (key.length === 0) return fail('INVALID_REQUEST', 'apiKey is required')
  if (!key.startsWith(KEY_PREFIX)) {
    return fail('INVALID_REQUEST', `An OpenRouter key starts with ${KEY_PREFIX} — copy it from ${KEYS_URL}`)
  }

  const verdict = await validateOpenRouterKey(key, d)
  if (!verdict.ok) return verdict

  // Remember what the store held so a failed config write restores it exactly.
  const prior = readStoredField(OPENROUTER_KEY_FIELD)
  try {
    setStoredField(OPENROUTER_KEY_FIELD, key, { durable: true })
  } catch (err) {
    log.warn(`OpenRouter key could not be stored: ${err?.message}`)
    return fail('PROVIDER_CONNECT_FAILED', 'The key is valid but could not be saved to the credential store. Check the permissions of the Chroxy config directory.')
  }

  const rollbackKey = () => {
    try {
      if (prior.value) setStoredField(OPENROUTER_KEY_FIELD, prior.value, { durable: true })
      else deleteStoredField(OPENROUTER_KEY_FIELD, { durable: true })
    } catch (err) {
      log.warn(`OpenRouter key rollback failed: ${err?.message}`)
    }
  }

  let entry
  try {
    const existing = readConfigForMerge(d.configPath)
    const { config } = applyOpenRouterPreset(existing, { force: false })
    d.writeConfig(d.configPath, config)
    entry = config.providers.anthropicCompatible.find((e) => e && e.id === OPENROUTER_PROVIDER_ID)
  } catch (err) {
    rollbackKey()
    log.warn(`OpenRouter config write failed: ${err?.message}`)
    return fail('PROVIDER_CONNECT_FAILED', `The key is valid but config.json could not be updated, so nothing was saved: ${err?.message || 'write failed'}`)
  }

  if (!registeredProviderClass()) {
    registerAnthropicCompatibleProviders({ providers: { anthropicCompatible: [entry] } })
  }
  const ProviderClass = registeredProviderClass()
  if (!ProviderClass) {
    return fail('PROVIDER_CONNECT_FAILED', 'The key was saved, but the OpenRouter provider could not be registered. Check the OpenRouter entry under providers.anthropicCompatible in config.json.')
  }

  // Discovery: one catalog fetch, then feed it through the class's normal
  // refresh path so the picker registry, allowlist and per-model pricing update.
  resetModelDiscoverySlot(OPENROUTER_PROVIDER_ID)
  let modelCount = null
  let warning
  const seam = ProviderClass.modelDiscovery
  if (seam) {
    const catalog = await fetchModelCatalog({ url: seam.url, format: seam.format, apiKey: key, fetchFn: d.fetchFn })
    if (catalog && catalog.models.length > 0) {
      await ProviderClass.refreshModels({ apiKey: key, fetchCatalog: async () => catalog })
      modelCount = allowedModelCount(ProviderClass) ?? catalog.models.length
    } else {
      warning = 'Connected, but the model list could not be loaded yet. It will load when you start an OpenRouter session.'
    }
  }

  log.info(`OpenRouter connected (${modelCount ?? 'unknown'} models)`)
  return {
    ok: true,
    connection: {
      provider: OPENROUTER_PROVIDER_ID,
      connected: true,
      keySource: envKeyIsSet() ? 'env' : 'store',
      modelCount,
      envOverrides: envKeyIsSet(),
      restartRequired: false,
      ...(warning ? { warning } : {}),
    },
  }
}

/**
 * Remove the config entry, the stored key and the live registration.
 *
 * @param {object} [deps] - { configPath, writeConfig }
 * @param {{ hasLiveSessions?: () => boolean }} [opts]
 */
export function disconnectOpenRouter(deps, opts = {}) {
  return serialized(() => _disconnect(resolveDeps(deps), opts))
}

async function _disconnect(d, opts) {
  try {
    const existing = readConfigForMerge(d.configPath)
    const { config, removed } = removeOpenRouterPreset(existing)
    if (removed) d.writeConfig(d.configPath, config)
  } catch (err) {
    log.warn(`OpenRouter config update failed: ${err?.message}`)
    return fail('PROVIDER_DISCONNECT_FAILED', `config.json could not be updated, so OpenRouter was not removed: ${err?.message || 'write failed'}`)
  }
  let durabilityUnconfirmed = null
  try {
    // No credentials file at all: nothing to delete, and a durable no-op would
    // try to fsync a directory that does not exist.
    const before = readStoredField(OPENROUTER_KEY_FIELD)
    if (before.fileExists || before.error) {
      durabilityUnconfirmed = deleteStoredField(OPENROUTER_KEY_FIELD, { durable: true })?.durabilityUnconfirmed ?? null
    }
  } catch (err) {
    log.warn(`OpenRouter key could not be removed: ${err?.message}`)
    return fail('PROVIDER_DISCONNECT_FAILED', 'The OpenRouter entry was removed, but the stored key could not be deleted. Delete the openrouterApiKey field from credentials.json by hand.')
  }
  unregisterConfigProvider(OPENROUTER_PROVIDER_ID)
  resetModelDiscoverySlot(OPENROUTER_PROVIDER_ID)

  const warnings = []
  if (envKeyIsSet()) {
    warnings.push(`${OPENROUTER_KEY_ENV} is still set in this daemon's environment; that key cannot be removed from the UI.`)
  }
  if (typeof opts.hasLiveSessions === 'function' && opts.hasLiveSessions()) {
    warnings.push('Running OpenRouter sessions keep their key until they are closed.')
  }
  if (durabilityUnconfirmed) {
    warnings.push('The key is removed, but the filesystem could not confirm the removal is durable; re-check after the next restart.')
  }
  log.info('OpenRouter disconnected')
  return {
    ok: true,
    connection: {
      provider: OPENROUTER_PROVIDER_ID,
      connected: false,
      keySource: 'none',
      modelCount: null,
      envOverrides: envKeyIsSet(),
      restartRequired: false,
      ...(warnings.length ? { warning: warnings.join(' ') } : {}),
    },
  }
}

/** Current state, value-free. */
export function getOpenRouterStatus() {
  const ProviderClass = registeredProviderClass()
  let keySource = 'none'
  if (ProviderClass) {
    const resolved = resolveAnthropicCompatibleApiKey(ProviderClass.compatEntry)
    if (resolved.key) keySource = resolved.source === 'env' ? 'env' : 'store'
  }
  const connected = ProviderClass !== null && keySource !== 'none'
  return {
    provider: OPENROUTER_PROVIDER_ID,
    connected,
    keySource,
    modelCount: connected ? allowedModelCount(ProviderClass) : null,
    envOverrides: envKeyIsSet(),
    restartRequired: false,
  }
}
