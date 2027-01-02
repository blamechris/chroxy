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
import { buildSpawnEnv } from '../src/utils/spawn-env.js'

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
const { API_TOKEN_EXPLICIT, mergeConfig, validateConfig, sanitizeConfig } = await import('../src/config.js')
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

const envNames = ['API_TOKEN', 'CHROXY_TOKEN_EXPLICIT', 'CHROXY_CONFIG_DIR', 'PORT', 'CHROXY_DAEMON', 'CHROXY_SUPERVISED']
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
    child.activeToken = withEnv(child.env, () => resolveStartupApiToken({ config: loadChildConfig(), noAuth: false }))
    return child.activeToken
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
      currentToken: 'initial-token',
      _isKeychainAvailable: () => storage === 'keychain',
      _setToken: token => { keychainToken = token },
      logger: { error() {}, warn() {} },
      ...extra,
    })
  }

  const hash = token => createHash('sha256').update(token).digest('hex')

  function launch(exportedToken, selected = file) {
    const config = withEnv({ CHROXY_CONFIG_DIR: dir, CHROXY_DAEMON: '1', API_TOKEN: exportedToken },
      () => loadAndMergeConfig({ config: selected }))
    const s = new FakeSupervisor(config)
    s._log = { info() {}, error() {}, warn() {} }
    supervisors.push(s)
    s.startChild()
    return s
  }
  function persistChild(child, newToken, extra = {}) {
    return withEnv(child.env, () => {
      const config = loadChildConfig()
      const currentToken = child.activeToken ?? resolveStartupApiToken({ config, noAuth: false })
      return persist('keychain', { currentToken, ...extra })(newToken, { reason: 'revoke' })
    })
  }
  function record() { return JSON.parse(readFileSync(file, 'utf8')) }
  function assertStartsWith(s, exported, expected) {
    assert.equal(resolved(replacement(s)), expected)
    assert.equal(resolved(launch(exported)._child), expected)
  }

  for (const daemon of [undefined, '1']) {
    it(`a failed save retains all active tokens until a later file save (daemon: ${daemon || 'unset'})`, () => {
      save(undefined)
      keychainToken = 'K0'
      let fileFails = true
      const callback = persist('keychain', {
        currentToken: 'K0',
        _setToken: () => { throw new Error('keychain unavailable') },
        _write: (...args) => {
          if (fileFails) throw new Error('file unavailable')
          return writeFileRestricted(...args)
        },
      })
      assert.throws(() => callback('C', { reason: 'revoke' }), /file unavailable/)
      assert.equal(record().apiToken, undefined)
      fileFails = false
      callback('D', { reason: 'revoke' })
      assert.equal(record().apiToken, 'D')
      assert.deepEqual(record().replacedTokenHashes, [hash('K0'), hash('C')])
      withEnv({ CHROXY_CONFIG_DIR: dir, API_TOKEN: 'K0', CHROXY_DAEMON: daemon }, () => {
        const config = loadAndMergeConfig({ config: file })
        assert.equal(resolveStartupApiToken({ config, noAuth: false }), 'D')
      })
    })
  }

  it('history survives failed file cleanup and clears after a confirmed keychain save and cleanup', () => {
    save(undefined)
    keychainToken = 'K0'
    let fileFails = true
    let keychainFails = false
    const callback = persist('keychain', {
      currentToken: 'K0',
      _setToken: token => {
        if (keychainFails) throw new Error('keychain unavailable')
        keychainToken = token
      },
      _write: (...args) => {
        if (fileFails) throw new Error('cleanup unavailable')
        return writeFileRestricted(...args)
      },
    })
    assert.throws(() => callback('C', { reason: 'revoke' }), /cleanup unavailable/)
    assert.equal(keychainToken, 'C')
    fileFails = false
    keychainFails = true
    callback('D', { reason: 'revoke' })
    assert.deepEqual(record().replacedTokenHashes, [hash('K0'), hash('C')])
    keychainFails = false
    callback('E', { reason: 'revoke' })
    assert.equal(record().apiToken, undefined)
    assert.equal(record().replacedTokenHashes, undefined)
    keychainFails = true
    callback('F', { reason: 'revoke' })
    assert.deepEqual(record().replacedTokenHashes, [hash('E')])
  })

  it('a selected token already in the default list stays selected until replaced during this run', () => {
    writeFileSync(file, JSON.stringify({ apiToken: 'B', replacedTokenHashes: [hash('A')] }))
    const selected = join(dir, 'selected.json')
    writeFileSync(selected, JSON.stringify({ apiToken: 'A' }))
    const s = launch(undefined, selected)
    assert.equal(resolveStartupApiToken({ config: s.config, noAuth: false }), 'A')
    assert.equal(resolved(s._child), 'A')
    assert.equal(resolved(replacement(s)), 'A')
    persistChild(s._child, 'V', { _isKeychainAvailable: () => false })
    assert.equal(record().apiToken, 'V')
    assert.equal(resolved(replacement(s)), 'V')
    assert.equal(s._tokenExplicit, true)
    assert.equal(s._child.env.CHROXY_TOKEN_EXPLICIT, '1')
  })

  it('a fresh selected-config start reuses its token after a prior fallback save', () => {
    keychainMissing = true
    const selected = join(dir, 'selected.json')
    writeFileSync(selected, JSON.stringify({ apiToken: 'N' }))
    const first = launch(undefined, selected)
    assert.equal(resolved(first._child), 'N')
    persistChild(first._child, 'B', { _isKeychainAvailable: () => false })
    assert.equal(resolved(replacement(first)), 'B')
    assert.equal(first._tokenExplicit, true)
    assert.equal(first._child.env.CHROXY_TOKEN_EXPLICIT, '1')
    const fresh = launch(undefined, selected)
    assert.equal(resolveStartupApiToken({ config: fresh.config, noAuth: false }), 'N')
    assert.equal(resolved(fresh._child), 'N')
    assert.equal(resolved(replacement(fresh)), 'N')
  })

  for (const flag of [undefined, '0', 'other', '1']) {
    it(`the child applies the replacement list unless the explicit flag is 1 (${flag || 'unset'})`, () => {
      writeFileSync(file, JSON.stringify({ apiToken: 'B', replacedTokenHashes: [hash('A')] }))
      withEnv({ CHROXY_CONFIG_DIR: dir, API_TOKEN: 'A', CHROXY_TOKEN_EXPLICIT: flag }, () => {
        const config = loadChildConfig()
        assert.equal(resolveStartupApiToken({ config, noAuth: false }), flag === '1' ? 'A' : 'B')
      })
    })
  }

  it('the child passes its selected config path when applying the replacement list', () => {
    const selected = join(dir, 'selected.json')
    writeFileSync(selected, JSON.stringify({ apiToken: 'B', replacedTokenHashes: [hash('A')] }))
    withEnv({ CHROXY_CONFIG_DIR: dir, API_TOKEN: 'A', CHROXY_TOKEN_EXPLICIT: '0' }, () => {
      assert.equal(loadChildConfig(selected).apiToken, 'A')
    })
  })

  for (const daemon of [undefined, '1']) {
    it(`the saved-token log names the startup source without token values (daemon: ${daemon || 'unset'})`, () => {
      const logs = []
      const warning = mock.method(console, 'warn', message => logs.push(message))
      try {
        withEnv({ CHROXY_CONFIG_DIR: dir, API_TOKEN: 'A', CHROXY_DAEMON: daemon }, () => {
          mergeConfig({ fileConfig: { apiToken: 'B', replacedTokenHashes: [hash('A')] } })
        })
        const expected = 'Using the token saved in config.json instead of the earlier one given at startup.' +
          (daemon === '1' ? '' : ' Update or remove API_TOKEN.')
        assert.equal(logs.length, 1)
        assert.ok(logs[0].endsWith(expected))
      } finally { warning.mock.restore() }
    })
  }

  for (const serviceRestart of [false, true]) {
    it(`unconfirmed B then unwritten C uses C after child and service restarts (intermediate service restart: ${serviceRestart})`, () => {
      save(undefined)
      keychainToken = 'A'
      let s = launch('A')
      assert.equal(resolved(s._child), 'A')
      // B reaches the keychain but the confirming read is unavailable.
      persistChild(s._child, 'B', { _getToken: () => null })
      assert.equal(keychainToken, 'B')
      assert.deepEqual(record().replacedTokenHashes, [hash('A')])
      if (serviceRestart) s = launch('B')
      else replacement(s)
      assert.equal(resolved(s._child), 'B')
      keychainError = true
      persistChild(s._child, 'C', { _setToken: () => { throw new Error('write unavailable') } })
      assert.equal(keychainToken, 'B')
      assert.deepEqual(record().replacedTokenHashes, [hash('A'), hash('B')])
      assertStartsWith(s, 'B', 'C')
    })
  }

  it('successive unavailable saves retain every replaced token across children', () => {
    save(undefined)
    keychainMissing = true
    const s = launch('A')
    persistChild(s._child, 'B', { _isKeychainAvailable: () => false })
    assert.equal(resolved(replacement(s)), 'B')
    assert.equal(s._child.env.CHROXY_TOKEN_EXPLICIT, '1')
    persistChild(s._child, 'C', { _isKeychainAvailable: () => false })
    assert.deepEqual(record().replacedTokenHashes, [hash('A'), hash('B')])
    assertStartsWith(s, 'A', 'C')
  })

  it('an overwritten file token and its existing history precede the active token', () => {
    save('A')
    keychainMissing = true
    const first = launch()
    persistChild(first._child, 'B', { _isKeychainAvailable: () => false })
    assert.deepEqual(record().replacedTokenHashes, [hash('A')])
    keychainMissing = false
    keychainToken = 'N'
    const s = launch('N')
    assert.equal(resolved(s._child), 'N')
    keychainError = true
    persistChild(s._child, 'M', { _setToken: () => { throw new Error('write unavailable') } })
    assert.deepEqual(record().replacedTokenHashes, [hash('A'), hash('B'), hash('N')])
    assertStartsWith(s, 'N', 'M')
    assert.equal(resolved(launch('B')._child), 'M')
  })

  it('a confirmed save then a new child and unavailable save starts from the confirmed token', () => {
    save('A')
    keychainToken = 'A'
    const s = launch('A')
    persistChild(s._child, 'N')
    assert.equal(record().apiToken, undefined)
    assert.equal(record().replacedTokenHashes, undefined)
    assert.equal(resolved(replacement(s)), 'N')
    keychainError = true
    persistChild(s._child, 'M', { _setToken: () => { throw new Error('write unavailable') } })
    assert.deepEqual(record().replacedTokenHashes, [hash('N')])
    assertStartsWith(s, 'N', 'M')
  })

  it('failed file rotation preserves the earlier token and list together before another save', () => {
    save('A')
    keychainMissing = true
    const s = launch('A')
    persistChild(s._child, 'B', { _isKeychainAvailable: () => false })
    const before = readFileSync(file, 'utf8')
    const callback = persist('file', { currentToken: 'B', _write: () => { throw new Error('file unavailable') } })
    assert.throws(() => callback('C', { reason: 'scheduled' }), /file unavailable/)
    assert.equal(readFileSync(file, 'utf8'), before)
    assertStartsWith(s, 'A', 'B')
    persistChild(s._child, 'D', { _isKeychainAvailable: () => false })
    assert.deepEqual(record().replacedTokenHashes, [hash('A'), hash('B')])
    assertStartsWith(s, 'B', 'D')
  })

  it('a user-set API_TOKEN yields only after that token is replaced', () => {
    save('A')
    keychainError = true
    const s = launch('U')
    assert.equal(resolved(s._child), 'U')
    assert.equal(s.config[API_TOKEN_EXPLICIT], true)
    persistChild(s._child, 'B', { _isKeychainAvailable: () => false })
    assert.deepEqual(record().replacedTokenHashes, [hash('A'), hash('U')])
    assertStartsWith(s, 'U', 'B')
    assert.equal(resolved(launch('V')._child), 'V')
  })

  for (const envToken of [undefined, 'U']) {
    it(`selected config keeps precedence with API_TOKEN ${envToken || 'unset'}`, () => {
      save('A')
      keychainMissing = true
      const s = launch('A')
      persistChild(s._child, 'B', { _isKeychainAvailable: () => false })
      const selected = join(dir, 'selected.json')
      writeFileSync(selected, JSON.stringify({ apiToken: 'N', replacedTokenHashes: [hash('U')] }))
      const other = launch(envToken, selected)
      assert.equal(other.config[API_TOKEN_EXPLICIT], true)
      assert.equal(resolved(other._child), envToken || 'N')
      assert.equal(resolved(replacement(other)), envToken || 'N')
      assert.equal(resolved(launch('A')._child), 'B')
    })
  }

  it('replacement lists ignore malformed entries and never reach config logs or child session environments', () => {
    save('A')
    keychainMissing = true
    const s = launch('A')
    persistChild(s._child, 'B', { _isKeychainAvailable: () => false })
    const raw = record()
    raw.replacedTokenHashes.push(null, 13, {}, 'invalid', hash('X').toUpperCase())
    writeFileSync(file, JSON.stringify(raw))
    const logs = []
    const warn = mock.method(console, 'warn', message => logs.push(message))
    const info = mock.method(console, 'log', message => logs.push(message))
    try {
      withEnv({ CHROXY_CONFIG_DIR: dir, API_TOKEN: 'A' }, () => {
        const config = mergeConfig({ fileConfig: raw, verbose: true })
        assert.equal(config.apiToken, 'B')
        assert.equal(config.replacedTokenHashes, undefined)
        assert.equal(sanitizeConfig(raw).replacedTokenHashes, undefined)
      })
      assert.equal(logs.filter(line => line.includes('Update or remove API_TOKEN')).length, 1)
      const text = [...logs, ...output].join('')
      assert.ok(!text.includes(hash('A')))
      assert.ok(!text.includes('replacedTokenHashes'))
      const child = replacement(s)
      const env = withEnv(child.env, () => buildSpawnEnv('claude'))
      assert.ok(!JSON.stringify(child.env).includes(hash('A')))
      assert.ok(!JSON.stringify(env).includes(hash('A')))
      assert.equal(resolved(child), 'B')
    } finally { warn.mock.restore(); info.mock.restore() }
    for (const value of [null, 1, {}, 'invalid']) {
      writeFileSync(file, JSON.stringify({ apiToken: 'B', replacedTokenHashes: value }))
      assert.equal(validateConfig(JSON.parse(readFileSync(file))).valid, true)
      assert.equal(resolved(launch('U')._child), 'U')
    }
  })

  it('history is unique, excludes the new token and drops the second-oldest entry at the cap', () => {
    save('A')
    keychainMissing = true
    const s = launch('A')
    const callback = persist('file', { currentToken: 'A' })
    callback('B')
    callback('A')
    assert.deepEqual(record().replacedTokenHashes, [hash('B')])
    for (let i = 0; i < 260; i++) callback(`T${i}`)
    const hashes = record().replacedTokenHashes
    assert.equal(hashes.length, 256)
    assert.equal(new Set(hashes).size, 256)
    assert.equal(hashes[0], hash('B'))
    assert.ok(!hashes.includes(hash('A')))
    assert.equal(hashes[1], hash('T4'))
    assert.ok(!hashes.includes(hash('T259')))
    assertStartsWith(s, 'B', 'T259')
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
      import { API_TOKEN_EXPLICIT } from ${JSON.stringify(source('config.js'))}
      import { buildTokenPersistCallback, resolveStartupApiToken, takeStartupSecrets } from ${JSON.stringify(source('server-cli.js'))}
      const config = loadAndMergeConfig({ config: process.env.CHROXY_CONFIG_DIR + '/config.json' })
      const envApiToken = takeStartupSecrets()
      const chosen = resolveStartupApiToken({ config, envApiToken, noAuth: false })
      if (process.env.TEST_SAVE_TOKEN) buildTokenPersistCallback({
        configFile: process.env.CHROXY_CONFIG_DIR + '/config.json',
        currentToken: chosen,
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
    assert.equal(saved.replacedTokenHashes, undefined)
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
    assert.deepEqual(warnings, ['This server was started with a token from API_TOKEN, a command-line option or another config file. Update it there too, or a later start may use it again.'])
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
