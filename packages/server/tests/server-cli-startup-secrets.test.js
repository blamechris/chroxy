import { describe, it, mock, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { CHROXY_SECRET_DENYLIST } from '../src/utils/spawn-env.js'

// The mocked host-metadata call records which denylist names (in any ASCII
// letter case) are still in process.env when `startCliServer` reaches it, and
// stops startup there.
const SENTINEL = new Error('stop startup here')

describe('startCliServer environment at startup', () => {
  let saved
  let observed
  let handle

  beforeEach(() => {
    saved = {}
    for (const k of [...CHROXY_SECRET_DENYLIST, 'Api_Token', 'CHROXY_NO_FILE_LOGGING']) saved[k] = process.env[k]
    process.env.API_TOKEN = ['fixture', 'api', 'value'].join('-')
    process.env.CHROXY_INGEST_SECRET = ['fixture', 'ingest', 'value'].join('-')
    process.env.Api_Token = ['fixture', 'mixed', 'value'].join('-')
    process.env.CHROXY_NO_FILE_LOGGING = '1'
    observed = null
  })

  afterEach(() => {
    handle?.restore()
    handle = null
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })

  it('neither secret name is in process.env when the first host-metadata call runs', async () => {
    const real = await import('../src/chroxy-host-metadata.js')
    handle = mock.module('../src/chroxy-host-metadata.js', {
      namedExports: {
        ...real,
        getChroxyHostEnv: () => {
          observed = Object.keys(process.env).filter((k) => {
            const folded = k.toUpperCase()
            return CHROXY_SECRET_DENYLIST.some((name) => name.toUpperCase() === folded)
          })
          throw SENTINEL
        },
      },
    })
    const { startCliServer } = await import('../src/server-cli.js')
    await assert.rejects(() => startCliServer({}), (err) => err === SENTINEL)
    assert.ok(observed !== null, 'the host-metadata collaborator ran')
    assert.deepEqual(observed, [])
  })
})
