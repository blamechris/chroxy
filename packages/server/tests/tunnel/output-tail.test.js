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

  it('removes the value of a credentials-file style key whatever its shape', () => {
    const a = redact('Settings: map[credentials-file:/run/secrets/tunnel-credentials]')
    assert.ok(!a.includes('tunnel-credentials') && !a.includes('/run/secrets'), a)
    const b = redact('Tunnel credentials file creds.json not found')
    assert.ok(!b.includes('creds.json'), b)
    const c = redact('origincert=/etc/odd/certfile and cred-file: mystery')
    assert.ok(!c.includes('certfile') && !c.includes('mystery'), c)
  })

  it('removes the whole value of Authorization, Proxy-Authorization and Cookie headers, whatever the scheme', () => {
    const digest = redact('Authorization: Digest username="fake-user", nonce="short-nonce", response="fake-response" end')
    for (const v of ['fake-user', 'short-nonce', 'fake-response']) assert.ok(!digest.includes(v), digest)
    const proxy = redact('Proxy-Authorization: Negotiate fakeblob')
    assert.ok(!proxy.includes('fakeblob'), proxy)
    const cookie = redact('Cookie: a=fakecookie1; b=fakecookie2')
    assert.ok(!cookie.includes('fakecookie'), cookie)
    const setCookie = redact('Set-Cookie: sid=fakesid; Path=/')
    assert.ok(!setCookie.includes('fakesid'), setCookie)
  })

  it('removes Authorization values in JSON and JSON-escaped form', () => {
    const json = redact('{"Authorization":"Digest realm=\\"fake-realm\\", cnonce=\\"zq\\", opaque=\\"fake-opaque\\"","x":1}')
    assert.ok(!json.includes('fake-realm') && !json.includes('zq') && !json.includes('fake-opaque'), json)
    const plain = redact('headers={"Authorization": "Basic ZmFrZQ=="}')
    assert.ok(!plain.includes('ZmFrZQ'), plain)
  })

  it('removes hostnames other than the configured one', () => {
    const cfg = redact('Updated to new configuration config="{\\"ingress\\":[{\\"hostname\\":\\"other.example.org\\",\\"service\\":\\"http://localhost:8765\\"}]}"')
    assert.ok(!cfg.includes('other.example.org') && !cfg.includes('localhost:8765'), cfg)
    assert.ok(!redact('lookup abc.example.org on 10.0.0.1:53: no such host').includes('abc.example.org'))
    assert.ok(!redact('dial tcp: lookup db.internal.example.net: timeout').includes('db.internal.example.net'))
    assert.ok(!redact('connecting to sub.example.co.uk now').includes('example.co.uk'))
    assert.ok(!redact('host: svc.example.org').includes('svc.example.org'))
  })

  it('keeps Cloudflare edge names and ordinary file names', () => {
    const out = redact('Connected to region1.v2.argotunnel.com using config.yml')
    assert.match(out, /region1\.v2\.argotunnel\.com/)
    assert.match(out, /config\.yml/)
  })

  it('handles a home path that contains a space', () => {
    const out = redactCloudflaredOutput('read /Users/John Smith/.cloudflared/config.yml and C:\\Users\\Jane Doe\\x', { home: '/Users/John Smith' })
    assert.ok(!out.includes('John') && !out.includes('Smith') && !out.includes('Jane') && !out.includes('Doe'), out)
    const other = redactCloudflaredOutput('read /Users/Ann Lee/.cloudflared/cert.pem', { home: '/home/x' })
    assert.ok(!other.includes('Ann') && !other.includes('Lee'), other)
    const hs = redactCloudflaredOutput('using /home/some one/work/file', { home: '/home/x' })
    assert.ok(!hs.includes('some one'), hs)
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

  it('suppresses the rest of a line that overflowed, up to the next newline', () => {
    const tail = new OutputTail({ home: FAKE_HOME })
    tail.push('x '.repeat(2050) + '--token ')
    tail.push('FAKE-SHORT-TOKEN')
    tail.push(' more\nINF next line\n')
    const text = tail.text('\n')
    assert.ok(!text.includes('FAKE-SHORT-TOKEN') && !text.includes('more'), text)
    assert.match(text, /line truncated/)
    assert.match(text, /INF next line/)
  })

  it('enforces the 4 KB and per-line budgets on what it stores', () => {
    const tail = new OutputTail({ home: FAKE_HOME })
    for (let i = 0; i < 40; i++) tail.push(`${'ab '.repeat(1000)}\n`)
    const stored = tail._lines.reduce((n, l) => n + l.length + 1, 0)
    assert.ok(stored <= 4096, `stored ${stored}`)
    assert.ok(tail._lines.every((l) => l.length <= 1100))
    assert.ok(tail._lines.length >= 1)
  })

  it('handles CRLF and drops blank lines', () => {
    const tail = new OutputTail({ home: FAKE_HOME })
    tail.push('a\r\n\r\nb\r\n')
    assert.deepEqual(tail.lines(), ['a', 'b'])
  })
})
