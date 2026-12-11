/**
 * #8218 — a failed dial reports the error CODE and never the destination.
 *
 * Node's socket errors carry the host and port in their message
 * (`connect ECONNREFUSED 127.0.0.1:9`, `getaddrinfo ENOTFOUND some-host`).
 * agent-control deliberately never logs the URL it dials, so a failed dial
 * must not put it back through the error message. Every path that prints or
 * returns a connection error goes through `describeSocketError`.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import net from 'node:net'
import WebSocket from 'ws'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { AgentControlClient, describeSocketError } from '../../src/agent-control/client.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const cliPath = join(__dirname, '..', '..', 'src', 'cli.js')

// Every spelling of the loopback host a dial error could carry.
const HOST_SPELLINGS = ['127.0.0.1', '::1', '::ffff:7f00:1', '7f00:1', 'localhost']
// Assembled at run time; never a literal credential.
const TOKEN = ['fixture', 'dial', 'token'].join('-')

function assertNoDestination(text, port, label) {
  assert.equal(text.includes(String(port)), false, `${label} must not contain the port ${port}`)
  for (const host of HOST_SPELLINGS) {
    assert.equal(text.includes(host), false, `${label} must not contain the host spelling ${host}`)
  }
  assert.equal(text.includes(TOKEN), false, `${label} must not contain the token`)
}

/** A loopback port that is closed again before it is returned: dialing it refuses. */
async function refusedPort() {
  const srv = net.createServer()
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  const { port } = srv.address()
  await new Promise((resolve) => srv.close(resolve))
  return port
}

function fakeWebSocket(makeError) {
  return class FakeWebSocket extends EventEmitter {
    constructor() {
      super()
      setImmediate(() => this.emit('error', makeError()))
    }

    close() { /* never opened */ }
  }
}

describe('describeSocketError', () => {
  it('connecting: the code and the phase, nothing else', () => {
    const err = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:4242'), { code: 'ECONNREFUSED', address: '127.0.0.1', port: 4242 })
    const out = describeSocketError(err, 'connecting')
    assert.equal(out.code, 'ECONNREFUSED')
    assert.equal(out.text, 'socket error while connecting to the daemon: ECONNREFUSED')
  })

  it('after open: says so', () => {
    const out = describeSocketError(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }), 'open')
    assert.equal(out.text, 'socket error after the connection was open: ECONNRESET')
  })

  it('an error with no code gets fixed generic text, never its message', () => {
    const out = describeSocketError(new Error('something about 10.1.2.3:99'), 'connecting')
    assert.equal(out.code, null)
    assert.equal(out.text, 'socket error while connecting to the daemon (no error code)')
  })

  it('a DNS failure reports ENOTFOUND, not the hostname in its message', () => {
    const host = 'daemon.internal.example'
    const err = Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND', hostname: host })
    const out = describeSocketError(err, 'connecting')
    assert.equal(out.text, 'socket error while connecting to the daemon: ENOTFOUND')
    assert.equal(out.text.includes(host), false)
  })

  it('an unexpected HTTP handshake response keeps its status, built from the digits', () => {
    const out = describeSocketError(new Error('Unexpected server response: 502'), 'connecting')
    assert.equal(out.code, null)
    assert.equal(out.text, 'socket error while connecting to the daemon: unexpected HTTP response 502')
  })

  it('that phrase with anything else around it is not passed through', () => {
    for (const message of [
      'Unexpected server response: 502 from daemon.internal.example:4242',
      'Unexpected server response: 502\nhost.example',
      'unexpected server response: 502',
      'Unexpected server response: 5025',
      'Unexpected server response: 50',
      'Unexpected server response: abc',
      'Unexpected server response: ',
      'wss://host.example: Unexpected server response: 502',
    ]) {
      const out = describeSocketError(new Error(message), 'connecting')
      assert.equal(out.text, 'socket error while connecting to the daemon (no error code)', message)
    }
  })

  it('one text per phase: only a known phase makes a timing claim', () => {
    const err = Object.assign(new Error('read ECONNRESET 10.0.0.5:7777'), { code: 'ECONNRESET' })
    assert.equal(describeSocketError(err, 'connecting').text, 'socket error while connecting to the daemon: ECONNRESET')
    assert.equal(describeSocketError(err, 'open').text, 'socket error after the connection was open: ECONNRESET')
    assert.equal(describeSocketError(err, 'unknown').text, 'socket error: ECONNRESET')
    assert.equal(describeSocketError(new Error('x'), 'unknown').text, 'socket error (no error code)')
    assert.equal(describeSocketError(new Error('Unexpected server response: 401'), 'unknown').text, 'socket error: unexpected HTTP response 401')
  })

  it('a rejected URL or option: fixed text, the name only when it is a plain identifier', () => {
    const named = Object.assign(new SyntaxError('Invalid URL: host.example:4242'), { code: 'ERR_X', hostname: 'host.example' })
    assert.equal(describeSocketError(named, 'rejected').text, 'the daemon URL was rejected before connecting (SyntaxError)')
    const odd = Object.assign(new Error('host.example'), { name: 'host.example:4242' })
    assert.equal(describeSocketError(odd, 'rejected').text, 'the daemon URL was rejected before connecting')
  })

  it('ws constructor texts that name nothing are echoed exactly, taken from the real constructor', () => {
    const thrown = (url) => {
      try {
        // Throws synchronously inside the constructor, before any I/O.
        new WebSocket(url) // eslint-disable-line no-new
      } catch (err) {
        return err
      }
      return assert.fail(`ws did not throw for ${url}`)
    }
    const cases = [
      ['ftp://daemon.internal.example:4242/', 'The URL\'s protocol must be one of "ws:", "wss:", "http:", "https:", or "ws+unix:"'],
      ['ws+unix:', "The URL's pathname is empty"],
      ['ws://daemon.internal.example:4242/#frag', 'The URL contains a fragment identifier'],
    ]
    for (const [url, message] of cases) {
      const err = thrown(url)
      assert.equal(err.message, message, `ws reworded its constructor text for ${url}`)
      const out = describeSocketError(err, 'rejected')
      assert.equal(out.text, `the daemon URL was rejected before connecting: ${message}`)
      assert.equal(out.text.includes('daemon.internal.example'), false)
    }
  })

  it('the real Invalid URL throw carries the address and is not echoed', () => {
    const address = 'not a url host.example:4242'
    let err
    try {
      new WebSocket(address) // eslint-disable-line no-new
    } catch (e) {
      err = e
    }
    assert.ok(err && err.message.includes('host.example'), 'precondition: ws puts the address in this message')
    const out = describeSocketError(err, 'rejected')
    assert.equal(out.text, 'the daemon URL was rejected before connecting (SyntaxError)')
    assert.equal(out.text.includes('host.example'), false)
    assert.equal(out.text.includes('4242'), false)
  })

  it('a near miss of a fixed ws text is not echoed', () => {
    for (const base of ['The URL contains a fragment identifier', "The URL's pathname is empty", 'The URL\'s protocol must be one of "ws:", "wss:", "http:", "https:", or "ws+unix:"']) {
      for (const message of [`${base} at 10.1.2.3:9`, `${base}.`, ` ${base}`, base.toLowerCase()]) {
        const out = describeSocketError(new SyntaxError(message), 'rejected')
        assert.equal(out.text, 'the daemon URL was rejected before connecting (SyntaxError)', message)
      }
    }
  })

  it('a code that is not a plain identifier is treated as absent', () => {
    for (const code of [42, '', 'connect to host.example:80', 'lower_case', undefined, null]) {
      const out = describeSocketError(Object.assign(new Error('boom host.example'), { code }), 'open')
      assert.equal(out.code, null)
      assert.equal(out.text.includes('host.example'), false)
    }
    assert.equal(describeSocketError(null, 'open').code, null)
    assert.equal(describeSocketError('a string with host.example', 'open').text.includes('host.example'), false)
  })
})

describe('AgentControlClient: injected dial errors', () => {
  async function dial(makeError) {
    const logged = []
    const client = new AgentControlClient({
      url: 'ws://daemon.internal.example:4242',
      token: TOKEN,
      connectTimeoutMs: 2000,
      WebSocketImpl: fakeWebSocket(makeError),
      log: (...args) => logged.push(args.join(' ')),
    })
    const emitted = []
    client.on('error', (e) => emitted.push(e))
    let rejected
    await client.connect().then(() => assert.fail('connect must reject'), (e) => { rejected = e })
    return { rejected, logged, emitted }
  }

  it('a DNS-style error: rejection, emitted error, stack and log carry the code only', async () => {
    const host = 'daemon.internal.example'
    const { rejected, logged, emitted } = await dial(() => Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND', hostname: host }))
    assert.equal(rejected.code, 'ENOTFOUND')
    assert.equal(rejected.message, 'socket error while connecting to the daemon: ENOTFOUND')
    const everything = [rejected.message, rejected.stack, ...logged, ...emitted.map((e) => `${e.message}\n${e.stack}`)].join('\n')
    assert.equal(everything.includes(host), false)
    assert.equal(everything.includes('4242'), false)
    assert.ok(logged.some((l) => l.includes('ENOTFOUND')))
  })

  it('an error with no code: fixed generic text on every path', async () => {
    const { rejected, logged } = await dial(() => new Error('connect to 10.9.8.7:6543 failed'))
    assert.equal(rejected.code, undefined)
    assert.equal(rejected.message, 'socket error while connecting to the daemon (no error code)')
    const everything = [rejected.message, rejected.stack, ...logged].join('\n')
    assert.equal(everything.includes('10.9.8.7'), false)
    assert.equal(everything.includes('6543'), false)
  })

  it('a late codeless error after the open timeout makes no "after the connection was open" claim', async () => {
    const logged = []
    class SlowWebSocket extends EventEmitter {
      // Never opens. Like ws, close() on a socket still CONNECTING emits a codeless error.
      close() {
        setImmediate(() => this.emit('error', new Error('WebSocket was closed before the connection was established')))
      }
    }
    const client = new AgentControlClient({
      url: 'ws://daemon.internal.example:4242',
      token: TOKEN,
      connectTimeoutMs: 30,
      WebSocketImpl: SlowWebSocket,
      log: (...args) => logged.push(args.join(' ')),
    })
    const emitted = []
    client.on('error', (e) => emitted.push(e))
    let rejected
    await client.connect().then(() => assert.fail('connect must reject'), (e) => { rejected = e })
    assert.equal(rejected.code, 'TIMEOUT')
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.ok(emitted.length >= 1, 'the late error must have reached the client')
    const everything = [...logged, ...emitted.map((e) => e.message)].join('\n')
    assert.equal(everything.includes('after the connection was open'), false, everything)
    assert.ok(logged.some((l) => l.includes('socket error (no error code)')), everything)
  })

  it('a constructor that throws: rejected with fixed text, nothing registered, failed-connect state', async () => {
    const host = 'daemon.internal.example'
    class ThrowingWebSocket {
      constructor() {
        throw Object.assign(new SyntaxError(`Invalid URL: ws://${host}:4242`), { hostname: host, port: 4242 })
      }
    }
    const logged = []
    const client = new AgentControlClient({ url: `ws://${host}:4242`, token: TOKEN, WebSocketImpl: ThrowingWebSocket, log: (...a) => logged.push(a.join(' ')) })
    let rejected
    await client.connect().then(() => assert.fail('connect must reject'), (e) => { rejected = e })
    assert.equal(rejected.message, 'the daemon URL was rejected before connecting (SyntaxError)')
    for (const text of [rejected.message, rejected.stack, ...logged]) {
      assert.equal(text.includes(host), false)
      assert.equal(text.includes('4242'), false)
    }
    assert.equal(client.state, 'error')
    assert.equal(client._ws, null)
    await client.close()
    assert.equal(client.state, 'closed')
  })

  it('an error after open is reported as such', () => {
    const logged = []
    const client = new AgentControlClient({ url: 'ws://127.0.0.1:1', token: TOKEN, log: (...a) => logged.push(a.join(' ')) })
    client._state = 'ready'
    let emitted
    client.on('error', (e) => { emitted = e })
    client._onSocketError(Object.assign(new Error('read ECONNRESET 10.0.0.5:7777'), { code: 'ECONNRESET' }))
    assert.equal(emitted.message, 'socket error after the connection was open: ECONNRESET')
    assert.equal(logged.join('\n').includes('10.0.0.5'), false)
  })
})

describe('real CLI against a refused loopback port (#8218)', () => {
  it('neither the tool result nor stderr contains the port or any host spelling; the code is present', async () => {
    const port = await refusedPort()
    let stderr = ''
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [cliPath, 'agent-control', '--stdio', '--url', `ws://127.0.0.1:${port}`],
      env: { ...process.env, CHROXY_AGENT_CONTROL_TOKEN: TOKEN },
      stderr: 'pipe',
    })
    transport.stderr?.on('data', (c) => { stderr += c.toString('utf8') })
    const client = new Client({ name: 'test-harness', version: '0.0.0' }, { capabilities: {} })
    await client.connect(transport)
    try {
      const result = await client.callTool({ name: 'chroxy_list_sessions', arguments: {} })
      assert.equal(result.isError, true)
      const resultText = JSON.stringify(result)
      assert.ok(resultText.includes('ECONNREFUSED'), 'the tool result must carry the error code')
      assertNoDestination(resultText, port, 'tool result')

      const deadline = Date.now() + 5000
      while (!stderr.includes('ECONNREFUSED') && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25))
      assert.ok(stderr.includes('ECONNREFUSED'), 'stderr must carry the error code')
      assertNoDestination(stderr, port, 'stderr')
    } finally {
      await client.close()
      await transport.close()
    }
  })
})
