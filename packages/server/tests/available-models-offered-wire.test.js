import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ServerAvailableModelsSchema, ServerAvailableModelsEntrySchema } from '@chroxy/protocol'
import {
  createModelsRegistry,
  loadModelsCache,
  updateModels,
  resetModels,
  setInUseModelsProvider,
  getModels,
  FALLBACK_MODELS,
} from '../src/models.js'
import { sendPostAuthInfo } from '../src/ws-history.js'
import { buildOverlayReloadBroadcasts } from '../src/server-cli.js'

// #9013 — the `offered: false` marker (#8967) must reach the wire. The rows are
// produced by the REAL default registry and carried by the REAL post-auth
// `available_models` sender; nothing here hand-builds an entry.
const STALE = [
  { value: 'claude-sonnet-4-5', displayName: 'Sonnet 4.5' },
  { value: 'claude-opus-4-1', displayName: 'Opus 4.1' },
]
const LIVE = [
  { value: 'claude-opus-5-5', displayName: 'Opus 5.5' },
  { value: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5' },
]

let dir = null
function warmCache() {
  dir = mkdtempSync(join(tmpdir(), 'chroxy-offered-wire-9013-'))
  const cache = join(dir, 'models.json')
  const seeded = createModelsRegistry()
  seeded.updateModels(STALE)
  assert.equal(seeded.saveCache(cache), true)
  resetModels()
  assert.equal(loadModelsCache(cache), true)
  return cache
}

afterEach(() => {
  setInUseModelsProvider(null)
  resetModels()
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = null
})

function makeCtx() {
  const sends = []
  return {
    sends,
    ctx: {
      clients: new Map(),
      sessionManager: null,
      cliSession: { isReady: false, model: null, bootedModel: null, permissionMode: 'approve', cwd: '/tmp' },
      defaultSessionId: null,
      serverMode: 'legacy',
      serverVersion: '0.2.0',
      latestVersion: '0.2.0',
      gitInfo: { commit: 'abc1234' },
      encryptionEnabled: false,
      localhostBypass: false,
      keyExchangeTimeoutMs: 5000,
      protocolVersion: 3,
      minProtocolVersion: 1,
      webTaskManager: { getFeatureStatus: () => ({ available: false, remote: false, teleport: false }) },
      send: (_ws, msg) => { sends.push(msg); return true },
      broadcast: () => {},
      getConnectedClientList: () => [],
      permissions: { resendPendingPermissions: () => {} },
    },
  }
}

/** The `available_models` frame the post-auth sender emits, as it crosses the wire. */
function wireModels() {
  const { ctx, sends } = makeCtx()
  const ws = { readyState: 1, send: () => {}, close: () => {} }
  ctx.clients.set(ws, {
    id: 'client-9013', socketIp: '10.0.0.1', activeSessionId: null,
    encryptionPending: false, postAuthQueue: null, _flushing: false, _flushOverflow: null,
  })
  sendPostAuthInfo(ctx, ws)
  const frame = sends.find((m) => m.type === 'available_models')
  assert.ok(frame, 'post-auth must send an available_models frame')
  return JSON.parse(JSON.stringify(frame)).models
}

describe('available_models carries the offered marker (#9013)', () => {
  it('a retained in-use row reaches the wire with offered: false', () => {
    warmCache()
    setInUseModelsProvider(() => ['claude-opus-4-1'])
    updateModels(LIVE)
    const rows = wireModels()
    const kept = rows.find((m) => m.fullId === 'claude-opus-4-1')
    assert.ok(kept, 'the in-use row must be on the wire')
    assert.strictEqual(kept.offered, false)
  })

  it('every other row carries no offered key', () => {
    warmCache()
    setInUseModelsProvider(() => ['claude-opus-4-1'])
    updateModels(LIVE)
    const rows = wireModels()
    const others = rows.filter((m) => m.fullId !== 'claude-opus-4-1')
    assert.ok(others.length >= LIVE.length, 'live rows must be present')
    const withKey = others.filter((m) => 'offered' in m).map((m) => m.fullId)
    assert.deepEqual(withKey, [])
  })

  it('the wire frame and each entry parse against the protocol schemas with offered kept', () => {
    warmCache()
    setInUseModelsProvider(() => ['claude-opus-4-1'])
    updateModels(LIVE)
    const rows = wireModels()
    const frame = ServerAvailableModelsSchema.safeParse({ type: 'available_models', models: rows, defaultModel: null, provider: 'claude-sdk' })
    assert.ok(frame.success, 'frame must parse')
    const kept = rows.find((m) => m.fullId === 'claude-opus-4-1')
    const parsed = ServerAvailableModelsEntrySchema.safeParse(kept)
    assert.ok(parsed.success && parsed.data.offered === false, 'schema must keep offered:false')
  })

  it('the overlay re-broadcast carries it too', () => {
    warmCache()
    setInUseModelsProvider(() => ['claude-opus-4-1'])
    updateModels(LIVE)
    const [frame] = buildOverlayReloadBroadcasts({ models: getModels(), defaultModelId: null })
    const wire = JSON.parse(JSON.stringify(frame)).models
    assert.strictEqual(wire.find((m) => m.fullId === 'claude-opus-4-1')?.offered, false)
  })

  it('the row leaves the wire once no session uses it', () => {
    warmCache()
    let inUse = ['claude-opus-4-1']
    setInUseModelsProvider(() => inUse)
    updateModels(LIVE)
    assert.ok(wireModels().some((m) => m.fullId === 'claude-opus-4-1'))
    inUse = []
    updateModels(LIVE)
    const rows = wireModels()
    assert.ok(!rows.some((m) => m.fullId === 'claude-opus-4-1'), 'retired row survived')
    assert.ok(rows.every((m) => !('offered' in m)), 'no row may keep the marker')
  })

  it('the persisted cache still has no offered key', () => {
    const cache = warmCache()
    setInUseModelsProvider(() => ['claude-opus-4-1'])
    updateModels(LIVE)
    assert.strictEqual(getModels().find((m) => m.fullId === 'claude-opus-4-1').offered, false)
    const r = createModelsRegistry()
    r.setInUseModelsProvider(() => ['claude-opus-4-1'])
    assert.equal(r.loadCache(cache), true)
    r.updateModels(LIVE)
    const out = join(dir, 'saved.json')
    assert.equal(r.saveCache(out), true)
    const saved = JSON.parse(readFileSync(out, 'utf-8')).models
    assert.ok(saved.some((m) => m.fullId === 'claude-opus-4-1'), 'row must still be persisted')
    assert.ok(saved.every((m) => !('offered' in m)), 'offered must never reach disk')
  })
})

// #9013 round 1 — `offered: false` means "in the roster ONLY because a session
// still uses it". A row the roster would show anyway must never carry it.
describe('the offered marker is never put on a row the roster would show anyway (#9013)', () => {
  const BASE = 'claude-opus-4-1'
  const VARIANT = `${BASE}[1m]`
  // A seed-only id, taken from the registry's own static seed.
  const SEED_ID = FALLBACK_MODELS.find((m) => m.fullId.startsWith('claude-sonnet-5')).fullId
  const OTHER_LIVE = [{ value: 'claude-opus-5-5', displayName: 'Opus 5.5' }]

  function tmpDir() {
    dir = mkdtempSync(join(tmpdir(), 'chroxy-offered-roster-9013-'))
    return dir
  }
  function cacheWith(values) {
    const file = join(tmpDir(), 'models.json')
    const seeded = createModelsRegistry()
    seeded.updateModels(values.map((value) => ({ value, displayName: value })))
    assert.equal(seeded.saveCache(file), true)
    return file
  }
  function loaded(file, inUse) {
    const r = createModelsRegistry()
    r.setInUseModelsProvider(() => inUse)
    assert.equal(r.loadCache(file), true)
    return r
  }
  const row = (r, fullId) => r.getModels().find((m) => m.fullId === fullId)

  it('(a) an in-use [1m] variant of a base the live answer lists keeps its row, unmarked', () => {
    const r = loaded(cacheWith([BASE, VARIANT]), [VARIANT])
    r.updateModels([{ value: BASE, displayName: 'Opus 4.1' }])
    const v = row(r, VARIANT)
    assert.ok(v, 'the in-use variant must stay in the roster')
    assert.ok(!('offered' in v), 'the variant of an offered base must not carry offered')
  })

  it('(b) a variant retained while its base was absent is unmarked once the base returns live', () => {
    const r = loaded(cacheWith([BASE, VARIANT]), [VARIANT])
    r.updateModels(OTHER_LIVE)
    assert.strictEqual(row(r, VARIANT)?.offered, false, 'base absent: the variant is retained and marked')
    r.updateModels([{ value: BASE, displayName: 'Opus 4.1' }])
    const v = row(r, VARIANT)
    assert.ok(v, 'the variant must still be in the roster')
    assert.ok(!('offered' in v), 'the base is back: the marker must clear')
  })

  it('(c) a hand-edited cache row carrying offered:false boots unmarked', () => {
    const file = cacheWith([BASE])
    const parsed = JSON.parse(readFileSync(file, 'utf-8'))
    parsed.models.find((m) => m.fullId === BASE).offered = false
    writeFileSync(file, JSON.stringify(parsed))
    const r = loaded(file, [])
    const b = row(r, BASE)
    assert.ok(b, 'the cached row must load')
    assert.ok(!('offered' in b), 'a disk offered must not reach clients')
  })

  it('(d) an in-use [1m] variant whose base is NOT offered stays marked, including a retained base', () => {
    const r = loaded(cacheWith([BASE, VARIANT]), [BASE, VARIANT])
    r.updateModels(OTHER_LIVE)
    assert.strictEqual(row(r, BASE)?.offered, false)
    assert.strictEqual(row(r, VARIANT)?.offered, false)
  })

  it('(e) an in-use seed-only row the live answer omits stays, unmarked', () => {
    const r = loaded(cacheWith([BASE]), [SEED_ID, `${SEED_ID}[1m]`])
    r.updateModels([{ value: BASE, displayName: 'Opus 4.1' }])
    for (const id of [SEED_ID, `${SEED_ID}[1m]`]) {
      const m = row(r, id)
      assert.ok(m, `${id} must stay in the roster`)
      assert.ok(!('offered' in m), `${id} is offered by the static seed and must not carry offered`)
    }
  })

  it('(f) static-seed union rows are written to the cache file', () => {
    const saved = JSON.parse(readFileSync(cacheWith([BASE]), 'utf-8')).models.map((m) => m.fullId)
    assert.ok(saved.includes(SEED_ID), 'the seed-only row is persisted, so the next boot stamps it provider-reported')
  })

  // #9513 item 1 — the `liveReportedFullIds` term of `isOffered`. Dropping it
  // left every case above green, because nothing retained a base as
  // earlier-live while its cached variant was in use.
  it('(g) an in-use [1m] variant of a base retained as earlier-live stays, unmarked', () => {
    const r = loaded(cacheWith([BASE, VARIANT]), [VARIANT])
    r.updateModels([{ value: BASE, displayName: 'Opus 4.1' }]) // refresh 1: BASE is live
    assert.ok(row(r, VARIANT), 'refresh 1 keeps the variant')
    r.updateModels(OTHER_LIVE) // refresh 2: BASE absent, retained as earlier-live
    const b = row(r, BASE)
    assert.ok(b && !('offered' in b), 'the earlier-live base is retained, unmarked')
    const v = row(r, VARIANT)
    assert.ok(v, 'the in-use variant must stay in the roster')
    assert.ok(!('offered' in v), 'its base is offered (earlier-live), so the variant must not carry offered')
  })

  // #9513 item 3 — `offered` is the registry's marker, never a provider claim.
  it('(h) a provider-supplied offered (false or true) does not reach the registry rows', () => {
    const r = createModelsRegistry()
    r.updateModels([
      { value: 'claude-opus-5-5', displayName: 'Opus 5.5', offered: false },
      { value: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5', offered: true },
    ])
    for (const id of ['claude-opus-5-5', 'claude-sonnet-5-5']) {
      const m = row(r, id)
      assert.ok(m, `${id} must be in the roster`)
      assert.ok(!('offered' in m), `${id} must not carry a provider-supplied offered`)
    }
  })

  it('(i) a provider-supplied offered does not reach the wire', () => {
    resetModels()
    updateModels([{ value: 'claude-opus-5-5', displayName: 'Opus 5.5', offered: false }])
    const m = wireModels().find((x) => x.fullId === 'claude-opus-5-5')
    assert.ok(m, 'the live row must be on the wire')
    assert.ok(!('offered' in m), 'a live row never carries offered')
  })

  it('(j) a synthesized [1m] variant of a retained, marked base still inherits the marker', () => {
    const r = loaded(cacheWith([BASE]), [BASE])
    assert.equal(r.updateContextWindow(BASE, 1_000_000), true)
    r.updateModels(OTHER_LIVE)
    assert.strictEqual(row(r, BASE)?.offered, false, 'the in-use base is retained and marked')
    assert.strictEqual(row(r, VARIANT)?.offered, false, 'the synthesized variant inherits the marker')
  })
})

// #9518 — a learned window IS applied to a seed row at a refresh, and `[1m]`
// synthesis is gated on the row's long-context capability (its declared / seed /
// provider window), not on what a turn last measured: the SDK's modelUsage
// window for a base model is the 200K tier, which must not drop the 1M choice.
describe('a seed row keeps what it learned, and a base row keeps its [1m] variant (#9518)', () => {
  const SEED = FALLBACK_MODELS.find((m) => m.fullId.startsWith('claude-sonnet-5') && !m.fullId.endsWith('[1m]') && m.contextWindow >= 1_000_000)
  const OTHER = [{ value: 'claude-opus-4-1', displayName: 'Opus 4.1' }]
  const variantOf = (r) => r.getModels().find((m) => m.fullId === `${SEED.fullId}[1m]`)
  const baseOf = (r) => r.getModels().find((m) => m.fullId === SEED.fullId)

  it('the variant is still in the roster after the base learned the 200K tier', () => {
    assert.ok(SEED, 'fixture: a >=1M seed row must exist')
    const r = createModelsRegistry()
    r.updateModels(OTHER)
    assert.ok(variantOf(r), 'precondition: variant synthesized')
    assert.equal(r.updateContextWindow(SEED.fullId, 200000), true)
    assert.equal(baseOf(r).contextWindow, 200000, 'precondition: 200,000 landed on the base row')
    r.updateModels(OTHER)
    assert.ok(variantOf(r), 'the [1m] choice must not leave the picker')
    assert.equal(baseOf(r).contextWindow, 200000, 'the base row keeps what it learned')
  })

  it('a seed row that learned a window keeps it after a refresh, and the cache holds it', () => {
    const r = createModelsRegistry()
    r.updateModels(OTHER)
    assert.equal(r.updateContextWindow(SEED.fullId, 123456), true)
    r.updateModels(OTHER)
    assert.equal(baseOf(r).contextWindow, 123456)
    dir = mkdtempSync(join(tmpdir(), 'chroxy-seed-window-9518-'))
    const out = join(dir, 'models.json')
    assert.equal(r.saveCache(out), true)
    const saved = JSON.parse(readFileSync(out, 'utf-8')).models.find((m) => m.fullId === SEED.fullId)
    assert.equal(saved?.contextWindow, 123456, 'the cache holds the learned window')
  })

  it('a seed row with no learned window keeps the seed value', () => {
    const r = createModelsRegistry()
    r.updateModels(OTHER)
    assert.equal(baseOf(r).contextWindow, SEED.contextWindow)
    assert.ok(variantOf(r), 'the variant of an unlearned base is synthesized')
  })

  it('a LIVE base row that learned the 200K tier keeps its [1m] variant across a refresh', () => {
    const live = [...OTHER, { value: SEED.fullId, displayName: 'Sonnet' }]
    const r = createModelsRegistry()
    r.updateModels(live)
    assert.ok(variantOf(r), 'precondition: variant synthesized')
    assert.equal(r.updateContextWindow(SEED.fullId, 200000), true)
    assert.equal(baseOf(r).contextWindow, 200000, 'precondition: 200,000 landed on the live row')
    r.updateModels(live)
    assert.equal(baseOf(r).contextWindow, 200000)
    assert.ok(variantOf(r), 'a live base row keeps its [1m] chip')
  })

  it('a base the provider reports under 1M still gets no variant, learned window or not', () => {
    const live = [...OTHER, { value: SEED.fullId, displayName: 'Sonnet', contextWindow: 200000 }]
    const r = createModelsRegistry()
    r.updateModels(live)
    assert.equal(variantOf(r), undefined, 'precondition: a 200K provider window mints no variant')
    assert.equal(r.updateContextWindow(SEED.fullId, 150000), true, 'a different window is learned')
    assert.equal(baseOf(r).contextWindow, 150000, 'precondition: the override is in place')
    r.updateModels(live)
    assert.equal(variantOf(r), undefined, 'the gate is still real with an override present')
  })

  it('a live row retained by a partial refresh keeps the capability its live pass recorded', () => {
    const ID = 'claude-opus-4-1'
    const r = createModelsRegistry({ resolveContextWindow: () => 1_000_000 })
    r.updateModels([{ value: ID, displayName: 'Opus 4.1', contextWindow: 200000 }])
    const rows = () => r.getModels()
    assert.equal(rows().find((m) => m.fullId === ID).contextWindow, 200000, 'precondition: provider window')
    assert.equal(rows().some((m) => m.fullId === `${ID}[1m]`), false, 'precondition: no variant yet')
    assert.equal(r.updateContextWindow(ID, 150000), true)
    r.updateModels(OTHER.map((m) => ({ ...m, value: 'claude-opus-5-5' })))
    const kept = rows().find((m) => m.fullId === ID)
    assert.ok(kept, 'precondition: the live row is retained')
    assert.equal(kept.contextWindow, 150000)
    assert.equal(rows().some((m) => m.fullId === `${ID}[1m]`), false, 'the heuristic must not mint a variant')
  })

  it('a cache-only row retained in use with no learned window gets no variant from the heuristic', () => {
    const ID = 'claude-opus-4-1'
    dir = mkdtempSync(join(tmpdir(), 'chroxy-cache-retained-9518-'))
    const file = join(dir, 'models.json')
    const seeded = createModelsRegistry()
    seeded.updateModels([{ value: ID, displayName: 'Opus 4.1' }])
    assert.equal(seeded.saveCache(file), true)
    const r = createModelsRegistry({ resolveContextWindow: () => 1_000_000 })
    r.setInUseModelsProvider(() => [ID])
    assert.equal(r.loadCache(file), true)
    r.updateModels([{ value: 'claude-opus-5-5', displayName: 'Opus 5.5' }])
    const kept = r.getModels().find((m) => m.fullId === ID)
    assert.ok(kept, 'precondition: the in-use cache row is retained')
    assert.strictEqual(kept.offered, false, 'precondition: retained and marked')
    assert.ok(kept.contextWindow < 1_000_000, 'precondition: its cached window is sub-1M')
    assert.equal(r.getModels().some((m) => m.fullId === `${ID}[1m]`), false)
  })

  it('a failed loadCache leaves what a live row can do untouched', () => {
    const ID = 'claude-opus-4-1'
    const r = createModelsRegistry({ resolveContextWindow: () => 1_000_000 })
    r.updateModels([{ value: ID, displayName: 'Opus 4.1', contextWindow: 200000 }])
    assert.equal(r.updateContextWindow(ID, 150000), true)
    assert.equal(r.loadCache(join(tmpdir(), 'chroxy-9518-no-such-cache.json')), false)
    r.updateModels([{ value: 'claude-opus-5-5', displayName: 'Opus 5.5' }])
    assert.ok(r.getModels().some((m) => m.fullId === ID), 'precondition: the live row is retained')
    assert.equal(r.getModels().some((m) => m.fullId === `${ID}[1m]`), false)
  })

  it('a retained live row that can do 1M and learned the 200K tier keeps its [1m] variant', () => {
    const ID = 'claude-opus-4-1'
    const r = createModelsRegistry()
    r.updateModels([{ value: ID, displayName: 'Opus 4.1', contextWindow: 1_000_000 }])
    assert.ok(r.getModels().some((m) => m.fullId === `${ID}[1m]`), 'precondition: variant minted')
    assert.equal(r.updateContextWindow(ID, 200000), true)
    r.updateModels([{ value: 'claude-opus-5-5', displayName: 'Opus 5.5' }])
    assert.ok(r.getModels().some((m) => m.fullId === ID), 'precondition: the live row is retained')
    assert.ok(r.getModels().some((m) => m.fullId === `${ID}[1m]`), 'the partial refresh must not drop the choice')
  })

  it('a failed loadCache keeps the variant of a retained live row that can do 1M', () => {
    const ID = 'claude-opus-4-1'
    const r = createModelsRegistry()
    r.updateModels([{ value: ID, displayName: 'Opus 4.1', contextWindow: 1_000_000 }])
    assert.equal(r.updateContextWindow(ID, 200000), true)
    assert.equal(r.loadCache(join(tmpdir(), 'chroxy-9518-no-such-cache.json')), false)
    r.updateModels([{ value: 'claude-opus-5-5', displayName: 'Opus 5.5' }])
    assert.ok(r.getModels().some((m) => m.fullId === `${ID}[1m]`), 'the failed load must not wipe what the row can do')
  })

  it('a cache-only row retained in use with a learned window gets no variant from the heuristic', () => {
    const ID = 'claude-opus-4-1'
    dir = mkdtempSync(join(tmpdir(), 'chroxy-cache-learned-9518-'))
    const file = join(dir, 'models.json')
    const seeded = createModelsRegistry()
    seeded.updateModels([{ value: ID, displayName: 'Opus 4.1' }])
    assert.equal(seeded.saveCache(file), true)
    const r = createModelsRegistry({ resolveContextWindow: () => 1_000_000 })
    r.setInUseModelsProvider(() => [ID])
    assert.equal(r.loadCache(file), true)
    assert.equal(r.updateContextWindow(ID, 150000), true)
    r.updateModels([{ value: 'claude-opus-5-5', displayName: 'Opus 5.5' }])
    const kept = r.getModels().find((m) => m.fullId === ID)
    assert.ok(kept, 'precondition: the in-use cache row is retained')
    assert.equal(kept.contextWindow, 150000)
    assert.equal(r.getModels().some((m) => m.fullId === `${ID}[1m]`), false)
  })

  // What the registry offered before must not decide what it offers after a
  // reset or a successful cache load: the decisions equal a FRESH registry's.
  describe('stale capability never outlives a reset or a cache load', () => {
    const ID = 'claude-opus-4-1'
    const decisions = (r) => r.getModels().map((m) => `${m.fullId}@${m.contextWindow}`).sort()
    function cacheFile() {
      dir = mkdtempSync(join(tmpdir(), 'chroxy-cap-stale-9518-'))
      const file = join(dir, 'models.json')
      const seeded = createModelsRegistry()
      seeded.updateModels([{ value: ID, displayName: 'Opus 4.1' }])
      assert.equal(seeded.saveCache(file), true)
      return file
    }
    // The row returns from the cache with a learned window and no live report.
    function sequence(r, file) {
      r.setInUseModelsProvider(() => [ID])
      assert.equal(r.loadCache(file), true)
      assert.equal(r.updateContextWindow(ID, 150000), true)
      r.updateModels([{ value: 'claude-opus-5-5', displayName: 'Opus 5.5' }])
      return decisions(r)
    }
    const oneMillionLive = (r) => r.updateModels([{ value: ID, displayName: 'Opus 4.1', contextWindow: 1_000_000 }])

    it('after a successful loadCache', () => {
      const file = cacheFile()
      const fresh = sequence(createModelsRegistry(), file)
      const r = createModelsRegistry()
      oneMillionLive(r)
      assert.ok(r.getModels().some((m) => m.fullId === `${ID}[1m]`), 'precondition: it was 1M-capable')
      assert.deepEqual(sequence(r, file), fresh)
    })

    it('after resetModels', () => {
      const file = cacheFile()
      const fresh = sequence(createModelsRegistry(), file)
      const r = createModelsRegistry()
      oneMillionLive(r)
      r.resetModels()
      assert.deepEqual(sequence(r, file), fresh)
    })
  })
})

// #9562 — an overlay reload replays the live pass with what the provider
// REPORTED, so the learned window neither becomes the row's capability (which
// dropped its [1m] variant) nor survives under a displayed window that disagrees.
describe('an overlay reload keeps what a row can do and what it learned (#9562)', () => {
  const SEED = FALLBACK_MODELS.find((m) => m.fullId.startsWith('claude-sonnet-5') && !m.fullId.endsWith('[1m]') && m.contextWindow >= 1_000_000)
  const OTHER = { value: 'claude-opus-4-1', displayName: 'Opus 4.1' }
  const variantOf = (r, id = SEED.fullId) => r.getModels().find((m) => m.fullId === `${id}[1m]`)
  const baseOf = (r, id = SEED.fullId) => r.getModels().find((m) => m.fullId === id)
  const overlayLabel = () => new Map([['claude-extra-1', { fullId: 'claude-extra-1', shortId: 'extra', label: 'Extra Model' }]])
  const liveOneMillion = [OTHER, { value: SEED.fullId, displayName: 'Sonnet', contextWindow: 1_000_000 }]

  it('a live 1M base that learned 200K keeps its variant across an empty overlay reload', () => {
    const r = createModelsRegistry()
    r.updateModels(liveOneMillion)
    assert.ok(variantOf(r), 'precondition: variant minted')
    assert.equal(r.updateContextWindow(SEED.fullId, 200000), true)
    r.updateModels(liveOneMillion) // a refresh snapshots the row WITH its learned window
    assert.ok(variantOf(r), 'precondition: the refresh keeps the variant')
    r.applyOverlay(new Map())
    assert.ok(variantOf(r), 'the replay must not record the learned 200K as the capability')
    assert.equal(baseOf(r).contextWindow, 200000, 'the learned window still wins on display')
  })

  it('and across an overlay that only declares an unrelated row', () => {
    const r = createModelsRegistry()
    r.updateModels(liveOneMillion)
    assert.equal(r.updateContextWindow(SEED.fullId, 200000), true)
    r.updateModels(liveOneMillion)
    r.applyOverlay(overlayLabel())
    assert.equal(baseOf(r, 'claude-extra-1')?.label, 'Extra Model', 'precondition: the overlay applied')
    assert.ok(variantOf(r), 'the [1m] choice survives')
    assert.equal(baseOf(r).contextWindow, 200000)
  })

  it('a base the provider reports at 200K (heuristic 1M) still gets no variant after a replay', () => {
    const r = createModelsRegistry({ resolveContextWindow: () => 1_000_000 })
    r.updateModels([OTHER, { value: SEED.fullId, displayName: 'Sonnet', contextWindow: 200000 }])
    assert.equal(variantOf(r), undefined, 'precondition: no variant')
    r.applyOverlay(new Map())
    assert.equal(variantOf(r), undefined, 'replay, unlearned')
    assert.equal(r.updateContextWindow(SEED.fullId, 150000), true)
    r.updateModels([OTHER, { value: SEED.fullId, displayName: 'Sonnet', contextWindow: 200000 }])
    r.applyOverlay(overlayLabel())
    assert.equal(variantOf(r), undefined, 'replay, learned')
    assert.equal(baseOf(r).contextWindow, 150000)
  })

  it('a row the provider gave no window replays with the capability its live pass recorded', () => {
    const ID = 'claude-opus-4-1'
    // The metadata hook says 300K while the heuristic says 1M: a replay that
    // substituted the heuristic for the missing reported window would mint a variant.
    const r = createModelsRegistry({
      resolveContextWindow: () => 1_000_000,
      getModelMetadata: (id) => (id === ID ? { contextWindow: 300000 } : null),
    })
    r.updateModels([{ value: ID, displayName: 'Opus 4.1' }])
    assert.equal(baseOf(r, ID).contextWindow, 300000, 'precondition: the hook window')
    assert.equal(variantOf(r, ID), undefined, 'precondition: no variant')
    assert.equal(r.updateContextWindow(ID, 150000), true)
    r.updateModels([{ value: ID, displayName: 'Opus 4.1' }])
    r.applyOverlay(new Map())
    assert.equal(variantOf(r, ID), undefined, 'no capability may be invented')
    assert.equal(baseOf(r, ID).contextWindow, 150000)
  })

  it('a row the provider gave no window keeps a 1M variant it earned from the heuristic', () => {
    const ID = 'claude-opus-4-1'
    const r = createModelsRegistry({ resolveContextWindow: () => 1_000_000 })
    r.updateModels([{ value: ID, displayName: 'Opus 4.1' }])
    assert.ok(variantOf(r, ID), 'precondition: variant minted')
    assert.equal(r.updateContextWindow(ID, 200000), true)
    r.updateModels([{ value: ID, displayName: 'Opus 4.1' }])
    r.applyOverlay(new Map())
    assert.ok(variantOf(r, ID), 'same capability as the live pass')
  })

  it('a retained live row replays with its original reported window, not the learned one', () => {
    const r = createModelsRegistry()
    r.updateModels(liveOneMillion)
    assert.equal(r.updateContextWindow(SEED.fullId, 200000), true)
    r.updateModels([OTHER, { value: 'claude-opus-5-5', displayName: 'Opus 5.5' }])
    assert.ok(baseOf(r), 'precondition: the live row is retained')
    r.applyOverlay(new Map())
    assert.ok(variantOf(r), 'the retained row still replays as 1M-capable')
  })

  it('a retained row the provider reported at 200K (heuristic 1M) replays without a variant', () => {
    const ID = 'claude-opus-4-1'
    const r = createModelsRegistry({ resolveContextWindow: () => 1_000_000 })
    r.updateModels([{ value: ID, displayName: 'Opus 4.1', contextWindow: 200000 }])
    assert.equal(variantOf(r, ID), undefined, 'precondition: no variant')
    r.updateModels([{ value: 'claude-opus-5-5', displayName: 'Opus 5.5' }])
    assert.ok(baseOf(r, ID), 'precondition: the row is retained by the partial refresh')
    r.applyOverlay(new Map())
    assert.ok(baseOf(r, ID), 'the row survives the replay')
    assert.equal(variantOf(r, ID), undefined, 'a lost reported window must not fall back to the heuristic 1M')
  })

  it('a retained row the provider reported at 1M (heuristic 200K) that learned 200K keeps its variant on replay', () => {
    const ID = 'claude-opus-4-1'
    const r = createModelsRegistry({ resolveContextWindow: () => 200000 })
    r.updateModels([{ value: ID, displayName: 'Opus 4.1', contextWindow: 1_000_000 }])
    assert.ok(variantOf(r, ID), 'precondition: variant minted')
    assert.equal(r.updateContextWindow(ID, 200000), true)
    r.updateModels([{ value: 'claude-opus-5-5', displayName: 'Opus 5.5' }])
    assert.ok(baseOf(r, ID), 'precondition: the row is retained')
    assert.ok(variantOf(r, ID), 'precondition: the partial refresh keeps the variant')
    r.applyOverlay(new Map())
    assert.ok(variantOf(r, ID), 'a lost reported window must not fall back to the heuristic 200K')
  })

  it('a refresh where the provider reports NO window replaces what the earlier refresh reported', () => {
    const ID = 'claude-opus-4-1'
    const r = createModelsRegistry({ resolveContextWindow: () => 200000 })
    r.updateModels([{ value: ID, displayName: 'Opus 4.1', contextWindow: 1_000_000 }])
    assert.ok(variantOf(r, ID), 'precondition: reported 1M mints a variant')
    r.updateModels([{ value: ID, displayName: 'Opus 4.1' }])
    assert.equal(variantOf(r, ID), undefined, 'precondition: no window now, heuristic 200K, no variant')
    r.applyOverlay(new Map())
    assert.equal(variantOf(r, ID), undefined, 'the replay must not resurrect the earlier 1M report')
  })

  it('a window learned on a [1m] variant row itself survives an overlay reload', () => {
    const ID = 'claude-opus-4-1'
    dir = mkdtempSync(join(tmpdir(), 'chroxy-variant-window-9562-'))
    const file = join(dir, 'models.json')
    const seeded = createModelsRegistry()
    seeded.updateModels([{ value: ID, displayName: 'Opus 4.1', contextWindow: 1_000_000 }])
    assert.ok(variantOf(seeded, ID), 'precondition: variant minted')
    assert.equal(seeded.saveCache(file), true)
    // Cache-warmed, no refresh yet: the overlay reload rebuilds the variant row from the cache.
    const r = createModelsRegistry()
    assert.equal(r.loadCache(file), true)
    assert.equal(r.updateContextWindow(`${ID}[1m]`, 900000), true)
    assert.equal(variantOf(r, ID).contextWindow, 900000, 'precondition: learned on the variant')
    r.applyOverlay(new Map())
    assert.equal(variantOf(r, ID)?.contextWindow, 900000, 'the variant keeps what it learned')
  })

  it('a seed row: relearning the seed window after an overlay reload is not a no-op, and no refresh resurrects the override', () => {
    const r = createModelsRegistry()
    assert.equal(r.updateContextWindow(SEED.fullId, 150000), true)
    r.applyOverlay(new Map())
    assert.equal(baseOf(r).contextWindow, 150000, 'the learned window and the display agree after the reload')
    assert.equal(r.updateContextWindow(SEED.fullId, SEED.contextWindow), true, 'relearning the seed window must register')
    r.updateModels([OTHER])
    assert.equal(baseOf(r).contextWindow, SEED.contextWindow, 'the next refresh shows the seed window')
    assert.ok(variantOf(r))
  })

  it('a live row: the same sequence never resurrects the override', () => {
    const r = createModelsRegistry()
    r.updateModels(liveOneMillion)
    assert.equal(r.updateContextWindow(SEED.fullId, 150000), true)
    r.updateModels(liveOneMillion)
    r.applyOverlay(new Map())
    assert.equal(baseOf(r).contextWindow, 150000)
    assert.ok(variantOf(r), 'the variant survives')
    assert.equal(r.updateContextWindow(SEED.fullId, 1_000_000), true)
    r.updateModels(liveOneMillion)
    assert.equal(baseOf(r).contextWindow, 1_000_000)
    assert.ok(variantOf(r))
  })

  it('a row with no capability entry is still denied, replay or not', () => {
    const ID = 'claude-opus-4-1'
    dir = mkdtempSync(join(tmpdir(), 'chroxy-cap-none-9562-'))
    const file = join(dir, 'models.json')
    const seeded = createModelsRegistry()
    seeded.updateModels([{ value: ID, displayName: 'Opus 4.1' }])
    assert.equal(seeded.saveCache(file), true)
    const r = createModelsRegistry({ resolveContextWindow: () => 1_000_000 })
    r.setInUseModelsProvider(() => [ID])
    assert.equal(r.loadCache(file), true)
    assert.equal(r.updateContextWindow(ID, 150000), true)
    r.updateModels([{ value: 'claude-opus-5-5', displayName: 'Opus 5.5' }])
    r.applyOverlay(new Map())
    assert.equal(variantOf(r, ID), undefined)
  })
})

// #9513 — `offered` from the getModelMetadata hook never reaches a row, while
// the hook's other fields (here `label`) still do.
describe('a hook-supplied offered never reaches a row (#9513)', () => {
  it('no row carries offered, seed and synthesized [1m] rows included', () => {
    const r = createModelsRegistry({ getModelMetadata: () => ({ offered: false, label: 'Hooked' }) })
    r.updateModels([{ value: 'claude-opus-4-1', displayName: 'Opus 4.1' }])
    const rows = r.getModels()
    const variants = rows.filter((m) => m.fullId.endsWith('[1m]'))
    assert.ok(variants.length > 0, 'precondition: a synthesized variant exists')
    assert.ok(rows.length > 1, 'precondition: seed rows unioned')
    const marked = rows.filter((m) => 'offered' in m).map((m) => m.fullId)
    assert.deepEqual(marked, [])
    assert.ok(variants.every((m) => m.label === 'Hooked'), 'the hook label still reaches a synthesized row')
  })
})
