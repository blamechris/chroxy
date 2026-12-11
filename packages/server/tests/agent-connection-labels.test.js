import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { agentConnectionOptionLabel } from '@chroxy/protocol'
import { AgentConnectionRegistry, createLegacyAgentConnection } from '../src/agent-connections.js'
import { getProvider as getRegisteredProvider, listProviders } from '../src/providers.js'

// getProvider throws for an unregistered runtime; the registry treats that as "unavailable".
const getProvider = (name) => {
  try { return getRegisteredProvider(name) } catch { return undefined }
}

// #8611: no connection choice may say the same term twice, whatever the
// operator's label, runtime or route. The roster is derived from the live
// provider registry x every auth route x labels that already contain a route
// word, so a new runtime or route is walked without editing this file.

const ROUTES = ['native', 'api', 'local', 'imported']
const LABELS = [
  'Codex — ChatGPT subscription',
  'Codex API',
  'Local',
  'Native login',
  'Claude subscription',
  'Plain',
]

function wordsOf(text) {
  return text.toLowerCase().match(/[a-z0-9]+/g) || []
}

function repeatedWords(text) {
  const seen = new Set()
  const repeated = []
  for (const word of wordsOf(text)) {
    if (seen.has(word)) repeated.push(word)
    seen.add(word)
  }
  return repeated
}

function buildRoster() {
  const runtimes = listProviders({ agentConnections: [] }).map((p) => p.name)
  runtimes.push('not-registered-runtime')
  const definitions = []
  for (const runtime of runtimes) {
    for (const authRoute of ROUTES) {
      for (const [i, label] of LABELS.entries()) {
        definitions.push({ id: `${runtime}-${authRoute}-${i}`, label, runtime, authRoute })
      }
    }
  }
  const descriptors = new AgentConnectionRegistry({
    definitions,
    getProvider,
    buildSpawnEnvFn: () => ({}),
    resolveCredentialFn: (key) => ({ value: key ? 'present' : null, source: 'env' }),
  }).list()
  for (const runtime of runtimes) {
    for (const authInfo of [null, { source: 'oauth' }, { source: 'env' }, { ready: false, detail: 'x', hint: 'y' }]) {
      descriptors.push(createLegacyAgentConnection({ runtime, ProviderClass: getProvider(runtime) || null, authInfo }))
    }
  }
  return { runtimes, definitions, descriptors }
}

describe('connection option labels (#8611)', () => {
  it('walks a non-empty roster that covers every route and entitlement', () => {
    const { runtimes, definitions, descriptors } = buildRoster()
    assert.ok(runtimes.length > 5, 'the provider registry yielded no runtimes')
    assert.ok(descriptors.length >= definitions.length, 'registry dropped descriptors')
    const routes = new Set(descriptors.map((d) => d.authentication.requested))
    for (const route of [...ROUTES, 'unknown']) assert.ok(routes.has(route), `no descriptor requested '${route}'`)
    const entitlements = new Set(descriptors.map((d) => d.entitlement.route))
    for (const route of ['subscription', 'api', 'local', 'unknown']) assert.ok(entitlements.has(route), `no descriptor with entitlement '${route}'`)
  })

  it('no descriptor the registry can produce yields a label that repeats a word', () => {
    const { descriptors } = buildRoster()
    const offenders = []
    let walked = 0
    for (const descriptor of descriptors) {
      walked++
      const text = agentConnectionOptionLabel(descriptor)
      const repeated = repeatedWords(text)
      if (repeated.length > 0) offenders.push(`${text} (repeats ${repeated.join(', ')})`)
    }
    assert.ok(walked > 0, 'walked zero descriptors, so nothing was checked')
    assert.deepEqual(offenders.slice(0, 5), [], `${offenders.length} of ${walked} labels repeat a word`)
  })

  it('keeps the login and billing terms the label does not already say', () => {
    const base = { authentication: { requested: 'native' }, entitlement: { route: 'subscription' } }
    assert.equal(agentConnectionOptionLabel({ ...base, label: 'Codex — ChatGPT subscription' }), 'Codex — ChatGPT subscription · native')
    assert.equal(agentConnectionOptionLabel({ ...base, label: 'Codex' }), 'Codex · native · subscription')
    assert.equal(
      agentConnectionOptionLabel({ label: 'Codex API', authentication: { requested: 'api' }, entitlement: { route: 'api' } }),
      'Codex API',
    )
    assert.equal(
      agentConnectionOptionLabel({ label: 'Gateway', authentication: { requested: 'api' }, entitlement: { route: 'api' } }),
      'Gateway · api',
    )
  })
})

describe('provider list reports the resolved Codex sandbox (#8611)', () => {
  const saved = process.env.CHROXY_CODEX_SANDBOX
  afterEach(() => {
    if (saved === undefined) delete process.env.CHROXY_CODEX_SANDBOX
    else process.env.CHROXY_CODEX_SANDBOX = saved
  })

  const reported = () => listProviders({ agentConnections: [] }).find((p) => p.name === 'codex')?.codexSandboxDefault

  it('follows a valid CHROXY_CODEX_SANDBOX', () => {
    process.env.CHROXY_CODEX_SANDBOX = 'read-only'
    assert.equal(reported(), 'read-only')
    process.env.CHROXY_CODEX_SANDBOX = 'danger-full-access'
    assert.equal(reported(), 'danger-full-access')
  })

  it('falls back to workspace-write for an invalid value', (t) => {
    t.mock.method(console, 'warn', () => {})
    process.env.CHROXY_CODEX_SANDBOX = 'not-a-mode'
    assert.equal(reported(), 'workspace-write')
  })

  it('falls back to workspace-write when unset', () => {
    delete process.env.CHROXY_CODEX_SANDBOX
    assert.equal(reported(), 'workspace-write')
  })

  it('is carried by the codex entry only', () => {
    delete process.env.CHROXY_CODEX_SANDBOX
    const others = listProviders({ agentConnections: [] }).filter((p) => p.name !== 'codex')
    assert.ok(others.length > 0)
    assert.ok(others.every((p) => !('codexSandboxDefault' in p)))
  })
})
