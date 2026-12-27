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

  it('removes the whole label run before .trycloudflare.com, whatever comes before it', () => {
    for (const [input, expected] of [
      ['%ab.trycloudflare.com', '%[redacted-host]'],
      ['%face.trycloudflare.com', '%[redacted-host]'],
      ['%2Fabc.trycloudflare.com', '%[redacted-host]'],
      ['u=https%3A%2F%2Fa-b.c.trycloudflare.com%2Fp', 'u=https%3A%2F%[redacted-host]%2Fp'],
      ['x=abc.trycloudflare.com/y', 'x=[redacted-host]/y'],
    ]) {
      assert.equal(redact(input), expected, input)
    }
  })

  it('removes URL userinfo whatever the length of the scheme', () => {
    for (const n of [1, 63, 64, 65, 66, 1000, 3000]) {
      const out = redact(`${'a'.repeat(n)}://alice:SECRETB@proxy.example/x`)
      assert.ok(!out.includes('SECRETB') && !out.includes('alice'), `${n}: ${out}`)
      assert.match(out, /@proxy\.example\/x/)
    }
    assert.ok(!redact('x ' + 'a.b+c-'.repeat(200) + 'd://u:SECRETB@h').includes('SECRETB'))
    // not a scheme: glued to an underscore word, so there is no URL to take userinfo from
    assert.ok(redact('_a://u:KEEPME@h').includes('KEEPME'))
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

  it('removes a quoted credentials value that holds an escaped quote, to the real closing quote', () => {
    assert.equal(
      redact('credentials-file="/a/b \\"SECRETQ\\" c.json" next=1'),
      'credentials-file=[redacted-path] next=1',
    )
    const json = redact('{"credentials-file":"/srv/private\\"customer dir/creds","x":1}')
    assert.ok(!/private|customer|creds/.test(json), json)
    assert.match(json, /"x":1/)
    const cert = redact('origincert="/a/b\\"S3 c.pem" k=v')
    assert.ok(!/S3|c\.pem/.test(cert), cert)
    assert.match(cert, /k=v/)
    const pem = redact('cert-pem="/a/\\"S1\\"/b.pem" k=v')
    assert.ok(!/S1|b\.pem/.test(pem), pem)
    assert.match(pem, /k=v/)
    const single = redact("origincert='/a/it\\'s S2/c' k=v")
    assert.ok(!/S2/.test(single), single)
    // unterminated: to end of line
    const open = redact('credentials-file="/a/b SECRETU more')
    assert.ok(!/SECRETU|more/.test(open), open)
  })

  it('keeps the text after a quoted value that ends in an escaped backslash', () => {
    // JSON-escaped: `\\` is a backslash and `\"` the closing quote.
    // Double-serialized: inner `"C:\\dir\\"` serialized again is `\"C:\\\\dir\\\\\"` (four backslashes, then `\"`).
    const a = redact('origincert=\\"C:\\\\\\\\private dir\\\\\\\\\\" retry exhausted: \\"permission denied\\"')
    assert.ok(!/private dir/.test(a), a)
    assert.match(a, /retry exhausted: \\"permission denied\\"/)
    const b = redact('{\\"credentials-file\\":\\"p\\\\\\\\\\", \\"k\\":1}')
    assert.ok(!/credentials-file\\\\":\\\\"p/.test(b), b)
    assert.match(b, /, \\"k\\":1\}/)
    // plain quotes: an escaped backslash right before the closing quote
    const c = redact('origincert="C:\\\\private dir\\\\" retry exhausted: "permission denied"')
    assert.ok(!/private dir/.test(c), c)
    assert.match(c, /retry exhausted: "permission denied"/)
  })

  it('removes a JSON-escaped quoted value that has a space and a trailing text', () => {
    const out = redact('{\\"credentials-file\\":\\"/srv/my dir/c\\",\\"x\\":1}')
    assert.ok(!/my dir/.test(out), out)
    assert.match(out, /\\"x\\":1/)
  })

  it('reads double-serialized values: three backslashes then a quote is an embedded quote', () => {
    // inner "a\"b" serialized again is \"a\\\"b\"
    const embedded = redact('credentials-file \\"a\\\\\\"SECRETB c\\" next=1')
    assert.ok(!/SECRETB|a\\\\/.test(embedded), embedded)
    assert.match(embedded, /next=1/)
    // inner "C:\\dir\\" serialized again is \"C:\\\\dir\\\\\": four backslashes then \" is the closer
    const closing = redact('credentials-file \\"C:\\\\\\\\dir x\\\\\\\\\\" next=2')
    assert.ok(!/dir x/.test(closing), closing)
    assert.match(closing, /next=2/)
    // both in one value
    const both = redact('origincert=\\"/a\\\\\\"S9\\\\\\"b\\\\\\\\\\" tail=3')
    assert.ok(!/S9/.test(both), both)
    assert.match(both, /tail=3/)
  })

  it('redacts many short quoted credentials values on one line, each once', () => {
    const line = 'credentials-file="a" '.repeat(150)
    const out = redact(line)
    assert.ok(!/credentials-file="a"/.test(out))
    assert.equal(out.split('[redacted-path]').length - 1, 150)
    const j = redact('credentials-file \\"a\\" '.repeat(150))
    assert.equal(j.split('[redacted-path]').length - 1, 150)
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

  it('removes the exact home wherever it ends a path segment, but not a longer name', () => {
    const opts = { home: '/home/exampleuser' }
    assert.equal(redactCloudflaredOutput('HOME=/home/exampleuser cloudflared', opts), 'HOME=~ cloudflared')
    assert.equal(redactCloudflaredOutput('cd /home/exampleuser/x and /home/exampleuser', opts), 'cd ~/x and ~')
    assert.equal(redactCloudflaredOutput('"/home/exampleuser" and (/home/exampleuser)', opts), '"~" and (~)')
    assert.equal(redactCloudflaredOutput('/home/exampleuser: denied', opts), '~: denied')
    for (const longer of ['/home/exampleuser2/x', '/home/exampleuser.bak', '/home/exampleuser-old', '/home/exampleuserü']) {
      assert.equal(redactCloudflaredOutput(`p ${longer}`, opts), `p ${longer}`)
    }
  })

  it('accepts that a home which is a prefix of "name else" is redacted (the user\'s own home wins)', () => {
    assert.equal(
      redactCloudflaredOutput('ERR mkdir /home/someone else: permission denied', { home: '/home/someone' }),
      'ERR mkdir ~ else: permission denied',
    )
  })

  it('does not match the configured hostname inside a longer name', () => {
    const opts = { hostnames: ['host.example.org'] }
    assert.equal(redact('dial tcp host.example.org.au:443', opts), 'dial tcp host.example.org.au:443')
    assert.equal(redact('see host.example.organization now', opts), 'see host.example.organization now')
    assert.equal(redact('x host.example.org-2 y', opts), 'x host.example.org-2 y')
  })

  it('redacts the configured hostname at a real right boundary', () => {
    const opts = { hostnames: ['host.example.org'] }
    assert.equal(redact('at host.example.org.', opts), 'at [redacted-host].')
    assert.equal(redact('at host.example.org:443/x', opts), 'at [redacted-host]:443/x')
    assert.equal(redact('at HOST.EXAMPLE.ORG', opts), 'at [redacted-host]')
    assert.equal(redact('at "host.example.org", ok', opts), 'at "[redacted-host]", ok')
    assert.equal(redact('at a.b.host.example.org/p', opts), 'at [redacted-host]/p')
  })

  it('redacts a URL-encoded configured hostname without eating the encoding', () => {
    const opts = { hostnames: ['tun.example.org'] }
    assert.equal(redact('u=https%3A%2F%2Ftun.example.org%2Fp', opts), 'u=https%3A%2F%2F[redacted-host]%2Fp')
    assert.equal(redact('u=%2Ftun.example.org', opts), 'u=%2F[redacted-host]')
    // A subdomain label is never left in part: its whole run goes, even if that eats a `%2F`.
    assert.equal(redact('u=https%3A%2F%2Fsub.tun.example.org', opts), 'u=https%3A%2F%[redacted-host]')
    assert.equal(redact('u=%2Fface.tun.example.org', opts), 'u=%[redacted-host]')
    assert.equal(redact('%2Fabc.tun.example.org', opts), '%[redacted-host]')
    assert.equal(redact('100%abc.tun.example.org', opts), '100%[redacted-host]')
    assert.equal(redact('100%ab.cd.tun.example.org', opts), '100%[redacted-host]')
    assert.equal(redact('xtun.example.org', opts), 'xtun.example.org')
    // a bare `%` that is not a percent-escape does not shield the host
    assert.equal(redact('100%tun.example.org', opts), '100%[redacted-host]')
    assert.equal(redact('100%sub.tun.example.org', opts), '100%[redacted-host]')
  })
})

describe('redaction runs in linear time on hostile input (#9970)', () => {
  const MAX_MS = 250
  const timed = (text) => {
    const t0 = process.hrtime.bigint()
    const out = redactCloudflaredOutput(text, { home: FAKE_HOME, hostnames: ['host.example.org'] })
    const ms = Number(process.hrtime.bigint() - t0) / 1e6
    return { out, ms }
  }
  for (const n of [40, 1000, 4000]) {
    it(`JSON-escaped credentials value, ${n} backslashes, no terminator`, () => {
      const { ms } = timed('credentials-file \\"' + '\\'.repeat(n))
      assert.ok(ms < MAX_MS, `${ms}ms`)
    })
    it(`plain-quoted credentials value, ${n} backslashes, no terminator`, () => {
      const { ms } = timed('credentials-file "' + '\\'.repeat(n))
      assert.ok(ms < MAX_MS, `${ms}ms`)
      assert.ok(timed("origincert '" + '\\'.repeat(n)).ms < MAX_MS)
    })
  }
  it('4000 repeated escaped quotes after a credentials key', () => {
    const { ms } = timed('credentials-file \\"' + '\\"'.repeat(4000))
    assert.ok(ms < MAX_MS, `${ms}ms`)
    assert.ok(timed('credentials-file "' + '\\"'.repeat(4000)).ms < MAX_MS)
  })
  it('other hostile shapes: long label runs, dots, whitespace, many keys', () => {
    for (const text of [
      'a.'.repeat(2000), 'a'.repeat(4000), '-'.repeat(4000), ' '.repeat(4000),
      'credentials-file '.repeat(250), 'host.example.org.'.repeat(250), 'eyJ' + 'a.'.repeat(1500),
      'TUNNEL_TOKEN '.repeat(300), 'a=b&'.repeat(1000), '%2F'.repeat(1300),
    ]) {
      const { ms } = timed(text)
      assert.ok(ms < 1000, `${ms}ms for ${text.slice(0, 20)}`)
    }
  })
  it('a very long complete line in one chunk is cut before it is redacted', () => {
    const tail = new OutputTail({ home: FAKE_HOME })
    const t0 = process.hrtime.bigint()
    tail.push('a.'.repeat(500_000) + '--token SECRETTAIL\nINF ok\n')
    const ms = Number(process.hrtime.bigint() - t0) / 1e6
    assert.ok(ms < 2000, `${ms}ms`)
    assert.ok(!tail.text().includes('SECRETTAIL'))
    assert.match(tail.text(), /INF ok/)
  })
})

describe('redaction cost grows linearly with line length (#9970)', () => {
  const opts = { home: FAKE_HOME, hostnames: ['host.example.org'] }
  const once = (text) => {
    const t0 = process.hrtime.bigint()
    redactCloudflaredOutput(text, opts)
    return Number(process.hrtime.bigint() - t0) / 1e6
  }
  // #10028 — the timings are a few milliseconds, so a GC pause or a busy
  // runner can break one comparison on its own. Small and large runs are
  // interleaved, so a slow stretch lands on both sizes; the minimum of the runs
  // is the cost (noise only ever adds time); and a failed ratio is measured
  // again before it counts. A quadratic redactor quadruples on every attempt,
  // so the retries cost the check none of its power.
  const RUNS = 7
  const ATTEMPTS = 3
  const costs = (smallText, largeText) => {
    once(smallText); once(largeText) // warm up
    let small = Infinity
    let large = Infinity
    for (let i = 0; i < RUNS; i++) {
      small = Math.min(small, once(smallText))
      large = Math.min(large, once(largeText))
    }
    return { small, large }
  }
  const shapes = {
    'dotted labels': (n) => 'a.'.repeat(n / 2),
    'slashes': (n) => '/'.repeat(n),
    'path segments': (n) => '/a'.repeat(n / 2),
    'segments then a near extension': (n) => '/a.jso'.repeat(n / 6),
    'separators and dots': (n) => '/.'.repeat(n / 2),
    'trycloudflare tails': (n) => 'a.trycloudflare.co'.repeat(n / 18),
    'host-like tails': (n) => 'a.host.example.or'.repeat(n / 17),
    'host with dotted prefix': (n) => `${'a.'.repeat((n - 16) / 2)}host.example.org%`,
    'repeated hosts': (n) => 'host.example.org.'.repeat(n / 17),
    'many short quoted values': (n) => 'credentials-file="a" '.repeat(n / 21),
    'many short JSON-escaped values': (n) => 'credentials-file \\"a\\" '.repeat(n / 22),
    'url-ish scheme runs': (n) => 'a.'.repeat(n / 2) + '://',
    'long scheme then userinfo': (n) => 'a'.repeat(n) + '://u:p@h',
    'dotted then a real path': (n) => `${'a.'.repeat(n / 2 - 8)}/x/y.json`,
  }
  for (const [name, make] of Object.entries(shapes)) {
    it(`32 KB costs less than about 3x 16 KB: ${name}`, () => {
      // Called directly, so the 4 KB tail cut does not hide the growth.
      const smallText = make(16384)
      const largeText = make(32768)
      const seen = []
      for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
        const { small, large } = costs(smallText, largeText)
        seen.push(`16KB ${small.toFixed(2)}ms, 32KB ${large.toFixed(2)}ms`)
        if (large < 3 * small + 1) return
      }
      assert.fail(`32 KB cost more than 3x 16 KB on every attempt: ${seen.join('; ')}`)
    })
  }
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
