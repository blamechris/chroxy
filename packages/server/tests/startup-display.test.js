// #5368 slice (b): unit tests for StartupDisplay — the connection-display logic
// extracted from startCliServer. Exercises buildPairingUrl, displayQr (console
// + connection-info side-car), the current-URL/mode state, and the QR re-render
// listeners (pairing_refreshed / token_rotated) with fakes — impossible while it
// was a closure inside the god function. writeConnectionInfo is injected so no
// ~/.chroxy write happens (the test sandbox guard would block it).

import { describe, it, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { StartupDisplay, maskToken, NON_TERMINAL_PAIRING_NOTE, urlForNonTerminal, supervisorReportsTerminal } from '../src/server-cli/startup-display.js'

function makeFakePairingManager() {
  const pm = new EventEmitter()
  pm.wsUrl = null
  pm.refreshed = 0
  pm.setWsUrl = (u) => { pm.wsUrl = u }
  Object.defineProperty(pm, 'currentPairingUrl', {
    get() { return this.wsUrl ? `chroxy://pair?ws=${encodeURIComponent(this.wsUrl)}` : null },
  })
  pm.refresh = () => { pm.refreshed++ }
  return pm
}

function makeDisplay({ pairingManager, tokenManager, apiToken = 'tok_abcdefgh1234', showToken = false, terminal = true, supervised = false, supervisorTerminal = false } = {}) {
  const writes = []
  const logs = []
  const display = new StartupDisplay({
    pairingManager,
    tokenManager,
    apiToken,
    showToken,
    logger: { info: (m) => logs.push(m) },
    writeConnectionInfo: (info) => writes.push(info),
    isTerminal: () => terminal,
    supervised,
    supervisorTerminal,
  })
  return { display, writes, logs }
}

// Capture console.log + process.stdout.write for displayQr assertions.
function captureConsole(fn) {
  const out = []
  const origLog = console.log
  const origWrite = process.stdout.write
  console.log = (...a) => out.push(a.join(' '))
  // Strings only: the test runner's own report stream (not strings) passes through.
  process.stdout.write = function (s, ...rest) {
    if (typeof s === 'string') { out.push(s); return true }
    return origWrite.call(this, s, ...rest)
  }
  // Defer fn() into the promise chain (Promise.resolve().then(fn)) so a
  // SYNCHRONOUS throw in fn still runs the finally cleanup — restoring
  // console.log/stdout.write. Promise.resolve(fn()) would evaluate fn() before
  // the promise exists, leaking the patches on a sync throw.
  return Promise.resolve().then(fn).finally(() => {
    console.log = origLog
    process.stdout.write = origWrite
  }).then(() => out)
}

describe('maskToken', () => {
  it('masks long tokens and masks short ones completely', () => {
    assert.equal(maskToken('abcdefgh1234'), 'abcd...1234')
    assert.equal(maskToken('abc'), '********')
    assert.equal(maskToken('abcdefgh'), '********')
    assert.equal(maskToken(''), '')
    assert.equal(maskToken(null), '')
  })
})

describe('StartupDisplay — buildPairingUrl', () => {
  it('returns null when pairing is disabled (no-auth)', () => {
    const { display } = makeDisplay({ pairingManager: null })
    assert.equal(display.buildPairingUrl('wss://x'), null)
  })

  it('sets the ws url on the pairing manager and returns the pairing url', () => {
    const pm = makeFakePairingManager()
    const { display } = makeDisplay({ pairingManager: pm })
    const url = display.buildPairingUrl('wss://host:1/')
    assert.equal(pm.wsUrl, 'wss://host:1/')
    assert.ok(url.startsWith('chroxy://pair?ws='))
  })
})

describe('StartupDisplay — currentWsUrl / currentTunnelMode state', () => {
  it('defaults to (null, none) and is settable', () => {
    const { display } = makeDisplay({ pairingManager: makeFakePairingManager() })
    assert.equal(display.currentWsUrl, null)
    assert.equal(display.currentTunnelMode, 'none')
    display.currentWsUrl = 'wss://x'
    display.currentTunnelMode = 'cloudflare:quick'
    assert.equal(display.currentWsUrl, 'wss://x')
    assert.equal(display.currentTunnelMode, 'cloudflare:quick')
  })
})

describe('StartupDisplay — displayQr', () => {
  it('writes the connection-info side-car with the pairing url and does NOT mutate state', async () => {
    const pm = makeFakePairingManager()
    const { display, writes } = makeDisplay({ pairingManager: pm })
    await captureConsole(() => display.displayQr('wss://host:1', 'https://host:1', 'cloudflare:quick'))
    assert.equal(writes.length, 1)
    assert.equal(writes[0].wsUrl, 'wss://host:1')
    assert.equal(writes[0].tunnelMode, 'cloudflare:quick')
    assert.ok(writes[0].connectionUrl.startsWith('chroxy://pair?ws='))
    // Pure presentation — the caller owns the current-URL state.
    assert.equal(display.currentWsUrl, null)
    assert.equal(display.currentTunnelMode, 'none')
  })

  it('masks the token by default and shows it with showToken', async () => {
    const pm = makeFakePairingManager()
    const masked = makeDisplay({ pairingManager: pm, apiToken: 'tok_abcdefgh1234', showToken: false })
    const outMasked = await captureConsole(() => masked.display.displayQr('wss://h', 'https://h', 'none'))
    assert.ok(outMasked.join('\n').includes('tok_...1234'))
    assert.ok(!outMasked.join('\n').includes('tok_abcdefgh1234'))

    const shown = makeDisplay({ pairingManager: pm, apiToken: 'tok_abcdefgh1234', showToken: true })
    const outShown = await captureConsole(() => shown.display.displayQr('wss://h', 'https://h', 'none'))
    assert.ok(outShown.join('\n').includes('tok_abcdefgh1234'))
  })

  it('no-auth (no pairing manager): no QR rendered but side-car still written with a token url', async () => {
    const { display, writes } = makeDisplay({ pairingManager: null })
    const out = await captureConsole(() => display.displayQr('ws://localhost:8765', 'http://localhost:8765', 'none'))
    assert.equal(writes.length, 1)
    assert.ok(writes[0].connectionUrl.startsWith('chroxy://localhost:8765?token='))
    assert.ok(!out.join('\n').includes('Scan this QR code'), 'no QR block without a pairing url')
  })
})

describe('StartupDisplay — displayQr when stdout is not a terminal', () => {
  const QR_BLOCKS = /[\u2580\u2584\u2588]/
  const TOKEN = 'tok_abcdefgh1234'

  it('writes no QR, names the pair-code command once, and keeps the manual block', async () => {
    const pm = makeFakePairingManager()
    const { display, writes } = makeDisplay({ pairingManager: pm, terminal: false })
    const out = (await captureConsole(async () => {
      await display.displayQr('ws://host:1', 'http://host:1', 'none')
      await display.displayQr('ws://host:1', 'http://host:1', 'none')
    })).join('\n')
    assert.doesNotMatch(out, QR_BLOCKS)
    assert.doesNotMatch(out, /Scan this QR code/)
    assert.equal(out.split(NON_TERMINAL_PAIRING_NOTE).length - 1, 1, 'the note is written once')
    assert.match(NON_TERMINAL_PAIRING_NOTE, /chroxy pair-code/)
    assert.match(out, /URL: {3}ws:\/\/host:1/)
    assert.ok(out.includes('tok_...1234'))
    assert.ok(!out.includes(TOKEN))
    assert.equal(writes.length, 2, 'the side-car is still written')
  })

  it('does not reveal the token under --show-token; says the full URL is not shown', async () => {
    const pm = makeFakePairingManager()
    const { display } = makeDisplay({ pairingManager: pm, terminal: false, showToken: true })
    const out = (await captureConsole(() => display.displayQr('ws://host:1', 'http://host:1', 'none'))).join('\n')
    assert.ok(!out.includes(TOKEN), 'no full token anywhere in the output')
    assert.ok(!out.includes('?token='), 'no token-bearing dashboard URL')
    assert.match(out, /Dashboard: http:\/\/host:1\/dashboard \(full URL not shown: output is not a terminal\)/)
  })

  it('as the supervisor\'s child: no QR and no note, even when stdout reports a terminal', async () => {
    const pm = makeFakePairingManager()
    const { display } = makeDisplay({ pairingManager: pm, terminal: true, supervised: true })
    const out = (await captureConsole(() => display.displayQr('ws://host:1', 'http://host:1', 'none'))).join('\n')
    assert.doesNotMatch(out, QR_BLOCKS)
    assert.ok(!out.includes(NON_TERMINAL_PAIRING_NOTE))
    assert.match(out, /Connect manually:/)
  })

  it('re-renders on pairing_refreshed write no QR', async () => {
    const pm = makeFakePairingManager()
    const { display } = makeDisplay({ pairingManager: pm, terminal: false })
    display.wireReRenderListeners()
    display.currentWsUrl = 'ws://host:1'
    const out = (await captureConsole(async () => {
      pm.emit('pairing_refreshed')
      for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r))
    })).join('\n')
    assert.match(out, /Server ready/, 'the re-render ran')
    assert.doesNotMatch(out, QR_BLOCKS)
  })

  it('a showToken from the config file reveals nothing as the supervisor\'s child when the supervisor is not on a terminal', async () => {
    const pm = makeFakePairingManager()
    const { display } = makeDisplay({ pairingManager: pm, terminal: false, supervised: true, supervisorTerminal: false, showToken: true })
    const out = (await captureConsole(() => display.displayQr('ws://host:1', 'http://host:1', 'none'))).join('\n')
    assert.ok(!out.includes(TOKEN))
    assert.ok(!out.includes('?token='))
  })

  it('as the supervisor\'s child, the token is revealed only when the supervisor reports a terminal', async () => {
    const pm = makeFakePairingManager()
    const { display } = makeDisplay({ pairingManager: pm, terminal: false, supervised: true, supervisorTerminal: true, showToken: true })
    const out = (await captureConsole(() => display.displayQr('ws://host:1', 'http://host:1', 'none'))).join('\n')
    assert.ok(out.includes(`Token: ${TOKEN}`))
  })

  it('only the supervisor\'s own report counts: a hand-set CHROXY_SUPERVISED un-gates nothing', () => {
    assert.equal(supervisorReportsTerminal({ CHROXY_SUPERVISED: '1' }, true), false)
    assert.equal(supervisorReportsTerminal({ CHROXY_SUPERVISED: '1', CHROXY_SUPERVISOR_STDOUT_TTY: '0' }, true), false)
    assert.equal(supervisorReportsTerminal({ CHROXY_SUPERVISED: '1', CHROXY_SUPERVISOR_STDOUT_TTY: '1' }, false), false, 'no supervisor IPC channel')
    assert.equal(supervisorReportsTerminal({ CHROXY_SUPERVISOR_STDOUT_TTY: '1' }, true), false)
    assert.equal(supervisorReportsTerminal({ CHROXY_SUPERVISED: '1', CHROXY_SUPERVISOR_STDOUT_TTY: '1' }, true), true)
  })

  it('a hand-set CHROXY_SUPERVISED with redirected stdout and --show-token writes no token', async () => {
    const pm = makeFakePairingManager()
    const env = { CHROXY_SUPERVISED: '1' }
    const { display } = makeDisplay({
      pairingManager: pm, terminal: false, showToken: true,
      supervised: env.CHROXY_SUPERVISED === '1', supervisorTerminal: supervisorReportsTerminal(env, false),
    })
    const out = (await captureConsole(() => display.displayQr('ws://host:1', 'http://host:1', 'none'))).join('\n')
    assert.ok(!out.includes(TOKEN))
  })

  it('masks a short token completely', async () => {
    const pm = makeFakePairingManager()
    const { display } = makeDisplay({ pairingManager: pm, terminal: false, apiToken: 'abc123' })
    const out = (await captureConsole(() => display.displayQr('ws://host:1', 'http://host:1', 'none'))).join('\n')
    assert.ok(!out.includes('abc123'))
    assert.match(out, /Token: \*{8}/)
  })

  it('writes an external URL without userinfo, query or fragment; a terminal gets it as given', async () => {
    const ext = 'https://user:pw@host:1/x?token=SYNTHETIC#f'
    assert.equal(urlForNonTerminal(ext), 'https://host:1/x')
    assert.equal(urlForNonTerminal('wss://host.example'), 'wss://host.example')
    assert.equal(urlForNonTerminal('not a url'), '(URL not shown)')
    const wsExt = ext.replace(/^https:/, 'wss:')
    const pm = makeFakePairingManager()
    const plain = makeDisplay({ pairingManager: pm, terminal: false })
    const out = (await captureConsole(() => plain.display.displayQr(wsExt, ext, 'external'))).join('\n')
    assert.ok(out.includes('URL:   wss://host:1/x\n') || out.includes('URL:   wss://host:1/x'))
    assert.ok(out.includes('Dashboard: https://host:1/x/dashboard'))
    for (const part of ['user', 'pw@', 'SYNTHETIC', '#f']) assert.ok(!out.includes(part), `no ${part}`)
    const term = makeDisplay({ pairingManager: makeFakePairingManager(), terminal: true })
    const outT = (await captureConsole(() => term.display.displayQr(wsExt, ext, 'external'))).join('\n')
    assert.ok(outT.includes(`URL:   ${wsExt}`))
  })

  it('CONTROL: an interactive terminal still gets the QR', async () => {
    const pm = makeFakePairingManager()
    const { display } = makeDisplay({ pairingManager: pm, terminal: true })
    const out = (await captureConsole(() => display.displayQr('ws://host:1', 'http://host:1', 'none'))).join('\n')
    assert.match(out, /Scan this QR code/)
    assert.match(out, QR_BLOCKS)
  })
})

describe('StartupDisplay — wireReRenderListeners', () => {
  let pm, tm, fakes
  beforeEach(() => {
    pm = makeFakePairingManager()
    tm = new EventEmitter()
    fakes = makeDisplay({ pairingManager: pm, tokenManager: tm })
    fakes.display.wireReRenderListeners()
  })

  it('pairing_refreshed re-renders the QR for the current url', async () => {
    fakes.display.currentWsUrl = 'wss://host:1'
    fakes.display.currentTunnelMode = 'cloudflare:quick'
    await captureConsole(async () => { pm.emit('pairing_refreshed'); await Promise.resolve() })
    assert.ok(fakes.writes.length >= 1, 'displayQr ran (side-car written)')
    assert.ok(fakes.logs.some((m) => m.includes('QR code refreshed')))
  })

  it('pairing_refreshed is a no-op before any url is set', async () => {
    await captureConsole(async () => { pm.emit('pairing_refreshed'); await Promise.resolve() })
    assert.equal(fakes.writes.length, 0)
  })

  it('token_rotated refreshes the pairing id (delegating QR re-render to pairing_refreshed)', async () => {
    fakes.display.currentWsUrl = 'wss://host:1'
    await captureConsole(async () => { tm.emit('token_rotated'); await Promise.resolve() })
    assert.equal(pm.refreshed, 1, 'pairing refresh requested (its pairing_refreshed handles the redraw)')
    assert.ok(fakes.logs.some((m) => m.includes('API token rotated')))
  })

  it('token_rotated WITHOUT a pairing manager re-renders directly', async () => {
    const tm2 = new EventEmitter()
    const f = makeDisplay({ pairingManager: null, tokenManager: tm2 })
    f.display.wireReRenderListeners()
    f.display.currentWsUrl = 'ws://localhost:8765'
    await captureConsole(async () => { tm2.emit('token_rotated'); await Promise.resolve() })
    assert.ok(f.writes.length >= 1, 'displayQr ran directly since no pairing_refreshed will fire')
  })
})
