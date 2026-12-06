// #5683 (PR-2) — tests for the POST/GET/DELETE /api/pages publish API.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHttpHandler } from '../src/http-routes.js'
import { PagesStore } from '../src/pages-store.js'

let dir, store, httpServer, base

function mockServer() {
  return {
    apiToken: 'tok',
    serverMode: 'multi',
    pagesStore: store,
    _pagesRateLimiter: null,
    _validateBearerAuth() { return false },
    // Primary-token gate: only the literal primary token 'tok' passes; 'bound'
    // models a pairing-bound token (rejected as insufficient class).
    _validatePrimaryBearerAuth(req, res) {
      const h = req.headers['authorization'] || ''
      const tok = h.startsWith('Bearer ') ? h.slice(7) : null
      if (tok === 'tok') return true
      res.writeHead(403, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: tok === 'bound' ? 'primary_token_required' : 'unauthorized' }))
      return false
    },
  }
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'chroxy-pages-api-'))
  store = new PagesStore({ pagesDir: dir, maxPageBytes: 2 * 1024 * 1024 })
  httpServer = createServer(createHttpHandler(mockServer()))
  httpServer.listen(0, '127.0.0.1')
  await once(httpServer, 'listening')
  base = `http://127.0.0.1:${httpServer.address().port}`
})

after(() => {
  httpServer?.close()
  rmSync(dir, { recursive: true, force: true })
})

const auth = (tok = 'tok') => ({ Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' })

test('POST /api/pages publishes and the page is then served at its slug', async () => {
  const res = await fetch(`${base}/api/pages`, {
    method: 'POST', headers: auth(), body: JSON.stringify({ title: 'Report', html: '<h1>R</h1>' }),
  })
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.match(body.slug, /^[A-Za-z0-9_-]{16,64}$/)
  assert.equal(body.path, `/p/${body.slug}/`)
  assert.equal(body.title, 'Report')
  // The freshly published page serves over the public route.
  const page = await fetch(`${base}/p/${body.slug}/`)
  assert.equal(page.status, 200)
  assert.match(await page.text(), /<h1>R<\/h1>/)
})

test('POST accepts a multi-file payload', async () => {
  const res = await fetch(`${base}/api/pages`, {
    method: 'POST', headers: auth(),
    body: JSON.stringify({ title: 'multi', files: [{ path: 'index.html', content: '<p>i</p>' }, { path: 'a.css', content: 'p{}' }] }),
  })
  assert.equal(res.status, 200)
  const { slug } = await res.json()
  const css = await fetch(`${base}/p/${slug}/a.css`)
  assert.equal(css.status, 200)
  assert.match(css.headers.get('content-type'), /text\/css/)
})

test('POST requires the primary token (no auth → 403, bound → 403)', async () => {
  const noauth = await fetch(`${base}/api/pages`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
  assert.equal(noauth.status, 403)
  const bound = await fetch(`${base}/api/pages`, { method: 'POST', headers: auth('bound'), body: JSON.stringify({ html: 'x' }) })
  assert.equal(bound.status, 403)
  assert.equal((await bound.json()).error, 'primary_token_required')
})

test('POST 400s on missing html/files, invalid JSON, and non-object body', async () => {
  const noContent = await fetch(`${base}/api/pages`, { method: 'POST', headers: auth(), body: JSON.stringify({ title: 't' }) })
  assert.equal(noContent.status, 400)
  const badJson = await fetch(`${base}/api/pages`, { method: 'POST', headers: auth(), body: '{not json' })
  assert.equal(badJson.status, 400)
  const arr = await fetch(`${base}/api/pages`, { method: 'POST', headers: auth(), body: '[]' })
  assert.equal(arr.status, 400)
})

test('POST 413s on an oversized body', async () => {
  const huge = 'x'.repeat(3 * 1024 * 1024) // > maxPageBytes (2MB) + 1MB slack
  const res = await fetch(`${base}/api/pages`, { method: 'POST', headers: auth(), body: JSON.stringify({ html: huge }) })
  assert.equal(res.status, 413)
})

test('POST 400s on a files entry with a non-string content (no silent coercion)', async () => {
  const res = await fetch(`${base}/api/pages`, {
    method: 'POST', headers: auth(),
    body: JSON.stringify({ title: 't', files: [{ path: 'index.html', content: '<p>ok</p>' }, { path: 'bad.txt', content: 123 }] }),
  })
  assert.equal(res.status, 400)
  assert.match((await res.json()).error, /string `content`/)
})

test('POST 500s (generic, no fs detail) when publish throws an I/O fault', async () => {
  // A pagesStore whose publish raises an errno-coded fs error: the route must
  // classify it as a 500 and not leak the path/message as a client 400.
  const ioServer = {
    ...mockServer(),
    pagesStore: {
      maxPageBytes: 2 * 1024 * 1024,
      publish() { const e = new Error('EACCES: permission denied, mkdir \'/root/.chroxy/pages/x\''); e.code = 'EACCES'; throw e },
    },
  }
  const srv = createServer(createHttpHandler(ioServer))
  srv.listen(0, '127.0.0.1')
  await once(srv, 'listening')
  try {
    const res = await fetch(`http://127.0.0.1:${srv.address().port}/api/pages`, {
      method: 'POST', headers: auth(), body: JSON.stringify({ html: '<p>x</p>' }),
    })
    assert.equal(res.status, 500)
    const body = await res.json()
    assert.equal(body.error, 'publish failed')
    assert.doesNotMatch(body.error, /EACCES|root|mkdir/)
  } finally { srv.close() }
})

test('GET /api/pages lists published pages with their public paths', async () => {
  const res = await fetch(`${base}/api/pages`, { headers: auth() })
  assert.equal(res.status, 200)
  const { pages } = await res.json()
  assert.ok(Array.isArray(pages))
  assert.ok(pages.length >= 1)
  assert.ok(pages.every((p) => p.path === `/p/${p.slug}/`))
})

test('DELETE /api/pages/<slug> revokes the page (then the slug 404s)', async () => {
  const pub = await (await fetch(`${base}/api/pages`, { method: 'POST', headers: auth(), body: JSON.stringify({ html: '<p>bye</p>' }) })).json()
  const del = await fetch(`${base}/api/pages/${pub.slug}`, { method: 'DELETE', headers: auth() })
  assert.equal(del.status, 200)
  assert.equal((await del.json()).removed, true)
  const gone = await fetch(`${base}/p/${pub.slug}/`)
  assert.equal(gone.status, 404)
  // Deleting an unknown slug is idempotent → 200 { removed: false }.
  const missing = await fetch(`${base}/api/pages/Zzzzzzzzzzzzzzzzzzzzzz`, { method: 'DELETE', headers: auth() })
  assert.equal(missing.status, 200)
  assert.equal((await missing.json()).removed, false)
})

test('GET + DELETE also require the primary token', async () => {
  assert.equal((await fetch(`${base}/api/pages`, { headers: auth('bound') })).status, 403)
  assert.equal((await fetch(`${base}/api/pages/whatever`, { method: 'DELETE' })).status, 403)
})

// ---- replace in place (#9366) ----------------------------------------------

async function publishVia(html = '<h1>v1</h1>', title = 'v1') {
  const res = await fetch(`${base}/api/pages`, { method: 'POST', headers: auth(), body: JSON.stringify({ title, html }) })
  assert.equal(res.status, 200)
  return res.json()
}
async function listPages() {
  return (await (await fetch(`${base}/api/pages`, { headers: auth() })).json()).pages
}

test('POST with replace republishes in place: same slug, new content, one list entry', async () => {
  const first = await publishVia('<h1>v1</h1>', 'before')
  const countBefore = (await listPages()).length
  const res = await fetch(`${base}/api/pages`, {
    method: 'POST', headers: auth(), body: JSON.stringify({ title: 'after', html: '<h1>v2</h1>', replace: first.slug }),
  })
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.deepEqual(Object.keys(body).sort(), ['bytes', 'createdAt', 'path', 'slug', 'title'])
  assert.equal(body.slug, first.slug)
  assert.equal(body.path, `/p/${first.slug}/`)
  assert.equal(body.title, 'after')
  assert.equal(body.createdAt, first.createdAt)
  const page = await fetch(`${base}/p/${first.slug}/`)
  assert.equal(page.status, 200)
  assert.match(await page.text(), /<h1>v2<\/h1>/)
  const pages = await listPages()
  assert.equal(pages.length, countBefore)
  assert.equal(pages.filter((p) => p.slug === first.slug).length, 1)
})

test('POST replace of a stale asset: the old-only file 404s afterwards', async () => {
  const res1 = await fetch(`${base}/api/pages`, {
    method: 'POST', headers: auth(),
    body: JSON.stringify({ files: [{ path: 'index.html', content: '<p>i</p>' }, { path: 'gone.css', content: 'p{}' }] }),
  })
  const { slug } = await res1.json()
  assert.equal((await fetch(`${base}/p/${slug}/gone.css`)).status, 200)
  const res2 = await fetch(`${base}/api/pages`, {
    method: 'POST', headers: auth(), body: JSON.stringify({ html: '<p>j</p>', replace: slug }),
  })
  assert.equal(res2.status, 200)
  assert.equal((await fetch(`${base}/p/${slug}/gone.css`)).status, 404)
})

test('POST replace with an unknown or malformed slug is a 404 and mints nothing', async () => {
  const countBefore = (await listPages()).length
  for (const replace of ['A'.repeat(22), 'short', '../etc/passwd', '']) {
    const res = await fetch(`${base}/api/pages`, {
      method: 'POST', headers: auth(), body: JSON.stringify({ html: '<p>x</p>', replace }),
    })
    assert.equal(res.status, 404, `replace=${JSON.stringify(replace)}`)
    assert.deepEqual(await res.json(), { error: 'no page with that slug' })
  }
  assert.equal((await listPages()).length, countBefore)
})

test('POST replace with a non-string value is a 400', async () => {
  const countBefore = (await listPages()).length
  for (const replace of [123, null, true, ['x'], { slug: 'x' }]) {
    const res = await fetch(`${base}/api/pages`, {
      method: 'POST', headers: auth(), body: JSON.stringify({ html: '<p>x</p>', replace }),
    })
    assert.equal(res.status, 400, `replace=${JSON.stringify(replace)}`)
  }
  assert.equal((await listPages()).length, countBefore)
})

test('POST replace with an invalid page body is a 400 and keeps the old page', async () => {
  const first = await publishVia('<h1>keep</h1>')
  const res = await fetch(`${base}/api/pages`, {
    method: 'POST', headers: auth(),
    body: JSON.stringify({ files: [{ path: 'other.html', content: 'x' }], replace: first.slug }),
  })
  assert.equal(res.status, 400)
  assert.match(await (await fetch(`${base}/p/${first.slug}/`)).text(), /<h1>keep<\/h1>/)
})

test('POST replace needs the primary token (bound → 403, none → 403)', async () => {
  const first = await publishVia('<h1>safe</h1>')
  const bound = await fetch(`${base}/api/pages`, {
    method: 'POST', headers: auth('bound'), body: JSON.stringify({ html: '<h1>evil</h1>', replace: first.slug }),
  })
  assert.equal(bound.status, 403)
  assert.equal((await bound.json()).error, 'primary_token_required')
  const noauth = await fetch(`${base}/api/pages`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ html: '<h1>evil</h1>', replace: first.slug }),
  })
  assert.equal(noauth.status, 403)
  assert.match(await (await fetch(`${base}/p/${first.slug}/`)).text(), /<h1>safe<\/h1>/)
})

test('POST replace without a title keeps the old title; a fresh publish still defaults to Untitled', async () => {
  const first = await publishVia('<h1>v1</h1>', 'v1')
  const res = await fetch(`${base}/api/pages`, {
    method: 'POST', headers: auth(), body: JSON.stringify({ html: '<h1>v2</h1>', replace: first.slug }),
  })
  assert.equal(res.status, 200)
  assert.equal((await res.json()).title, 'v1')
  assert.equal((await listPages()).find((p) => p.slug === first.slug).title, 'v1')
  const fresh = await fetch(`${base}/api/pages`, { method: 'POST', headers: auth(), body: JSON.stringify({ html: '<p>x</p>' }) })
  assert.equal((await fresh.json()).title, 'Untitled')
})
