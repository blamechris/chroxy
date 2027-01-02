import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, symlinkSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { generateServiceWrapper } from '../src/service.js'
import * as keychain from '../src/keychain.js'
import { TokenManager } from '../src/token-manager.js'
import { DISCOVERY_PROTOCOL, connectionForEndpoint } from '../src/discovery-publisher.js'
import { writeFileRestricted } from '../src/platform.js'

let keychainToken, keychainError, keychainMissing, keychainReads
mock.module('../src/keychain.js', {
  namedExports: {
    ...keychain,
    isKeychainAvailable: () => !keychainMissing,
    getToken: () => {
      keychainReads++
      if (keychainError === 'throw') throw new Error('Keychain read failed')
      return keychainError ? null : keychainToken
    },
    getTokenStatus: () => keychainError
      ? { status: 'error' }
      : { status: keychainToken ? 'found' : 'absent', value: keychainToken },
  },
})
const { API_TOKEN_EXPLICIT, API_TOKEN_KEYCHAIN_HASH, mergeConfig, validateConfig } = await import('../src/config.js')
const { loadAndMergeConfig } = await import('../src/cli/shared.js')
const { Supervisor } = await import('../src/supervisor.js')
const { loadChildConfig } = await import('../src/server-cli-child.js')
const { buildTokenPersistCallback, resolveStartupApiToken } = await import('../src/server-cli.js')

class FakeSupervisor extends Supervisor {
  children = []
  qrs = []
  _fork(script, args, opts) {
    const child = new EventEmitter()
    child.pid = 12345
    child.send = () => {}
    child.kill = () => {}
    child.env = opts.env
    this.children.push(child)
    return child
  }
  _startStandbyServer() {}
  _stopStandbyServer() {}
  _registerSignals() {}
  _stdoutIsTerminal() { return true }
  async _displayQr(url) { this.qrs.push(url) }
  async _waitForTunnel() {}
  _createTunnel() {
    const tunnel = new EventEmitter()
    tunnel.start = async () => ({ wsUrl: 'wss://initial.example', httpUrl: 'https://initial.example' })
    tunnel.stop = async () => {}
    return tunnel
  }
}

const envNames = ['API_TOKEN', 'CHROXY_TOKEN_EXPLICIT', 'CHROXY_KEYCHAIN_TOKEN_HASH', 'CHROXY_CONFIG_DIR', 'PORT', 'CHROXY_DAEMON', 'CHROXY_SUPERVISED']
function withEnv(values, fn) {
  const previous = Object.fromEntries(envNames.map(name => [name, process.env[name]]))
  try {
    for (const name of envNames) {
      if (values[name] === undefined) delete process.env[name]
      else process.env[name] = values[name]
    }
    return fn()
  } finally {
    for (const name of envNames) {
      if (previous[name] === undefined) delete process.env[name]
      else process.env[name] = previous[name]
    }
  }
}

describe('supervised saved token resolution', () => {
  let dir, file, previous, supervisors, managers, output, originalWrite
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'chroxy-saved-token-'))
    file = join(dir, 'config.json')
    previous = Object.fromEntries(envNames.map(name => [name, process.env[name]]))
    delete process.env.API_TOKEN
    delete process.env.CHROXY_TOKEN_EXPLICIT
    delete process.env.CHROXY_DAEMON
    delete process.env.CHROXY_SUPERVISED
    process.env.CHROXY_CONFIG_DIR = dir
    keychainToken = null
    keychainError = false
    keychainMissing = false
    keychainReads = 0
    supervisors = []
    managers = []
    output = []
    originalWrite = process.stdout.write
    process.stdout.write = function (chunk, ...args) {
      if (typeof chunk === 'string') { output.push(chunk); return true }
      return originalWrite.call(this, chunk, ...args)
    }
    save('initial-token')
  })
  afterEach(() => {
    for (const s of supervisors) {
      s._shuttingDown = true
      clearTimeout(s._restartTimer)
      clearInterval(s._heartbeatInterval)
      clearTimeout(s._publishRetryTimer)
      s._legacyDiscoveryWatcher?.()
    }
    for (const manager of managers) manager.destroy()
    process.stdout.write = originalWrite
    for (const name of envNames) {
      if (previous[name] === undefined) delete process.env[name]
      else process.env[name] = previous[name]
    }
    rmSync(dir, { recursive: true, force: true })
  })
  function save(token) { writeFileSync(file, JSON.stringify({ apiToken: token, port: 54321 })) }
  function setup(cliToken) {
    const config = withEnv({ CHROXY_CONFIG_DIR: dir }, () => mergeConfig({
      fileConfig: JSON.parse(readFileSync(file, 'utf8')),
      cliOverrides: cliToken ? { apiToken: cliToken } : {},
    }))
    const s = new FakeSupervisor(config)
    s._log = { info() {}, error() {}, warn() {} }
    supervisors.push(s)
    return s
  }
  function resolved(child) {
    return withEnv(child.env, () => resolveStartupApiToken({ config: loadChildConfig(), noAuth: false }))
  }
  function replacement(s) {
    const child = s._child
    child.emit('exit', 1)
    s.startChild()
    return s._child
  }
  function persist(storage, extra = {}) {
    return buildTokenPersistCallback({
      configFile: file,
      _isKeychainAvailable: () => storage === 'keychain',
      _setToken: token => { keychainToken = token },
      logger: { error() {}, warn() {} },
      ...extra,
    })
  }

  const hash = token => createHash('sha256').update(token).digest('hex')

  it('a matching replacement hash selects the saved token without reading the keychain', () => {
    process.env.API_TOKEN = 'wrapper-token'
    keychainError = 'throw'
    const fileConfig = { apiToken: 'saved-token', apiTokenReplacesKeychainHash: hash('wrapper-token') }
    assert.equal(validateConfig(fileConfig).valid, true)
    const config = mergeConfig({ fileConfig })
    assert.equal(config.apiToken, 'saved-token')
    assert.equal(config[API_TOKEN_EXPLICIT], false)
    assert.equal(keychainReads, 0)
    assert.equal(mergeConfig({ fileConfig, configFilePath: join(dir, 'selected.json') })[API_TOKEN_EXPLICIT], false)
    for (const marker of [undefined, hash('another-token'), 'invalid']) {
      const other = mergeConfig({ fileConfig: { ...fileConfig, apiTokenReplacesKeychainHash: marker } })
      assert.equal(other.apiToken, 'wrapper-token')
      assert.equal(other[API_TOKEN_EXPLICIT], true)
    }
    process.env.CHROXY_DAEMON = '1'
    writeFileSync(file, JSON.stringify(fileConfig))
    const cliConfig = mergeConfig({ fileConfig, cliOverrides: { apiToken: 'cli-token' } })
    assert.equal(cliConfig.apiToken, 'cli-token')
    const s = new FakeSupervisor(cliConfig)
    supervisors.push(s)
    s.startChild()
    assert.equal(resolved(replacement(s)), 'cli-token')
    assert.equal(s._child.env.CHROXY_TOKEN_EXPLICIT, '1')
  })

  it('supervised children retain the wrapper hash when the keychain cannot be read', () => {
    save(undefined)
    keychainError = true
    process.env.API_TOKEN = 'wrapper-token'
    process.env.CHROXY_DAEMON = '1'
    const s = new FakeSupervisor(loadAndMergeConfig({ config: file }))
    supervisors.push(s)
    s.startChild()
    const fallback = child => withEnv(child.env, () => {
      const config = loadChildConfig()
      return buildTokenPersistCallback({
        configFile: file, keychainTokenHash: config[API_TOKEN_KEYCHAIN_HASH],
        _isKeychainAvailable: () => false,
      })
    })
    fallback(s._child)('first-token')
    const child = replacement(s)
    assert.equal(resolved(child), 'first-token')
    assert.equal(child.env.CHROXY_TOKEN_EXPLICIT, '0')
    assert.equal(withEnv(child.env, () => loadChildConfig()[API_TOKEN_EXPLICIT]), false)
    assert.equal(withEnv(child.env, () => loadChildConfig()[API_TOKEN_KEYCHAIN_HASH]), hash('wrapper-token'))
    fallback(child)('second-token')
    assert.equal(resolved(replacement(s)), 'second-token')
    assert.equal(JSON.parse(readFileSync(file)).apiTokenReplacesKeychainHash, hash('wrapper-token'))
  })

  it('a generated service script selects saved tokens across two fallbacks and a confirmed save', { skip: process.platform === 'win32' }, () => {
    const security = join(dir, 'security')
    const store = join(dir, 'keychain-token')
    writeFileSync(store, 'wrapper-token')
    writeFileSync(security, '#!/bin/sh\n[ "$5" = "api-token" ] || exit 1\ncat "$TEST_KEYCHAIN_FILE"\n', { mode: 0o700 })
    const probe = join(dir, 'probe.mjs')
    const source = name => new URL(`../src/${name}`, import.meta.url).href
    writeFileSync(probe, `
      import { loadAndMergeConfig } from ${JSON.stringify(source('cli/shared.js'))}
      import { API_TOKEN_EXPLICIT, API_TOKEN_KEYCHAIN_HASH } from ${JSON.stringify(source('config.js'))}
      import { buildTokenPersistCallback, resolveStartupApiToken, takeStartupSecrets } from ${JSON.stringify(source('server-cli.js'))}
      const config = loadAndMergeConfig({ config: process.env.CHROXY_CONFIG_DIR + '/config.json' })
      const envApiToken = takeStartupSecrets()
      const chosen = resolveStartupApiToken({ config, envApiToken, noAuth: false })
      if (process.env.TEST_SAVE_TOKEN) buildTokenPersistCallback({
        configFile: process.env.CHROXY_CONFIG_DIR + '/config.json',
        keychainTokenHash: config[API_TOKEN_KEYCHAIN_HASH],
        _isKeychainAvailable: () => true,
        _getToken: () => process.env.TEST_CONFIRMED === '1' ? process.env.TEST_SAVE_TOKEN : null,
        _setToken: () => {},
      })(process.env.TEST_SAVE_TOKEN, { reason: 'revoke' })
      console.log(JSON.stringify({ chosen, explicit: config[API_TOKEN_EXPLICIT] }))
    `)
    const wrapper = join(dir, 'start.sh')
    const generated = generateServiceWrapper({ nodePath: process.execPath, chroxyBin: probe, pathValue: process.env.PATH, configDirEnv: dir })
    assert.ok(generated.includes('/usr/bin/security '))
    writeFileSync(wrapper, generated.replaceAll('/usr/bin/security ', `'${security}' `))
    const run = (token, confirmed = false) => JSON.parse(execFileSync('/bin/sh', [wrapper], {
      env: { ...process.env, API_TOKEN: '', TEST_KEYCHAIN_FILE: store, TEST_SAVE_TOKEN: token || '', TEST_CONFIRMED: confirmed ? '1' : '0', CHROXY_DISABLE_KEYCHAIN: '1' },
      encoding: 'utf8', timeout: 15000,
    }).trim().split('\n').at(-1))
    save(undefined)
    assert.equal(run('first-file-token').chosen, 'wrapper-token')
    assert.deepEqual(run('second-file-token'), { chosen: 'first-file-token', explicit: false })
    assert.deepEqual(run(), { chosen: 'second-file-token', explicit: false })
    keychainError = true
    process.env.CHROXY_DAEMON = '1'
    process.env.API_TOKEN = 'wrapper-token'
    const config = loadAndMergeConfig({ config: file })
    const s = new FakeSupervisor(config)
    supervisors.push(s)
    s.startChild()
    assert.equal(resolved(s._child), 'second-file-token')
    assert.equal(s._child.env.CHROXY_TOKEN_EXPLICIT, '0')
    assert.equal(resolved(replacement(s)), 'second-file-token')
    assert.equal(run('confirmed-token', true).chosen, 'second-file-token')
    const saved = JSON.parse(readFileSync(file))
    assert.equal(saved.apiToken, undefined)
    assert.equal(saved.apiTokenReplacesKeychainHash, undefined)
    writeFileSync(store, 'confirmed-token')
    assert.equal(run().chosen, 'confirmed-token')
  })

  for (const storage of ['file', 'keychain']) {
    for (const reason of ['revoke', 'scheduled']) {
      it(`${storage} ${reason}: the next child and a new start use the saved token`, async () => {
        if (storage === 'keychain') { keychainToken = 'initial-token'; save(undefined) }
        const s = setup()
        s.startChild()
        assert.equal(resolved(s._child), 'initial-token')
        const manager = new TokenManager({ token: 'initial-token', onPersist: persist(storage) })
        managers.push(manager)
        let event
        manager.on('token_rotated', value => { event = value })
        const next = reason === 'revoke' ? manager.revoke() : manager.rotate()
        assert.equal(manager.currentToken, next)
        await event.persisted
        const child = replacement(s)
        assert.equal(Object.hasOwn(child.env, 'API_TOKEN'), false)
        assert.equal(resolved(child), next)
        const fresh = setup()
        fresh.startChild()
        assert.equal(resolved(fresh._child), next)
        assert.equal(Object.hasOwn(fresh._child.env, 'API_TOKEN'), false)
      })

      it(`${storage} ${reason}: an explicit launch yields to a saved change before IPC`, async () => {
        if (storage === 'keychain') { keychainToken = 'initial-token'; save(undefined) }
        const s = setup('explicit-token')
        s.startChild()
        assert.equal(resolved(s._child), 'explicit-token')
        persist(storage)('newer-token', { reason })
        assert.equal(resolved(replacement(s)), 'newer-token')
        assert.equal(Object.hasOwn(s._child.env, 'API_TOKEN'), false)
        const fresh = setup()
        fresh.startChild()
        assert.equal(resolved(fresh._child), 'newer-token')
      })
    }
  }

  it('merge provenance survives the CLI compatibility environment copy', () => {
    const config = loadAndMergeConfig({ config: file })
    assert.equal(process.env.API_TOKEN, 'initial-token')
    assert.equal(config[API_TOKEN_EXPLICIT], false)
    const s = new FakeSupervisor(config)
    supervisors.push(s)
    s.startChild()
    assert.equal(Object.hasOwn(s._child.env, 'API_TOKEN'), false)
    assert.equal(s._child.env.CHROXY_TOKEN_EXPLICIT, '0')
    assert.equal(withEnv(s._child.env, () => loadChildConfig()[API_TOKEN_EXPLICIT]), false)
  })

  for (const saved of [undefined, 'default-token']) {
    it(`a selected config token reaches the child with ${saved ? 'a different' : 'no'} default token`, () => {
      save(saved)
      const other = join(dir, 'other.json')
      writeFileSync(other, JSON.stringify({ apiToken: 'selected-token' }))
      const config = loadAndMergeConfig({ config: other })
      assert.equal(config[API_TOKEN_EXPLICIT], true)
      const s = new FakeSupervisor(config)
      supervisors.push(s)
      s.startChild()
      assert.equal(resolved(s._child), 'selected-token')
      assert.equal(s._child.env.CHROXY_TOKEN_EXPLICIT, '1')
    })
  }

  it('a selected path resolving to config.json keeps saved provenance', () => {
    const config = loadAndMergeConfig({ config: relative(process.cwd(), file) })
    assert.equal(config[API_TOKEN_EXPLICIT], false)
  })

  for (const saved of [undefined, '', 'wrapper-token']) {
    it(`a daemon wrapper token is saved with file token ${JSON.stringify(saved)}`, () => {
      save(saved)
      keychainToken = 'wrapper-token'
      process.env.CHROXY_DAEMON = '1'
      process.env.API_TOKEN = keychainToken
      const config = loadAndMergeConfig({ config: file })
      assert.equal(config[API_TOKEN_EXPLICIT], false)
      assert.equal(config.apiToken, keychainToken)
      assert.equal(keychainReads, 1)
      const s = new FakeSupervisor(config)
      supervisors.push(s)
      s.startChild()
      assert.equal(Object.hasOwn(s._child.env, 'API_TOKEN'), false)
      assert.equal(resolved(s._child), keychainToken)
    })
  }

  it('a daemon wrapper token is used when the file holds a different one', () => {
    save('file-token')
    keychainToken = 'wrapper-token'
    process.env.CHROXY_DAEMON = '1'
    process.env.API_TOKEN = keychainToken
    const config = loadAndMergeConfig({ config: file })
    assert.equal(config.apiToken, keychainToken)
    const s = new FakeSupervisor(config)
    supervisors.push(s)
    s.startChild()
    assert.equal(resolved(s._child), keychainToken)
    assert.equal(resolved(replacement(s)), keychainToken)
  })

  it('a link to the default config file is the default config file', () => {
    save('file-token')
    const link = join(dirname(file), 'link.json')
    symlinkSync(file, link)
    assert.equal(loadAndMergeConfig({ config: link })[API_TOKEN_EXPLICIT], false)
  })

  for (const state of ['different', 'unreadable', 'throwing']) {
    it(`a daemon environment token stays explicit with a ${state} keychain`, () => {
      keychainToken = 'keychain-token'
      keychainError = state === 'throwing' ? 'throw' : state === 'unreadable'
      process.env.CHROXY_DAEMON = '1'
      process.env.API_TOKEN = 'environment-token'
      const config = loadAndMergeConfig({ config: file })
      assert.equal(config[API_TOKEN_EXPLICIT], true)
      assert.equal(config.apiToken, 'environment-token')
      const s = new FakeSupervisor(config)
      supervisors.push(s)
      s.startChild()
      assert.equal(resolved(s._child), 'environment-token')
    })
  }

  it('a CLI token overrides the daemon wrapper token', () => {
    keychainToken = 'wrapper-token'
    process.env.CHROXY_DAEMON = '1'
    process.env.API_TOKEN = keychainToken
    const config = mergeConfig({ fileConfig: { apiToken: 'file-token' }, cliOverrides: { apiToken: 'cli-token' } })
    assert.equal(config.apiToken, 'cli-token')
    assert.equal(config[API_TOKEN_EXPLICIT], true)
  })

  for (const daemon of [undefined, '1']) {
    it(`config resolution reads no keychain without ${daemon ? 'API_TOKEN' : 'CHROXY_DAEMON'}`, () => {
      if (daemon) process.env.CHROXY_DAEMON = daemon
      else process.env.API_TOKEN = 'environment-token'
      mergeConfig({ fileConfig: { apiToken: 'file-token' } })
      assert.equal(keychainReads, 0)
    })
  }

  for (const reason of ['revoke', 'scheduled']) {
    it(`${reason} uses the new token for the next child with an unreadable store`, () => {
      save(undefined)
      keychainError = true
      const s = setup('explicit-token')
      s.startChild()
      const child = s._child
      const originalSend = process.send
      process.env.CHROXY_SUPERVISED = '1'
      process.send = (message) => child.emit('message', message)
      try {
        assert.throws(() => persist('file', {
          _write: () => {
            assert.equal(s._explicitApiToken, null)
            throw new Error('save failed')
          },
        })('next-token', { reason }), /save failed/)
        assert.equal(Object.hasOwn(replacement(s).env, 'API_TOKEN'), false)
        assert.equal(Object.hasOwn(replacement(s).env, 'API_TOKEN'), false)
      } finally {
        if (originalSend === undefined) delete process.send
        else process.send = originalSend
      }
    })
  }

  it('a replacement message that arrives after exit applies to the next child', () => {
    save(undefined)
    keychainError = true
    const s = setup('explicit-token')
    s.startChild()
    const child = s._child
    child.emit('exit', 1)
    child.emit('message', { type: 'startup_token_replacing' })
    s.startChild()
    assert.equal(Object.hasOwn(s._child.env, 'API_TOKEN'), false)
  })

  it('the next child is scheduled while a process it started still holds its output open', () => {
    const s = setup('explicit-token')
    s.startChild()
    s._child.emit('exit', 1)
    assert.ok(s._restartTimer, 'the restart does not wait for close')
  })

  for (const source of ['CLI', 'ENV']) {
    it(`${source} launch wins first, stays before a saved change, and yields afterward`, () => {
      let s
      if (source === 'ENV') {
        process.env.API_TOKEN = 'explicit-token'
        const config = loadAndMergeConfig({ config: file })
        assert.equal(config[API_TOKEN_EXPLICIT], true)
        s = new FakeSupervisor(config)
        supervisors.push(s)
      } else s = setup('explicit-token')
      s.startChild()
      assert.equal(resolved(s._child), 'explicit-token')
      assert.equal(s._child.env.CHROXY_TOKEN_EXPLICIT, '1')
      assert.equal(withEnv(s._child.env, () => loadChildConfig()[API_TOKEN_EXPLICIT]), true)
      assert.equal(resolved(replacement(s)), 'explicit-token')
      save('newer-token')
      assert.equal(resolved(replacement(s)), 'newer-token')
      assert.equal(Object.hasOwn(s._child.env, 'API_TOKEN'), false)
      const fresh = setup()
      fresh.startChild()
      assert.equal(resolved(fresh._child), 'newer-token')
      const explicitFresh = setup('explicit-token')
      explicitFresh.startChild()
      assert.equal(resolved(explicitFresh._child), 'explicit-token')
      save('initial-token')
      assert.equal(Object.hasOwn(replacement(s).env, 'API_TOKEN'), false)
    })
  }

  it('the first child saving the explicit token to keychain counts as unchanged', () => {
    save(undefined)
    const s = setup('explicit-token')
    s.startChild()
    persist('keychain')('explicit-token')
    assert.equal(resolved(replacement(s)), 'explicit-token')
    assert.equal(s._child.env.API_TOKEN, 'explicit-token')
    persist('keychain')('newer-token', { reason: 'scheduled' })
    assert.equal(resolved(replacement(s)), 'newer-token')
    const fresh = setup()
    fresh.startChild()
    assert.equal(resolved(fresh._child), 'newer-token')
  })

  it('saving the explicit token in the file counts as unchanged', () => {
    const s = setup('explicit-token')
    s.startChild()
    save('explicit-token')
    assert.equal(replacement(s).env.API_TOKEN, 'explicit-token')
    save('newer-token')
    assert.equal(resolved(replacement(s)), 'newer-token')
  })

  it('a keychain that becomes readable keeps the explicit token only when it holds no other', () => {
    for (const [held, expected] of [[null, 'explicit-token'], ['newer-token', undefined]]) {
      save(undefined)
      keychainToken = null
      keychainError = true
      const s = setup('explicit-token')
      s.startChild()
      keychainError = false
      keychainToken = held
      assert.equal(replacement(s).env.API_TOKEN, expected)
    }
  })

  for (const state of ['missing', 'failing']) {
    const fail = (on) => { if (state === 'missing') keychainMissing = on; else keychainError = on }

    it(`a keychain that stays ${state} keeps the explicit token until the file holds another`, () => {
      save(undefined)
      fail(true)
      const s = setup('explicit-token')
      s.startChild()
      assert.equal(replacement(s).env.API_TOKEN, 'explicit-token')
      assert.equal(replacement(s).env.API_TOKEN, 'explicit-token')
      save('newer-token')
      assert.equal(resolved(replacement(s)), 'newer-token')
    })

    it(`a keychain that becomes ${state} omits the explicit token`, () => {
      save(undefined)
      const s = setup('explicit-token')
      s.startChild()
      fail(true)
      assert.equal(Object.hasOwn(replacement(s).env, 'API_TOKEN'), false)
    })

    it(`a token the child reported is used while the keychain stays ${state}`, () => {
      save(undefined)
      fail(true)
      const s = setup('explicit-token')
      s.startChild()
      s._child.emit('message', { type: 'ready', discoveryProtocol: DISCOVERY_PROTOCOL, connectionInfo: { apiToken: 'explicit-token' } })
      assert.equal(replacement(s).env.API_TOKEN, 'explicit-token')
      s._child.emit('message', { type: 'ready', discoveryProtocol: DISCOVERY_PROTOCOL, connectionInfo: { apiToken: 'newer-token' } })
      assert.equal(Object.hasOwn(replacement(s).env, 'API_TOKEN'), false)
      assert.equal(Object.hasOwn(replacement(s).env, 'API_TOKEN'), false)
    })
  }

  it('a later saved token replaces the explicit one for every next child', () => {
    save(undefined)
    const s = setup('explicit-token')
    s.startChild()
    save('newer-token')
    assert.equal(Object.hasOwn(replacement(s).env, 'API_TOKEN'), false)
    save(undefined)
    assert.equal(Object.hasOwn(replacement(s).env, 'API_TOKEN'), false)
  })

  it('a child without a provenance flag retains the environment precedence', () => {
    withEnv({ CHROXY_CONFIG_DIR: dir, API_TOKEN: 'older-parent-token' }, () => {
      assert.equal(loadChildConfig()[API_TOKEN_EXPLICIT], true)
      assert.equal(resolveStartupApiToken({ config: loadChildConfig(), noAuth: false }), 'older-parent-token')
    })
  })

  for (const unreadable of ['file', 'keychain']) {
    it(`unreadable ${unreadable} at replacement omits the explicit token and allows retry`, () => {
      const s = setup('explicit-token')
      s.startChild()
      if (unreadable === 'file') { rmSync(file); mkdirSync(file) }
      else { save(undefined); keychainError = true }
      const child = replacement(s)
      assert.equal(Object.hasOwn(child.env, 'API_TOKEN'), false)
      assert.equal(s._terminalDown, false)
      if (unreadable === 'file') rmSync(file, { recursive: true })
      keychainError = false
      save('newer-token')
      assert.equal(resolved(replacement(s)), 'newer-token')
      const fresh = setup()
      fresh.startChild()
      assert.equal(resolved(fresh._child), 'newer-token')
    })
  }

  it('a locked keychain with a file token starts and replaces normally', () => {
    keychainError = true
    const s = setup()
    s.startChild()
    assert.equal(resolved(s._child), 'initial-token')
    save('newer-token')
    assert.equal(resolved(replacement(s)), 'newer-token')
  })

  for (const reason of ['revoke', 'scheduled']) {
    it(`${reason} keychain saves remove the file token and preserve other settings`, () => {
      const writes = []
      persist('keychain', { _write: (...args) => { writes.push(args); return writeFileRestricted(...args) } })('newer-token', { reason })
      assert.equal(Object.hasOwn(JSON.parse(readFileSync(file)), 'apiToken'), false)
      assert.equal(JSON.parse(readFileSync(file)).port, 54321)
      assert.equal(writes[0][2].durable, reason === 'revoke')
      const fresh = setup()
      fresh.startChild()
      assert.equal(resolved(fresh._child), 'newer-token')
    })

    it(`${reason} rejects and logs a file-token removal failure`, async () => {
      const logs = []
      const manager = new TokenManager({ token: 'initial-token', onPersist: persist('keychain', {
        _write: () => { throw new Error('removal failed') },
        logger: { error: message => logs.push(message) },
      }) })
      managers.push(manager)
      let event
      manager.on('token_rotated', value => { event = value })
      const next = reason === 'revoke' ? manager.revoke() : manager.rotate()
      await assert.rejects(event.persisted, /removal failed/)
      assert.equal(manager.currentToken, next)
      assert.equal(keychainToken, next)
      assert.ok(logs.some(message => message.includes('Failed to persist token')))
    })
  }

  it('a revoke rejects unconfirmed durability of file-token removal', () => {
    assert.throws(() => persist('keychain', {
      _write: () => ({ durabilityUnconfirmed: 'directory fsync failed' }),
    })('newer-token', { reason: 'revoke' }), /could not be fsynced/)
  })

  it('a failed keychain save leaves the new file token authoritative', () => {
    keychainToken = 'initial-token'
    persist('keychain', { _setToken: () => { throw new Error('keychain unavailable') } })('newer-token', { reason: 'revoke' })
    const fresh = setup()
    fresh.startChild()
    assert.equal(resolved(fresh._child), 'newer-token')
  })

  it('only explicit launches warn once per revoke, including without a supervisor', () => {
    const warnings = []
    const logger = { error() {}, warn: message => warnings.push(message) }
    const callback = persist('file', { tokenExplicit: true, logger })
    callback('scheduled-token', { reason: 'scheduled' })
    assert.equal(warnings.length, 0)
    callback('revoked-token', { reason: 'revoke' })
    assert.deepEqual(warnings, ['This token was set by API_TOKEN, a command-line option or another config file. Update it there too, or the next start will use it again.'])
    persist('file', { logger })('saved-token', { reason: 'revoke' })
    assert.equal(warnings.length, 1)
  })

  it('discovery and QR follow child reports, rotation, and tunnel recovery', async () => {
    const s = setup()
    await s.start()
    assert.equal(s.qrs.length, 0)
    assert.ok(!output.join('').includes('Token:'))
    s._child.emit('message', { type: 'ready', discoveryProtocol: DISCOVERY_PROTOCOL, connectionInfo: { apiToken: 'current-token' } })
    await Promise.resolve()
    assert.ok(s.qrs.at(-1).includes('token=current-token'))
    s._child.emit('message', { type: 'connection_info', info: { apiToken: 'rotated-token' } })
    await Promise.resolve()
    s._tunnel.emit('tunnel_recovered', { wsUrl: 'wss://next.example', httpUrl: 'https://next.example', attempt: 1 })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(s.qrs.at(-1), 'chroxy://next.example?token=rotated-token')
    const info = JSON.parse(readFileSync(join(dir, 'connection.json')))
    assert.equal(info.apiToken, 'rotated-token')
    assert.equal(info.wsUrl, 'wss://next.example')
    replacement(s).emit('message', { type: 'ready', discoveryProtocol: DISCOVERY_PROTOCOL })
    const unknown = JSON.parse(readFileSync(join(dir, 'connection.json')))
    assert.equal(unknown.apiToken, undefined)
    assert.ok(!unknown.connectionUrl.includes('token='))
  })

  it('the QR is shown again only for a new token or a new tunnel URL', async () => {
    const s = setup()
    await s.start()
    const ready = (apiToken) => s._child.emit('message', { type: 'ready', discoveryProtocol: DISCOVERY_PROTOCOL, connectionInfo: { apiToken } })
    const settle = () => new Promise(resolve => setImmediate(resolve))
    ready('current-token')
    await settle()
    assert.equal(s.qrs.length, 1)
    replacement(s)
    ready('current-token')
    s._tunnel.emit('tunnel_recovered', { wsUrl: 'wss://initial.example', httpUrl: 'https://initial.example', attempt: 1 })
    await settle()
    assert.equal(s.qrs.length, 1)
    s._waitForTunnel = async () => { throw new Error('not yet routable') }
    s._tunnel.emit('tunnel_recovered', { wsUrl: 'wss://next.example', httpUrl: 'https://next.example', attempt: 1 })
    await settle()
    s._waitForTunnel = async () => {}
    s._tunnel.emit('tunnel_recovered', { wsUrl: 'wss://next.example', httpUrl: 'https://next.example', attempt: 2 })
    await settle()
    assert.deepEqual(s.qrs.slice(1), ['chroxy://next.example?token=current-token'])
    assert.equal(JSON.parse(readFileSync(join(dir, 'connection.json'))).wsUrl, 'wss://next.example')
    ready('rotated-token')
    await settle()
    assert.equal(s.qrs.length, 3)
    s._child.emit('exit', 1)
    s._tunnel.emit('tunnel_recovered', { wsUrl: 'wss://third.example', httpUrl: 'https://third.example', attempt: 1 })
    await settle()
    s.startChild()
    ready('rotated-token')
    await settle()
    assert.deepEqual(s.qrs.slice(3), ['chroxy://third.example?token=rotated-token'])
  })

  it('tunnel recovery records the endpoint even when verification fails', async () => {
    const s = setup()
    await s.start()
    s._waitForTunnel = async () => { throw new Error('not yet routable') }
    s._tunnel.emit('tunnel_recovered', { wsUrl: 'wss://next.example', httpUrl: 'https://next.example', attempt: 1 })
    assert.equal(s._currentWsUrl, 'wss://next.example')
    assert.equal(s._currentHttpUrl, 'https://next.example')
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(s.qrs.length, 0)
    assert.equal(s._tunnelDegraded, true)
  })

  it('an unknown child token leaves the endpoint free of token parameters', () => {
    assert.equal(connectionForEndpoint({}, { wsUrl: 'wss://next.example' }).connectionUrl, 'chroxy://next.example')
  })
})
