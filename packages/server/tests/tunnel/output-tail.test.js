import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { redactCloudflaredOutput, OutputTail } from '../../src/tunnel/output-tail.js'

const FAKE_HOME = '/home/exampleuser'
const redact = (text, opts = {}) => redactCloudflaredOutput(text, { home: FAKE_HOME, ...opts })

describe('redactCloudflaredOutput (#9970): what is removed', () => {
  it('removes bare *.trycloudflare.com hostnames, with or without a scheme', () => {
    const out = redact('quick tunnel quiet-fox-1234.trycloudflare.com is up at https://quiet-fox-1234.trycloudflare.com/x')
    assert.ok(!out.includes('trycloudflare'), out)
    assert.ok(!out.includes('quiet-fox'), out)
  })

  it('removes the configured hostname and its subdomains, case-insensitively, with or without a scheme', () => {
    const out = redact('ingress host my-tunnel.example.org ready; MY-TUNNEL.EXAMPLE.ORG; https://api.my-tunnel.example.org/p', { hostnames: ['my-tunnel.example.org'] })
    assert.ok(!/my-tunnel\.example\.org/i.test(out), out)
  })

  it('does not treat a longer name that merely ends the same way as the configured host', () => {
    const out = redact('lookup evilhost.example.org', { hostnames: ['host.example.org'] })
    assert.match(out, /evil/)
  })

  it('ignores empty or missing configured hostnames', () => {
    assert.equal(redact('plain line', { hostnames: [null, undefined, ''] }), 'plain line')
  })

  it('removes tunnel IDs and other UUIDs, in any case, with or without dashes', () => {
    const id = '00000000-0000-0000-0000-000000000000'
    const out = redact(`tunnelID=${id} connIndex=0 event=0`)
    assert.ok(!out.includes(id))
    assert.match(out, /connIndex=0 event=0/)
    const mixed = 'ABCDEF01-2345-6789-abcd-ef0123456789'
    assert.ok(!redact(`id ${mixed}`).includes('ABCDEF01'))
    assert.ok(!redact('id ABCDEF0123456789abcdef0123456789').includes('ABCDEF0123'))
  })

  it('removes account tags', () => {
    const tag = '0123456789abcdef0123456789abcdef'
    assert.ok(!redact(`accountTag="${tag}"`).includes(tag))
    assert.ok(!redact(`AccountTag: ${tag}`).includes(tag))
    assert.ok(!redact(`owned by ${tag}`).includes(tag))
  })

  it('removes --token values', () => {
    assert.ok(!redact('cloudflared tunnel run --token SECRETVALUE123').includes('SECRETVALUE123'))
    assert.ok(!redact('cloudflared tunnel run --token=SECRETVALUE123').includes('SECRETVALUE123'))
  })

  it('removes TUNNEL_TOKEN in any case, whatever separates it from the value', () => {
    for (const line of [
      'TUNNEL_TOKEN=SECRETVALUE123 cloudflared',
      'TUNNEL_TOKEN: "SECRETVALUE123"',
      'env TUNNEL_TOKEN abc123x',
      'env tunnel_token   abc123x ok',
      '{"TUNNEL_TOKEN":"abc123x"}',
      '{\\"TUNNEL_TOKEN\\":\\"abc123x\\"}',
      'Tunnel_Token = abc123x',
    ]) {
      const out = redact(line)
      assert.ok(!/SECRETVALUE123|abc123x/.test(out), `${line} -> ${out}`)
    }
  })

  it('removes secret query parameters', () => {
    for (const p of ['token', 'access_token', 'secret', 'password', 'client_secret', 'api_key']) {
      const out = redact(`GET /cb?a=1&${p}=hunter2value&b=2`)
      assert.ok(!out.includes('hunter2value'), `${p}: ${out}`)
      assert.match(out, /a=1/)
      assert.match(out, /b=2/)
    }
  })

  it('removes credentials embedded in a URL', () => {
    assert.ok(!redact('proxy https://user:pw0rd@proxy.example.net:3128/').includes('pw0rd'))
  })

  it('removes eyJ... JWT-looking strings and long base64 runs', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl'
    assert.ok(!redact(`token ${jwt} rejected`).includes('eyJ'))
    const blob = 'dGhpcyBpcyBhIGZha2UgYmFzZTY0IGJsb2Igd2l0aCBubyBtZWFuaW5n'
    assert.ok(!redact(`blob ${blob}`).includes(blob))
  })

  it('removes the whole value of Authorization, Proxy-Authorization and Cookie headers, whatever the scheme', () => {
    const digest = redact('Authorization: Digest username="fake-user", nonce="short-nonce", response="fake-response" end')
    for (const v of ['fake-user', 'short-nonce', 'fake-response']) assert.ok(!digest.includes(v), digest)
    assert.ok(!redact('Authorization: Bearer abc123def456 sent').includes('abc123def456'))
    assert.ok(!redact('authorization=plainsecret').includes('plainsecret'))
    assert.ok(!redact('Proxy-Authorization: Negotiate fakeblob').includes('fakeblob'))
    assert.ok(!redact('Cookie: a=fakecookie1; b=fakecookie2').includes('fakecookie'))
    assert.ok(!redact('Set-Cookie: sid=fakesid; Path=/').includes('fakesid'))
  })

  it('removes Authorization values in JSON and JSON-escaped form', () => {
    const json = redact('{"Authorization":"Digest realm=\\"fake-realm\\", cnonce=\\"zq\\", opaque=\\"fake-opaque\\"","x":1}')
    assert.ok(!json.includes('fake-realm') && !json.includes('zq') && !json.includes('fake-opaque'), json)
    assert.ok(!redact('headers={"Authorization": "Basic ZmFrZQ=="}').includes('ZmFrZQ'))
  })

  it('removes the value of a credentials-file style key whatever its shape', () => {
    const a = redact('Settings: map[credentials-file:/run/secrets/tunnel-credentials]')
    assert.ok(!a.includes('tunnel-credentials') && !a.includes('/run/secrets'), a)
    const b = redact('Tunnel credentials file creds.json not found')
    assert.ok(!b.includes('creds.json'), b)
    const c = redact('origincert=/etc/odd/certfile and cred-file: mystery')
    assert.ok(!c.includes('certfile') && !c.includes('mystery'), c)
  })

  it('removes a quoted credentials-file value that has spaces or backslashes, to its closing quote', () => {
    const spaced = redact('credentials-file="/srv/private data/customer secrets.json" next=ok')
    assert.ok(!/private|customer|secrets/.test(spaced), spaced)
    assert.match(spaced, /next=ok/)
    const win = redact('credentials-file="C:\\private\\tunnel-credentials" next=ok')
    assert.ok(!/private|tunnel-credentials/.test(win), win)
    assert.match(win, /next=ok/)
    const esc = redact('{\\"credentials-file\\":\\"C:\\\\private dir\\\\creds\\\\\\",\\"other\\":1}')
    assert.ok(!/private dir|creds/.test(esc), esc)
    const single = redact("origincert: '/srv/my certs/cert' tail=ok")
    assert.ok(!/my certs/.test(single), single)
    assert.match(single, /tail=ok/)
    const unquoted = redact('credentials-file: /srv/private data/x.json and more')
    assert.ok(!/private data|x\.json|more/.test(unquoted), unquoted)
  })

  it('removes a bare .json / .pem credentials path without eating the text after it', () => {
    const out = redact('open /srv/data/.cloudflared/00000000-0000-0000-0000-000000000000.json: permission denied')
    assert.ok(!out.includes('.cloudflared') && !out.includes('.json'), out)
    assert.match(out, /permission denied/)
  })

  it('removes the exact home directory, including one with a space, and its Windows forms', () => {
    const out = redactCloudflaredOutput('reading /home/exampleuser/.cloudflared/config.yml', { home: '/home/exampleuser' })
    assert.equal(out, 'reading ~/.cloudflared/config.yml')
    const spaced = redactCloudflaredOutput('read /Users/John Smith/.cloudflared/config.yml and /Users/John Smith', { home: '/Users/John Smith' })
    assert.ok(!spaced.includes('John') && !spaced.includes('Smith'), spaced)
    const win = redactCloudflaredOutput('a C:\\Users\\Jane Doe\\x b C:/Users/Jane Doe/y c c:\\users\\jane doe\\z', { home: 'C:\\Users\\Jane Doe' })
    assert.ok(!/Jane|Doe/i.test(win), win)
    assert.equal(redactCloudflaredOutput('cd /home/exampleuser', { home: '/home/exampleuser' }), 'cd ~')
  })
})

describe('redactCloudflaredOutput (#9970): diagnostics stay readable', () => {
  const keep = [
    'error="io.EOF"',
    'context.Canceled: INTERNAL_ERROR (remote)',
    'net.OpError: read udp 192.0.2.1:50000->198.41.200.13:7844: i/o timeout',
    'github.com/cloudflare/cloudflared/connection.(*quicConnection).Serve',
    'cloudflared.service: Main process exited, code=exited, status=0/SUCCESS',
    'dial tcp 198.41.200.13:7844: i/o timeout',
    'dial tcp [2001:db8::1]:443',
    'lookup api.cloudflare.com on 1.1.1.1:53: no such host',
    'Starting metrics server on localhost:20241/metrics',
    'ERR mkdir /home/someone else: permission denied',
    'Failed to initialize.Retrying',
    'Initiating graceful shutdown due to signal terminated',
    'Updated to new version 2026.10.7',
    'INF Registered tunnel connection connIndex=0 location=zzz01 protocol=quic',
    'Connected to region1.v2.argotunnel.com using config.yml',
  ]
  for (const line of keep) {
    it(`keeps: ${line}`, () => {
      assert.equal(redactCloudflaredOutput(line, { home: '/home/exampleuser', hostnames: ['tunnel.example.org'] }), line)
    })
  }

  it('keeps another user home path even when the real home is a prefix of its name', () => {
    assert.equal(
      redactCloudflaredOutput('ERR mkdir /home/someone else: permission denied', { home: '/home/someone' }),
      'ERR mkdir /home/someone else: permission denied',
    )
  })
})

describe('OutputTail (#9970)', () => {
  const bytes = (s) => Buffer.byteLength(s)
  const total = (tail) => bytes(tail.text())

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
    tail.push('connected to host.example.com\nstill writing wss://host.exam')
    assert.ok(!JSON.stringify(tail._lines).includes('host.example.com'))
    assert.ok(!tail.text().includes('host.example.com'))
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

  it('does not leak a token split exactly at the overflow boundary', () => {
    const tail = new OutputTail({ home: FAKE_HOME })
    const head = 'a '.repeat(2046) // 4092 bytes
    tail.push(`${head}--tok`)
    tail.push('en SHORTSECRET\n')
    assert.ok(!tail.text().includes('SHORTSECRET'), tail.text())
    const t2 = new OutputTail({ home: FAKE_HOME })
    t2.push(`${head}TUNNEL_TOKEN=`)
    t2.push('SHORTSECRET\nINF ok\n')
    assert.ok(!t2.text().includes('SHORTSECRET'), t2.text())
    assert.match(t2.text(), /INF ok/)
  })

  it('stores within the 4 KB budget in bytes: ASCII lines, separators included', () => {
    const tail = new OutputTail({ home: FAKE_HOME })
    for (let i = 0; i < 40; i++) tail.push(`${'ab '.repeat(300)}\n`)
    const stored = tail._lines.reduce((n, l) => n + bytes(l), 0) + 3 * (tail._lines.length - 1)
    assert.ok(stored <= 4096, `stored ${stored}`)
    assert.ok(total(tail) <= 4096)
    assert.ok(tail._lines.length >= 1)
  })

  it('stores within the 4 KB budget in bytes: multibyte (Japanese) lines', () => {
    const tail = new OutputTail({ home: FAKE_HOME })
    for (let i = 0; i < 40; i++) tail.push(`${'接続エラーが発生しました '.repeat(60)}\n`)
    const stored = tail._lines.reduce((n, l) => n + bytes(l), 0) + 3 * (tail._lines.length - 1)
    assert.ok(stored <= 4096, `stored ${stored}`)
    assert.ok(total(tail) <= 4096, `text ${total(tail)}`)
    assert.ok(!tail.text().includes('\uFFFD'))
    // One endless multibyte line
    tail.push('接続'.repeat(10_000))
    assert.ok(total(tail) <= 4096)
    assert.ok(!tail.text().includes('\uFFFD'))
  })

  it('counts the unfinished line together with the complete ones', () => {
    const tail = new OutputTail({ home: FAKE_HOME })
    for (let i = 0; i < 5; i++) tail.push(`${'ab '.repeat(300)}\n`) // ~900 bytes each
    tail.push('cd '.repeat(900)) // ~2700 bytes, unfinished
    const stored = tail._lines.reduce((n, l) => n + bytes(l), 0) + 3 * Math.max(0, tail._lines.length - 1)
    assert.ok(stored + bytes(tail._partial) + 3 <= 4096, `stored ${stored} + partial ${bytes(tail._partial)}`)
    assert.ok(total(tail) <= 4096, `text ${total(tail)}`)
    assert.match(tail.text(), /cd cd cd/)
  })

  it('handles CRLF and drops blank lines', () => {
    const tail = new OutputTail({ home: FAKE_HOME })
    tail.push('a\r\n\r\nb\r\n')
    assert.deepEqual(tail.lines(), ['a', 'b'])
  })
})
