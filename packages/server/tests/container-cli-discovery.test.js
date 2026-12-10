import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  discoverContainerClaude,
  NPM_CLAUDE_CLI_SUFFIX,
} from '../src/environments/backends/container-cli-discovery.js'
import { DockerSdkSession } from '../src/docker-sdk-session.js'
import { DockerBackend, DEFAULT_CONTAINER_CLI_PATH } from '../src/environments/backends/docker.js'

const NPM_CLI = `/usr/local/${NPM_CLAUDE_CLI_SUFFIX}`

/**
 * Fake container filesystem: `files` is the set of existing paths, `onPath` is
 * what `command -v claude` resolves (null: not found), `prefix` is `npm prefix -g`.
 */
const exitErr = (code) => Object.assign(new Error(`exit ${code}`), { code })

function fakeContainer({ files = [], onPath = null, prefix = '/usr/local', noTooling = false } = {}) {
  const calls = []
  const exec = async (argv) => {
    calls.push(argv)
    if (noTooling && argv[0] !== 'npm') throw Object.assign(new Error('executable file not found'), { code: 'ENOENT' })
    if (argv[0] === 'sh') {
      assert.equal(argv[2], 'command -v claude || exit 1')
      if (onPath) return `${onPath}\n`
      throw exitErr(1)
    }
    if (argv[0] === 'npm') {
      if (prefix) return `${prefix}\n`
      throw exitErr(127)
    }
    if (argv[0] === 'test') {
      if (files.includes(argv[2])) return ''
      throw exitErr(1)
    }
    throw new Error(`unexpected ${argv.join(' ')}`)
  }
  return { exec, calls }
}

describe('discoverContainerClaude (#9003)', () => {
  it('finds a native-binary-only image via command -v claude', async () => {
    const { exec } = fakeContainer({ onPath: '/usr/local/bin/claude', files: [] })
    const path = await discoverContainerClaude({ exec, configuredPath: DEFAULT_CONTAINER_CLI_PATH })
    assert.equal(path, '/usr/local/bin/claude')
  })

  it('finds a cli.js-only image via the npm prefix', async () => {
    const { exec } = fakeContainer({ prefix: '/opt/npm', files: [`/opt/npm/${NPM_CLAUDE_CLI_SUFFIX}`] })
    const path = await discoverContainerClaude({ exec, configuredPath: DEFAULT_CONTAINER_CLI_PATH })
    assert.equal(path, `/opt/npm/${NPM_CLAUDE_CLI_SUFFIX}`)
  })

  it('prefers PATH over the npm cli.js when both exist', async () => {
    const { exec } = fakeContainer({ onPath: '/usr/local/bin/claude', files: [NPM_CLI] })
    assert.equal(await discoverContainerClaude({ exec, configuredPath: 'x' }), '/usr/local/bin/claude')
  })

  it('falls back to the configured path last, when it exists', async () => {
    const { exec } = fakeContainer({ prefix: null, files: ['/custom/claude-cli.js'] })
    const path = await discoverContainerClaude({ exec, configuredPath: '/custom/claude-cli.js' })
    assert.equal(path, '/custom/claude-cli.js')
  })

  it('rejects a command -v result that is not an absolute claude path', async () => {
    const { exec } = fakeContainer({ onPath: '/usr/local', prefix: '/usr/local', files: [NPM_CLI] })
    assert.equal(await discoverContainerClaude({ exec, configuredPath: 'x' }), NPM_CLI)
  })

  it('throws naming every location tried when none is found', async () => {
    const { exec } = fakeContainer({ files: [] })
    await assert.rejects(
      discoverContainerClaude({ exec, configuredPath: '/custom/claude-cli.js' }),
      (err) => {
        assert.match(err.message, /Claude Code not found in container/)
        assert.match(err.message, /command -v claude/)
        assert.ok(err.message.includes(NPM_CLI))
        assert.ok(err.message.includes('/custom/claude-cli.js'))
        return true
      },
    )
  })

  it('names the unavailable npm prefix when npm is missing', async () => {
    const { exec } = fakeContainer({ prefix: null, files: [] })
    await assert.rejects(
      discoverContainerClaude({ exec, configuredPath: '/c.js' }),
      /npm prefix unavailable/,
    )
  })

  it('runs only argv arrays with constant shell text (no interpolation)', async () => {
    const { exec, calls } = fakeContainer({ prefix: '/weird; rm -rf /', files: [] })
    await discoverContainerClaude({ exec, configuredPath: '/c; echo hi' }).catch(() => {})
    for (const argv of calls) {
      if (argv[0] === 'sh') assert.deepEqual(argv, ['sh', '-c', 'command -v claude || exit 1'])
      else assert.ok(['npm', 'test'].includes(argv[0]))
    }
  })

  it('caches per key: a second discovery does not re-probe', async () => {
    const { exec, calls } = fakeContainer({ onPath: '/usr/local/bin/claude' })
    const cache = new Map()
    const opts = { exec, configuredPath: 'x', cacheKey: 'ctr-1', cache }
    await discoverContainerClaude(opts)
    const probes = calls.length
    assert.equal(await discoverContainerClaude(opts), '/usr/local/bin/claude')
    assert.equal(calls.length, probes)
    await discoverContainerClaude({ ...opts, cacheKey: 'ctr-2' })
    assert.ok(calls.length > probes, 'a different environment is probed')
  })

  it('does not cache a failed discovery', async () => {
    const { exec } = fakeContainer({ files: [] })
    const cache = new Map()
    await assert.rejects(discoverContainerClaude({ exec, configuredPath: 'x', cacheKey: 'c', cache }))
    assert.equal(cache.size, 0)
  })
})

describe('inconclusive probes fall back to the configured path (#9003)', () => {
  it('distroless image (no sh/test): returns the default path, no throw', async () => {
    const { exec } = fakeContainer({ noTooling: true })
    const warnings = []
    const path = await discoverContainerClaude({ exec, configuredPath: DEFAULT_CONTAINER_CLI_PATH, warn: (m) => warnings.push(m) })
    assert.equal(path, DEFAULT_CONTAINER_CLI_PATH)
    assert.equal(warnings.length, 1)
  })

  it('a timed-out probe is inconclusive, not a "missing" verdict', async () => {
    const exec = async () => { throw Object.assign(new Error('timed out'), { killed: true, code: null }) }
    assert.equal(await discoverContainerClaude({ exec, configuredPath: '/c.js' }), '/c.js')
  })

  it('exit 127 from the probes is inconclusive', async () => {
    const exec = async () => { throw exitErr(127) }
    assert.equal(await discoverContainerClaude({ exec, configuredPath: '/c.js' }), '/c.js')
  })

  it('does not cache an unprobed fallback', async () => {
    const { exec } = fakeContainer({ noTooling: true })
    const cache = new Map()
    await discoverContainerClaude({ exec, configuredPath: '/c.js', cacheKey: 'k', cache })
    assert.equal(cache.size, 0)
  })

  it('all probes ran and said no: throws with the locations', async () => {
    const { exec } = fakeContainer({ files: [] })
    await assert.rejects(discoverContainerClaude({ exec, configuredPath: DEFAULT_CONTAINER_CLI_PATH }), /Looked in: .*command -v claude/)
  })
})

describe('dash and npm probe semantics (#9003)', () => {
  // dash: `command -v claude` alone exits 127; the script's `|| exit 1` makes it 1.
  function dashContainer({ npmError = exitErr(127) } = {}) {
    return async (argv) => {
      if (argv[0] === 'sh') throw exitErr(1)
      if (argv[0] === 'npm') throw npmError
      if (argv[0] === 'test') throw exitErr(1)
      throw new Error('unexpected')
    }
  }

  it('sh present, no claude, no npm: throws (definitive miss)', async () => {
    await assert.rejects(
      discoverContainerClaude({ exec: dashContainer(), configuredPath: DEFAULT_CONTAINER_CLI_PATH }),
      /Looked in: .*command -v claude/,
    )
  })

  it('sh present but npm prefix times out: inconclusive, falls back', async () => {
    const exec = dashContainer({ npmError: Object.assign(new Error('timed out'), { killed: true, code: null }) })
    const warnings = []
    assert.equal(await discoverContainerClaude({ exec, configuredPath: '/c.js', warn: (m) => warnings.push(m) }), '/c.js')
    assert.equal(warnings.length, 1)
  })

  it('missing sh (docker 127) stays inconclusive even when npm also 127s', async () => {
    const exec = async () => { throw exitErr(127) }
    assert.equal(await discoverContainerClaude({ exec, configuredPath: '/c.js' }), '/c.js')
  })
})

describe('DockerBackend._discoverCliPath (#9003)', () => {
  function backendFor(container) {
    const execFile = (_cmd, args, opts, cb) => {
      if (typeof opts === 'function') cb = opts
      if (args.includes('install')) { cb(null, '', ''); return }
      const argv = args.slice(2) // drop `exec <id>`
      container.exec(argv).then((out) => cb(null, out, ''), (err) => cb(err, '', ''))
    }
    return new DockerBackend({ _execFile: execFile })
  }

  it('returns a native binary path (no cli.js in the image)', async () => {
    const backend = backendFor(fakeContainer({ onPath: '/usr/local/bin/claude' }))
    assert.equal(await backend._discoverCliPath('ctr-a'), '/usr/local/bin/claude')
  })

  it('returns the npm cli.js for a cli.js-only image', async () => {
    const backend = backendFor(fakeContainer({ files: [NPM_CLI] }))
    assert.equal(await backend._discoverCliPath('ctr-b'), NPM_CLI)
  })

  it('rejects with the locations tried for an image with neither', async () => {
    const backend = backendFor(fakeContainer({ files: [] }))
    await assert.rejects(backend._discoverCliPath('ctr-c'), /Claude Code not found in container.*command -v claude/)
  })

  it('does not re-probe a container it already discovered', async () => {
    const container = fakeContainer({ onPath: '/usr/local/bin/claude' })
    const backend = backendFor(container)
    await backend._discoverCliPath('ctr-d')
    const probes = container.calls.length
    await backend._discoverCliPath('ctr-d')
    assert.equal(container.calls.length, probes)
  })
})

describe('DockerSdkSession external-container discovery (#9003)', () => {
  function sessionFor(container, containerId) {
    const session = new DockerSdkSession({
      cwd: '/tmp/work',
      containerId,
      stateFilePath: join(mkdtempSync(join(tmpdir(), 'dsd-')), 'state.json'),
    })
    session._execInContainer = container.exec
    return session
  }
  const discover = (session) => new Promise((resolve, reject) => {
    session._discoverCliPath((err) => (err ? reject(err) : resolve(session._containerCliPath)))
  })

  it('discovers a native binary and executes it directly', async () => {
    const session = sessionFor(fakeContainer({ onPath: '/usr/local/bin/claude' }), 'ext-native')
    assert.equal(await discover(session), '/usr/local/bin/claude')
    session.removeAllListeners()
  })

  it('discovers cli.js on a cli.js-only image', async () => {
    const session = sessionFor(fakeContainer({ files: [NPM_CLI] }), 'ext-js')
    assert.equal(await discover(session), NPM_CLI)
    session.removeAllListeners()
  })

  it('errors naming the locations when neither exists', async () => {
    const session = sessionFor(fakeContainer({ files: [] }), 'ext-none')
    await assert.rejects(discover(session), /Looked in: .*command -v claude/)
    session.removeAllListeners()
  })

  it('a second session on the same container does not re-probe', async () => {
    const container = fakeContainer({ onPath: '/usr/local/bin/claude' })
    const first = sessionFor(container, 'ext-shared')
    await discover(first)
    const probes = container.calls.length
    const second = sessionFor(container, 'ext-shared')
    assert.equal(await discover(second), '/usr/local/bin/claude')
    assert.equal(container.calls.length, probes)
    first.removeAllListeners()
    second.removeAllListeners()
  })

  it('start() on an external container with nothing installed emits cli_not_found and destroys', async () => {
    const session = sessionFor(fakeContainer({ files: [] }), 'ext-start-none')
    session._verifyContainer = (cb) => cb(null)
    const errors = []
    session.on('error', (e) => errors.push(e))
    let destroyed = false
    session.destroy = () => { destroyed = true }
    session.start()
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(errors.length, 1)
    assert.equal(errors[0].code, 'cli_not_found')
    assert.match(errors[0].message, /Looked in:/)
    assert.ok(destroyed)
  })

  it('destroy() evicts the cache for an external container, so it is re-probed', async () => {
    const container = fakeContainer({ onPath: '/usr/local/bin/claude' })
    const first = sessionFor(container, 'ext-evict')
    await discover(first)
    first.destroy()
    const probes = container.calls.length
    const second = sessionFor(container, 'ext-evict')
    await discover(second)
    assert.ok(container.calls.length > probes)
    second.destroy()
  })

  it('a 127 exit from the spawned claude evicts the cache', async () => {
    const container = fakeContainer({ onPath: '/usr/local/bin/claude' })
    const session = sessionFor(container, 'ext-spawn-fail')
    await discover(session)
    const proc = new EventEmitter()
    session._backend = { streamCliInEnvironment: () => proc }
    session._createSpawnCallback()({ command: 'claude', args: [], cwd: '/tmp', env: {} })
    proc.emit('exit', 127)
    const probes = container.calls.length
    await discover(sessionFor(container, 'ext-spawn-fail'))
    assert.ok(container.calls.length > probes)
    session.removeAllListeners()
  })
})
