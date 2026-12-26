import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { redactCloudflaredOutput, OutputTail } from '../../src/tunnel/output-tail.js'

const FAKE_HOME = '/home/exampleuser'
const redact = (text, opts = {}) => redactCloudflaredOutput(text, { home: FAKE_HOME, ...opts })

describe('redactCloudflaredOutput (#9970)', () => {
  it('removes http, https and wss URLs', () => {
    const out = redact('connect to https://tunnel.example.com/path?x=1 and wss://edge.example.net:443/ws and http://localhost:8765/health')
    assert.ok(!out.includes('example.com'))
    assert.ok(!out.includes('example.net'))
    assert.ok(!out.includes('localhost:8765'))
    assert.match(out, /connect to \[redacted-url\] and \[redacted-url\] and \[redacted-url\]/)
  })

  it('removes bare *.trycloudflare.com hostnames', () => {
    const out = redact('quick tunnel quiet-fox-1234.trycloudflare.com is up')
    assert.ok(!out.includes('trycloudflare'))
  })

  it('removes the configured hostname, case-insensitively, even without a scheme', () => {
    const out = redact('ingress host my-tunnel.example.org ready; MY-TUNNEL.EXAMPLE.ORG again', { hostnames: ['my-tunnel.example.org'] })
    assert.ok(!/my-tunnel\.example\.org/i.test(out))
  })

  it('ignores empty or missing configured hostnames', () => {
    assert.equal(redact('plain line', { hostnames: [null, undefined, ''] }), 'plain line')
  })

  it('removes tunnel IDs and other UUIDs', () => {
    const id = '00000000-0000-0000-0000-000000000000'
    const out = redact(`tunnelID=${id} connIndex=0 event=0`)
    assert.ok(!out.includes(id))
    assert.match(out, /connIndex=0 event=0/)
  })

  it('removes account tags', () => {
    const tag = '0123456789abcdef0123456789abcdef'
    assert.ok(!redact(`accountTag="${tag}"`).includes(tag))
    assert.ok(!redact(`AccountTag: ${tag}`).includes(tag))
    assert.ok(!redact(`owned by ${tag}`).includes(tag))
  })

  it('removes --token values and TUNNEL_TOKEN', () => {
    assert.ok(!redact('cloudflared tunnel run --token SECRETVALUE123').includes('SECRETVALUE123'))
    assert.ok(!redact('cloudflared tunnel run --token=SECRETVALUE123').includes('SECRETVALUE123'))
    assert.ok(!redact('TUNNEL_TOKEN=SECRETVALUE123 cloudflared').includes('SECRETVALUE123'))
    assert.ok(!redact('TUNNEL_TOKEN: "SECRETVALUE123"').includes('SECRETVALUE123'))
  })

  it('removes eyJ... JWT-looking strings and long base64 runs', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl'
    assert.ok(!redact(`token ${jwt} rejected`).includes('eyJ'))
    const blob = 'dGhpcyBpcyBhIGZha2UgYmFzZTY0IGJsb2Igd2l0aCBubyBtZWFuaW5n'
    assert.ok(!redact(`blob ${blob}`).includes(blob))
  })

  it('removes Authorization values', () => {
    const out = redact('Authorization: Bearer abc123def456 sent')
    assert.ok(!out.includes('abc123def456'))
    assert.ok(!redact('authorization=plainsecret').includes('plainsecret'))
  })

  it('removes credentials-file and certificate paths', () => {
    const out = redact('Tunnel credentials file /srv/data/.cloudflared/00000000-0000-0000-0000-000000000000.json not found; cert at ~/.cloudflared/cert.pem')
    assert.ok(!out.includes('.cloudflared'))
    assert.ok(!out.includes('.json'))
    assert.ok(!out.includes('cert.pem'))
  })

  it('removes the home directory path, including other users on the usual layouts', () => {
    const out = redact(`reading ${FAKE_HOME}/.cloudflared/config.yml and /Users/someone/x and C:\\Users\\someone\\y`)
    assert.ok(!out.includes('exampleuser'))
    assert.ok(!out.includes('someone'))
  })

  it('keeps the diagnostic text around the redactions', () => {
    const out = redact('INF Initial protocol quic\nERR Unable to establish connection with Cloudflare edge error="timeout"')
    assert.match(out, /Initial protocol quic/)
    assert.match(out, /Unable to establish connection with Cloudflare edge/)
  })
})

describe('OutputTail (#9970)', () => {
  it('keeps only the last 20 lines', () => {
    const tail = new OutputTail({ home: FAKE_HOME })
    for (let i = 1; i <= 50; i++) tail.push(`line ${i}\n`)
    const lines = tail.lines()
    assert.equal(lines.length, 20)
    assert.equal(lines[0], 'line 31')
    assert.equal(lines[19], 'line 50')
  })

  it('never keeps more than 4 KB of text', () => {
    const tail = new OutputTail({ home: FAKE_HOME })
    for (let i = 0; i < 200; i++) tail.push(`${'x'.repeat(100)} ${i}\n`)
    assert.ok(tail.text('\n').length <= 4096)
    tail.push('y'.repeat(100_000)) // one endless line
    assert.ok(tail.text('\n').length <= 4096)
    assert.ok(tail._partial.length <= 4096 || tail._partial === '')
  })

  it('redacts a token split across two data chunks', () => {
    const tail = new OutputTail({ home: FAKE_HOME })
    tail.push('run --token SECRETVAL')
    tail.push('UE123 now\n')
    assert.ok(!tail.text().includes('SECRETVALUE123'))
    assert.ok(!tail.text().includes('UE123'))
  })

  it('holds redacted lines only, including a line still in progress', () => {
    const tail = new OutputTail({ hostnames: ['host.example.com'], home: FAKE_HOME })
    tail.push('connected to host.example.com\nstill writing https://host.exam')
    assert.ok(!JSON.stringify(tail._lines).includes('host.example.com'))
    assert.ok(!tail.text().includes('https://host'))
  })

  it('handles CRLF and drops blank lines', () => {
    const tail = new OutputTail({ home: FAKE_HOME })
    tail.push('a\r\n\r\nb\r\n')
    assert.deepEqual(tail.lines(), ['a', 'b'])
  })
})
