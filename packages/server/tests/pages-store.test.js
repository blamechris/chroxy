import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, writeFileSync, symlinkSync, existsSync, statSync, readdirSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  PagesStore, isValidSlug, mimeForPath, DEFAULT_ENTRY, MAX_FILES_PER_PAGE,
} from '../src/pages-store.js'

function freshStore(opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'chroxy-pages-'))
  const store = new PagesStore({ pagesDir: dir, ...opts })
  return { dir, store, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

test('isValidSlug accepts base64url shapes and rejects junk/traversal', () => {
  assert.equal(isValidSlug('Xa9f8k2lmZ0qPwRtUvWxYz'), true)
  assert.equal(isValidSlug('short'), false)
  assert.equal(isValidSlug('../etc/passwd'), false)
  assert.equal(isValidSlug('has space here aaaaaaaa'), false)
  assert.equal(isValidSlug('has/slash/aaaaaaaaaaaa'), false)
  assert.equal(isValidSlug(''), false)
  assert.equal(isValidSlug(null), false)
})

test('mimeForPath maps extensions and falls back to octet-stream', () => {
  assert.equal(mimeForPath('a/index.html'), 'text/html; charset=utf-8')
  assert.equal(mimeForPath('style.css'), 'text/css; charset=utf-8')
  assert.equal(mimeForPath('logo.PNG'), 'image/png')
  assert.equal(mimeForPath('data.bin'), 'application/octet-stream')
  assert.equal(mimeForPath('noext'), 'application/octet-stream')
})

test('publishHtml → get → list → remove round-trip', () => {
  const { store, dir, cleanup } = freshStore()
  try {
    const meta = store.publishHtml({ title: 'Report', html: '<h1>hi</h1>' })
    assert.ok(isValidSlug(meta.slug))
    assert.equal(meta.title, 'Report')
    assert.equal(meta.entry, DEFAULT_ENTRY)
    assert.ok(meta.bytes > 0)
    // File on disk under the slug dir.
    assert.equal(readFileSync(join(dir, meta.slug, 'index.html'), 'utf8'), '<h1>hi</h1>')
    // get + list see it.
    assert.equal(store.get(meta.slug).title, 'Report')
    assert.equal(store.list().length, 1)
    // Manifest persisted.
    const manifest = JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8'))
    assert.ok(manifest.pages[meta.slug])
    // remove revokes + deletes the dir.
    assert.equal(store.remove(meta.slug), true)
    assert.equal(store.get(meta.slug), null)
    assert.equal(existsSync(join(dir, meta.slug)), false)
    assert.equal(store.remove(meta.slug), false) // idempotent
  } finally { cleanup() }
})

test('publish requires an index.html entry and a non-empty files array', () => {
  const { store, cleanup } = freshStore()
  try {
    assert.throws(() => store.publish({ title: 't', files: [] }), /non-empty/)
    assert.throws(() => store.publish({ title: 't', files: [{ path: 'other.html', content: 'x' }] }), /index\.html/)
  } finally { cleanup() }
})

test('publish rejects unsafe file paths (traversal / absolute / backslash)', () => {
  const { store, cleanup } = freshStore()
  try {
    for (const bad of ['../escape.html', '/abs.html', '..\\win.html', 'a/../../b.html']) {
      assert.throws(
        () => store.publish({ title: 't', files: [{ path: DEFAULT_ENTRY, content: 'ok' }, { path: bad, content: 'x' }] }),
        /Invalid page file path/,
        `expected ${bad} to be rejected`,
      )
    }
  } finally { cleanup() }
})

test('publish enforces per-page and total size caps', () => {
  const big = 'x'.repeat(1024)
  // per-page cap of 100 bytes
  const a = freshStore({ maxPageBytes: 100 })
  try {
    assert.throws(() => a.store.publishHtml({ title: 't', html: big }), /per-page cap/)
  } finally { a.cleanup() }
  // total cap of 30 bytes — first small page ok, second pushes over
  const b = freshStore({ maxTotalBytes: 30 })
  try {
    b.store.publishHtml({ title: '1', html: 'aaaaaaaaaa' }) // 10 bytes
    b.store.publishHtml({ title: '2', html: 'bbbbbbbbbb' }) // 20 total
    assert.throws(() => b.store.publishHtml({ title: '3', html: 'cccccccccccccccc' }), /total pages cap/)
  } finally { b.cleanup() }
})

test('resolveFile contains paths and defeats traversal + symlink escape', () => {
  const { store, dir, cleanup } = freshStore()
  try {
    // A secret file OUTSIDE the pages dir.
    const secret = join(dir, '..', `chroxy-secret-${process.pid}.txt`)
    writeFileSync(secret, 'TOP SECRET')

    const meta = store.publish({
      title: 't',
      files: [
        { path: DEFAULT_ENTRY, content: '<h1>page</h1>' },
        { path: 'assets/app.css', content: 'body{}' },
      ],
    })
    const slug = meta.slug

    // Entry resolves (empty rel → index.html).
    assert.ok(store.resolveFile(slug, '').endsWith(join(slug, 'index.html')))
    // Nested asset resolves.
    assert.ok(store.resolveFile(slug, 'assets/app.css').endsWith(join(slug, 'assets', 'app.css')))
    // Traversal is rejected.
    assert.equal(store.resolveFile(slug, '../index.json'), null)
    assert.equal(store.resolveFile(slug, '../../etc/hosts'), null)
    // Unknown / invalid slug.
    assert.equal(store.resolveFile('Zzzzzzzzzzzzzzzzzzzzzz', ''), null)
    assert.equal(store.resolveFile('../bad', ''), null)
    // Nonexistent file in a real page.
    assert.equal(store.resolveFile(slug, 'nope.css'), null)

    // Symlink escape: plant a symlink inside the page dir pointing OUT.
    const link = join(dir, slug, 'leak.txt')
    try {
      symlinkSync(secret, link)
      assert.equal(store.resolveFile(slug, 'leak.txt'), null, 'symlink escaping the page dir must not resolve')
    } catch (err) {
      if (err.code !== 'EPERM') throw err // some CI filesystems forbid symlink; skip if so
    }
  } finally { cleanup() }
})

test('publish rejects a file count over the per-page cap (zero-byte amplification guard)', () => {
  const { store, cleanup } = freshStore()
  try {
    // All zero-byte → passes the byte cap, but the file COUNT must be bounded.
    const files = [{ path: DEFAULT_ENTRY, content: '' }]
    for (let i = 0; i < MAX_FILES_PER_PAGE; i++) files.push({ path: `a${i}`, content: '' })
    assert.throws(() => store.publish({ title: 't', files }), /per-page cap/)
  } finally { cleanup() }
})

test('published dirs are 0700, files + manifest are 0600 (POSIX)', { skip: process.platform === 'win32' }, () => {
  const { store, dir, cleanup } = freshStore()
  try {
    const meta = store.publishHtml({ title: 't', html: '<p>x</p>' })
    assert.equal(statSync(join(dir, meta.slug)).mode & 0o777, 0o700, 'page dir 0700')
    assert.equal(statSync(join(dir, meta.slug, 'index.html')).mode & 0o777, 0o600, 'page file 0600')
    assert.equal(statSync(join(dir, 'index.json')).mode & 0o777, 0o600, 'manifest 0600')
  } finally { cleanup() }
})

test('manifest survives a fresh store instance over the same dir', () => {
  const { store, dir, cleanup } = freshStore()
  try {
    const meta = store.publishHtml({ title: 'persist', html: '<p>x</p>' })
    const reopened = new PagesStore({ pagesDir: dir })
    assert.equal(reopened.get(meta.slug).title, 'persist')
    assert.equal(reopened.list().length, 1)
  } finally { cleanup() }
})

test('minted slugs are unique and base64url', () => {
  const { store, cleanup } = freshStore()
  try {
    const slugs = new Set()
    for (let i = 0; i < 50; i++) {
      const meta = store.publishHtml({ title: `p${i}`, html: 'x' })
      assert.ok(isValidSlug(meta.slug))
      assert.equal(slugs.has(meta.slug), false)
      slugs.add(meta.slug)
    }
  } finally { cleanup() }
})

// ---- replace() — republish a page in place, keeping its slug (#9366) --------

// Every file and directory under `dir`, relative, with content for files, so a
// before/after comparison sees any byte that changed or any entry that appeared.
function snapshotTree(dir, rel = '') {
  const out = {}
  for (const name of readdirSync(join(dir, rel)).sort()) {
    const p = rel ? `${rel}/${name}` : name
    if (statSync(join(dir, p)).isDirectory()) {
      out[`${p}/`] = null
      Object.assign(out, snapshotTree(dir, p))
    } else {
      out[p] = readFileSync(join(dir, p), 'utf8')
    }
  }
  return out
}

function publishTwoFiles(store) {
  return store.publish({
    title: 'v1',
    files: [
      { path: 'index.html', content: '<h1>old</h1>' },
      { path: 'old-only.css', content: 'p{}' },
    ],
  })
}

test('replace keeps the slug and serves the new entry content', () => {
  const { store, dir, cleanup } = freshStore()
  try {
    const v1 = publishTwoFiles(store)
    const v2 = store.replace(v1.slug, { title: 'v2', files: [{ path: 'index.html', content: '<h1>new</h1>' }] })
    assert.equal(v2.slug, v1.slug)
    assert.equal(readFileSync(store.resolveFile(v1.slug, ''), 'utf8'), '<h1>new</h1>')
    assert.equal(readFileSync(join(dir, v1.slug, 'index.html'), 'utf8'), '<h1>new</h1>')
    assert.equal(store.list().length, 1)
  } finally { cleanup() }
})

test('replace drops an asset that only the old version had', () => {
  const { store, cleanup } = freshStore()
  try {
    const v1 = publishTwoFiles(store)
    assert.ok(store.resolveFile(v1.slug, 'old-only.css'))
    store.replace(v1.slug, { files: [{ path: 'index.html', content: '<p>n</p>' }] })
    assert.equal(store.resolveFile(v1.slug, 'old-only.css'), null)
  } finally { cleanup() }
})

test('replace updates title, bytes and updatedAt but keeps createdAt and entry', () => {
  const { store, cleanup } = freshStore()
  try {
    const v1 = publishTwoFiles(store)
    const before = { ...store.get(v1.slug) }
    const v2 = store.replace(v1.slug, { title: 'v2', files: [{ path: 'index.html', content: '<p>twelve bytes!!</p>' }] })
    assert.equal(v2.title, 'v2')
    assert.equal(v2.bytes, Buffer.byteLength('<p>twelve bytes!!</p>'))
    assert.notEqual(v2.bytes, before.bytes)
    assert.equal(v2.createdAt, before.createdAt)
    assert.equal(v2.entry, before.entry)
    assert.equal(typeof v2.updatedAt, 'number')
    assert.ok(v2.updatedAt >= before.createdAt)
    assert.equal(store.get(v1.slug).title, 'v2')
    // Persisted: a fresh store over the same dir sees the replacement.
    const reloaded = new PagesStore({ pagesDir: store._pagesDir })
    assert.equal(reloaded.get(v1.slug).title, 'v2')
    assert.equal(reloaded.get(v1.slug).updatedAt, v2.updatedAt)
  } finally { cleanup() }
})

test('replace keeps list() ordering by createdAt', async () => {
  const { store, cleanup } = freshStore()
  try {
    const a = store.publishHtml({ title: 'a', html: '<p>a</p>' })
    await new Promise((r) => setTimeout(r, 5))
    const b = store.publishHtml({ title: 'b', html: '<p>b</p>' })
    assert.deepEqual(store.list().map((p) => p.slug), [b.slug, a.slug])
    store.replace(a.slug, { title: 'a2', files: [{ path: 'index.html', content: '<p>a2</p>' }] })
    assert.deepEqual(store.list().map((p) => p.slug), [b.slug, a.slug])
  } finally { cleanup() }
})

test('replace of an unknown or invalid slug returns null and changes nothing', () => {
  const { store, dir, cleanup } = freshStore()
  try {
    publishTwoFiles(store)
    const treeBefore = snapshotTree(dir)
    const unknown = 'A'.repeat(22)
    assert.equal(store.replace(unknown, { files: [{ path: 'index.html', content: 'x' }] }), null)
    assert.equal(store.replace('../etc', { files: [{ path: 'index.html', content: 'x' }] }), null)
    assert.equal(store.replace('', { files: [{ path: 'index.html', content: 'x' }] }), null)
    assert.equal(store.replace(undefined, { files: [{ path: 'index.html', content: 'x' }] }), null)
    assert.deepEqual(snapshotTree(dir), treeBefore)
    assert.equal(store.list().length, 1)
  } finally { cleanup() }
})

test('replace validation failures throw, keep the old page served and leave no staging dir', () => {
  const { store, dir, cleanup } = freshStore({ maxPageBytes: 64 })
  try {
    const v1 = store.publish({ title: 'v1', files: [{ path: 'index.html', content: '<h1>old</h1>' }] })
    const treeBefore = snapshotTree(dir)
    // Each case pins its own message: a bare Error check is satisfied by any
    // throw at all (including a TypeError from a missing method).
    const bad = [
      [[{ path: '../escape.html', content: 'x' }, { path: 'index.html', content: 'x' }], /Invalid page file path/], // traversal
      [[{ path: 'other.html', content: 'x' }], /requires an "index\.html" file/], // no index.html
      [[{ path: 'index.html', content: 'x'.repeat(65) }], /Page too large/], // over the per-page cap
      [[], /non-empty files array/], // empty
    ]
    for (const [files, re] of bad) {
      assert.throws(() => store.replace(v1.slug, { title: 'v2', files }), re)
    }
    assert.equal(readFileSync(store.resolveFile(v1.slug, ''), 'utf8'), '<h1>old</h1>')
    assert.equal(store.get(v1.slug).title, 'v1')
    assert.deepEqual(snapshotTree(dir), treeBefore)
    assert.deepEqual(readdirSync(dir).filter((n) => n.startsWith('.')).sort(), [])
  } finally { cleanup() }
})

test('replace counts the new bytes in place of the old: a page at the total cap can be replaced by one of equal size', () => {
  const { store, cleanup } = freshStore({ maxTotalBytes: 20 })
  try {
    const v1 = store.publish({ files: [{ path: 'index.html', content: 'x'.repeat(20) }] })
    assert.equal(store._totalBytes(), 20)
    const v2 = store.replace(v1.slug, { files: [{ path: 'index.html', content: 'y'.repeat(20) }] })
    assert.equal(v2.bytes, 20)
    assert.equal(store._totalBytes(), 20)
    // Growing past the cap is still refused, and leaves the old page in place.
    assert.throws(() => store.replace(v1.slug, { files: [{ path: 'index.html', content: 'z'.repeat(21) }] }), /total pages cap/)
    assert.equal(readFileSync(store.resolveFile(v1.slug, ''), 'utf8'), 'y'.repeat(20))
  } finally { cleanup() }
})

test('replace accounts for other pages when checking the total cap', () => {
  const { store, cleanup } = freshStore({ maxTotalBytes: 30 })
  try {
    store.publish({ files: [{ path: 'index.html', content: 'a'.repeat(10) }] })
    const v1 = store.publish({ files: [{ path: 'index.html', content: 'b'.repeat(10) }] })
    store.replace(v1.slug, { files: [{ path: 'index.html', content: 'c'.repeat(20) }] }) // 10 + 20 = 30, ok
    assert.throws(() => store.replace(v1.slug, { files: [{ path: 'index.html', content: 'd'.repeat(21) }] }), /total pages cap/)
  } finally { cleanup() }
})

test('replace leaves no staging or old dir behind on success', () => {
  const { store, dir, cleanup } = freshStore()
  try {
    const v1 = publishTwoFiles(store)
    store.replace(v1.slug, { files: [{ path: 'index.html', content: '<p>n</p>' }, { path: 'sub/a.css', content: 'p{}' }] })
    assert.deepEqual(readdirSync(dir).sort(), ['index.json', v1.slug].sort())
  } finally { cleanup() }
})

test('replace keeps 0700 dirs / 0600 files (POSIX)', { skip: process.platform === 'win32' }, () => {
  const { store, dir, cleanup } = freshStore()
  try {
    const v1 = publishTwoFiles(store)
    store.replace(v1.slug, { files: [{ path: 'index.html', content: '<p>n</p>' }, { path: 'sub/a.css', content: 'p{}' }] })
    assert.equal(statSync(join(dir, v1.slug)).mode & 0o777, 0o700)
    assert.equal(statSync(join(dir, v1.slug, 'sub')).mode & 0o777, 0o700)
    assert.equal(statSync(join(dir, v1.slug, 'index.html')).mode & 0o777, 0o600)
    assert.equal(statSync(join(dir, v1.slug, 'sub', 'a.css')).mode & 0o777, 0o600)
  } finally { cleanup() }
})

test('replace without a title keeps the page\'s current title', () => {
  const { store, cleanup } = freshStore()
  try {
    const v1 = publishTwoFiles(store)
    const v2 = store.replace(v1.slug, { files: [{ path: 'index.html', content: '<p>n</p>' }] })
    assert.equal(v2.title, 'v1')
    assert.equal(store.get(v1.slug).title, 'v1')
  } finally { cleanup() }
})

test('inherited property names are not pages: replace/get/remove/resolveFile treat them as unknown', () => {
  const { store, dir, cleanup } = freshStore()
  try {
    publishTwoFiles(store)
    // Both are valid slug shapes (16-64 base64url chars) that exist on Object.prototype.
    const names = ['__defineGetter__', 'propertyIsEnumerable']
    // Give each a REAL directory with an index.html, so resolveFile would find a
    // file if the manifest lookup wrongly resolved the inherited member.
    for (const name of names) {
      mkdirSync(join(dir, name), { recursive: true, mode: 0o700 })
      writeFileSync(join(dir, name, 'index.html'), '<p>decoy</p>', { mode: 0o600 })
    }
    const treeBefore = snapshotTree(dir)
    for (const name of names) {
      assert.equal(isValidSlug(name), true, name)
      assert.equal(store.get(name), null, `get ${name}`)
      assert.equal(store.remove(name), false, `remove ${name}`)
      assert.equal(store.resolveFile(name, ''), null, `resolveFile ${name}`)
      assert.equal(store.resolveFile(name, 'index.html'), null, `resolveFile ${name} index.html`)
      assert.equal(store.replace(name, { files: [{ path: 'index.html', content: 'x' }] }), null, `replace ${name}`)
    }
    assert.deepEqual(snapshotTree(dir), treeBefore)
    assert.equal(store.list().length, 1)
  } finally { cleanup() }
})

test('replace of an invalid slug is null even when the manifest holds an entry under that key', () => {
  const dir = mkdtempSync(join(tmpdir(), 'chroxy-pages-'))
  try {
    // A hand-edited / corrupted manifest with an entry under a non-slug key.
    mkdirSync(join(dir, 'short'), { recursive: true })
    writeFileSync(join(dir, 'short', 'index.html'), '<p>keep</p>')
    writeFileSync(join(dir, 'index.json'), JSON.stringify({
      version: 1, pages: { short: { slug: 'short', title: 't', createdAt: 1, bytes: 11, entry: 'index.html' } },
    }))
    const store = new PagesStore({ pagesDir: dir })
    const treeBefore = snapshotTree(dir)
    const manifestBefore = readFileSync(join(dir, 'index.json'), 'utf8')
    assert.equal(store.replace('short', { files: [{ path: 'index.html', content: 'x' }] }), null)
    assert.equal(store.get('short'), null)
    assert.equal(store.remove('short'), false)
    assert.equal(store.resolveFile('short', ''), null)
    assert.deepEqual(snapshotTree(dir), treeBefore)
    assert.equal(readFileSync(join(dir, 'index.json'), 'utf8'), manifestBefore)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
