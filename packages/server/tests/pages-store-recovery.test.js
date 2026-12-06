// #9577 — PagesStore recovers an interrupted replace at load and sweeps stray
// swap dirs. Each crash state is built on disk directly in a temp pages dir,
// then a store is constructed over it.
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import * as realFs from 'node:fs'
import {
  mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync, readdirSync,
  symlinkSync, readlinkSync, existsSync, lstatSync, utimesSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { PagesStore, swapDirName, parseSwapDirName, isValidSlug } from '../src/pages-store.js'

const SLUG = 'Xa9f8k2lmZ0qPwRtUvWxYz'
const SLUG2 = 'Bb9f8k2lmZ0qPwRtUvWxYz'
const N1 = 'aaaaaaaaaaaa'
const N2 = 'bbbbbbbbbbbb'
const OLD_HTML = '<h1>old</h1>' // 13 bytes
const NEW_HTML = '<h1>brand new</h1>' // 18 bytes

function pagesDir() {
  const dir = mkdtempSync(join(tmpdir(), 'chroxy-pages-recovery-'))
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}
function writePage(dir, name, html) {
  mkdirSync(join(dir, name), { recursive: true })
  writeFileSync(join(dir, name, 'index.html'), html)
}
function writeManifest(dir, pages) {
  const out = {}
  for (const [slug, meta] of Object.entries(pages)) {
    out[slug] = { slug, title: 'T', createdAt: 1, bytes: OLD_HTML.length, entry: 'index.html', ...meta }
  }
  writeFileSync(join(dir, 'index.json'), JSON.stringify({ version: 1, pages: out }))
}
const listing = (dir) => readdirSync(dir).sort()
const served = (store, slug) => readFileSync(store.resolveFile(slug, ''), 'utf8')

test('swapDirName / parseSwapDirName round-trip and reject near-misses', () => {
  assert.deepEqual(parseSwapDirName(swapDirName('old', SLUG, N1)), { kind: 'old', slug: SLUG, nonce: N1 })
  assert.deepEqual(parseSwapDirName(swapDirName('staging', SLUG, N1)), { kind: 'staging', slug: SLUG, nonce: N1 })
  assert.deepEqual(parseSwapDirName(`.old-${N1}`), { kind: 'old', slug: null, nonce: N1, legacy: true })
  assert.equal(parseSwapDirName(swapDirName('old', 'short', N1)), null) // invalid slug part
  assert.equal(parseSwapDirName(swapDirName('old', 'bad slug has spaces', N1)), null)
  assert.equal(parseSwapDirName(`.old-${SLUG}-zzzzzzzzzzzz`), null) // non-hex nonce
  assert.equal(parseSwapDirName(`.old-${SLUG}-aaaa`), null) // short nonce
  assert.equal(parseSwapDirName(`.foo-${SLUG}-${N1}`), null)
  assert.equal(parseSwapDirName(SLUG), null)
  assert.equal(parseSwapDirName(`old-${SLUG}-${N1}`), null)
  assert.equal(isValidSlug('.old-x'), false)
})

test('(a) died between the renames: the old page is renamed back and served', () => {
  const { dir, cleanup } = pagesDir()
  try {
    writeManifest(dir, { [SLUG]: {} })
    writePage(dir, swapDirName('old', SLUG, N1), OLD_HTML)
    const store = new PagesStore({ pagesDir: dir })
    assert.ok(store.get(SLUG))
    assert.equal(served(store, SLUG), OLD_HTML)
    assert.deepEqual(listing(dir), ['index.json', SLUG].sort())
  } finally { cleanup() }
})

test('(a) several .old dirs: the newest by mtime is restored, the rest swept', () => {
  const { dir, cleanup } = pagesDir()
  try {
    writeManifest(dir, { [SLUG]: {} })
    writePage(dir, swapDirName('old', SLUG, N1), '<h1>older</h1>')
    writePage(dir, swapDirName('old', SLUG, N2), OLD_HTML)
    utimesSync(join(dir, swapDirName('old', SLUG, N1)), new Date(1000), new Date(1000))
    utimesSync(join(dir, swapDirName('old', SLUG, N2)), new Date(5000), new Date(5000))
    const store = new PagesStore({ pagesDir: dir })
    assert.equal(served(store, SLUG), OLD_HTML)
    assert.deepEqual(listing(dir), ['index.json', SLUG].sort())
  } finally { cleanup() }
})

test('(b) died before the manifest save: the live (new) dir is kept, .old dropped, bytes refreshed', () => {
  const { dir, cleanup } = pagesDir()
  try {
    writeManifest(dir, { [SLUG]: { title: 'Keep me' } })
    writePage(dir, SLUG, NEW_HTML)
    writePage(dir, swapDirName('old', SLUG, N1), OLD_HTML)
    const store = new PagesStore({ pagesDir: dir })
    assert.equal(served(store, SLUG), NEW_HTML)
    assert.equal(store.get(SLUG).bytes, NEW_HTML.length)
    assert.equal(store.get(SLUG).title, 'Keep me')
    assert.deepEqual(listing(dir), ['index.json', SLUG].sort())
    const onDisk = JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8'))
    assert.equal(onDisk.pages[SLUG].bytes, NEW_HTML.length)
    assert.equal(onDisk.pages[SLUG].title, 'Keep me')
  } finally { cleanup() }
})

test('(c) committed, old-dir removal failed: live kept, .old dropped, manifest untouched', () => {
  const { dir, cleanup } = pagesDir()
  try {
    writeManifest(dir, { [SLUG]: { bytes: NEW_HTML.length, title: 'v2', updatedAt: 7 } })
    writePage(dir, SLUG, NEW_HTML)
    writePage(dir, swapDirName('old', SLUG, N1), OLD_HTML)
    const before = readFileSync(join(dir, 'index.json'), 'utf8')
    const store = new PagesStore({ pagesDir: dir })
    assert.equal(served(store, SLUG), NEW_HTML)
    assert.equal(readFileSync(join(dir, 'index.json'), 'utf8'), before)
    assert.deepEqual(listing(dir), ['index.json', SLUG].sort())
  } finally { cleanup() }
})

test('sweep: stray .staging-/.old- dirs for a slug with a live dir are removed', () => {
  const { dir, cleanup } = pagesDir()
  try {
    writeManifest(dir, { [SLUG]: {} })
    writePage(dir, SLUG, OLD_HTML)
    writePage(dir, swapDirName('staging', SLUG, N1), NEW_HTML)
    writePage(dir, swapDirName('old', SLUG, N2), OLD_HTML)
    writePage(dir, swapDirName('staging', SLUG2, N1), NEW_HTML) // slug not in the manifest
    const store = new PagesStore({ pagesDir: dir })
    assert.equal(served(store, SLUG), OLD_HTML)
    assert.deepEqual(listing(dir), ['index.json', SLUG].sort())
  } finally { cleanup() }
})

test('legacy: .staging-<nonce> always removed; .old-<nonce> only when every slug has its dir', () => {
  const a = pagesDir()
  try {
    writeManifest(a.dir, { [SLUG]: {} })
    writePage(a.dir, SLUG, OLD_HTML)
    writePage(a.dir, `.staging-${N1}`, NEW_HTML)
    writePage(a.dir, `.old-${N2}`, OLD_HTML)
    void new PagesStore({ pagesDir: a.dir })
    assert.deepEqual(listing(a.dir), ['index.json', SLUG].sort())
  } finally { a.cleanup() }

  const b = pagesDir()
  try {
    writeManifest(b.dir, { [SLUG]: {}, [SLUG2]: {} })
    writePage(b.dir, SLUG, OLD_HTML) // SLUG2 has no live dir
    writePage(b.dir, `.staging-${N1}`, NEW_HTML)
    writePage(b.dir, `.old-${N2}`, OLD_HTML)
    void new PagesStore({ pagesDir: b.dir })
    assert.deepEqual(listing(b.dir), ['.old-' + N2, 'index.json', SLUG].sort())
    assert.equal(readFileSync(join(b.dir, `.old-${N2}`, 'index.html'), 'utf8'), OLD_HTML)
  } finally { b.cleanup() }
})

test('untouched: valid-slug dirs, index.json, unknown dot names, near-miss names, symlinks', () => {
  const { dir, cleanup } = pagesDir()
  const target = mkdtempSync(join(tmpdir(), 'chroxy-pages-recovery-target-'))
  try {
    writeManifest(dir, { [SLUG]: {} })
    writePage(dir, SLUG, OLD_HTML)
    writePage(dir, SLUG2, 'unlisted') // valid slug, not in the manifest
    mkdirSync(join(dir, '.foo'))
    writeFileSync(join(dir, '.foo', 'x'), 'x')
    writePage(dir, `.old-short-${N1}`, 'invalid slug part')
    writePage(dir, `.old-${SLUG}-zzzzzzzzzzzz`, 'non-hex nonce')
    writePage(dir, `.staging-${SLUG}-${N1}x`, 'trailing junk')
    writeFileSync(join(target, 'keep.txt'), 'precious')
    symlinkSync(target, join(dir, swapDirName('old', SLUG, N1)))
    symlinkSync(target, join(dir, swapDirName('staging', SLUG, N2)))
    writeFileSync(join(dir, `.old-${SLUG}-${'c'.repeat(12)}`), 'a plain file')
    const before = listing(dir)
    void new PagesStore({ pagesDir: dir })
    assert.deepEqual(listing(dir), before)
    assert.ok(lstatSync(join(dir, swapDirName('old', SLUG, N1))).isSymbolicLink())
    assert.equal(readlinkSync(join(dir, swapDirName('old', SLUG, N1))), target)
    assert.equal(readFileSync(join(target, 'keep.txt'), 'utf8'), 'precious')
    assert.equal(readFileSync(join(dir, '.foo', 'x'), 'utf8'), 'x')
    assert.equal(readFileSync(join(dir, SLUG2, 'index.html'), 'utf8'), 'unlisted')
  } finally { cleanup(); rmSync(target, { recursive: true, force: true }) }
})

test('a symlink at the live slug is not replaced by a recovered .old', () => {
  const { dir, cleanup } = pagesDir()
  const target = mkdtempSync(join(tmpdir(), 'chroxy-pages-recovery-target-'))
  try {
    writeManifest(dir, { [SLUG]: {} })
    symlinkSync(target, join(dir, SLUG))
    writePage(dir, swapDirName('old', SLUG, N1), OLD_HTML)
    void new PagesStore({ pagesDir: dir })
    assert.ok(lstatSync(join(dir, SLUG)).isSymbolicLink())
    assert.ok(existsSync(join(dir, swapDirName('old', SLUG, N1))))
  } finally { cleanup(); rmSync(target, { recursive: true, force: true }) }
})

test('round trip: replace writes slug-bearing names and leaves no dot-dir', () => {
  const { dir, cleanup } = pagesDir()
  try {
    const store = new PagesStore({ pagesDir: dir })
    const v1 = store.publish({ title: 'v1', files: [{ path: 'index.html', content: OLD_HTML }] })
    store.replace(v1.slug, { title: 'v2', files: [{ path: 'index.html', content: NEW_HTML }] })
    assert.deepEqual(listing(dir), ['index.json', v1.slug].sort())
    assert.equal(served(new PagesStore({ pagesDir: dir }), v1.slug), NEW_HTML)
  } finally { cleanup() }
})

test('unreadable manifest (malformed index.json): every .old is kept, .staging still swept, no throw', () => {
  const { dir, cleanup } = pagesDir()
  try {
    writeFileSync(join(dir, 'index.json'), '{not json')
    writePage(dir, swapDirName('old', SLUG, N1), OLD_HTML)
    writePage(dir, `.old-${N2}`, '<h1>legacy old</h1>')
    writePage(dir, swapDirName('staging', SLUG, N2), NEW_HTML)
    assert.doesNotThrow(() => new PagesStore({ pagesDir: dir }))
    assert.deepEqual(listing(dir), [swapDirName('old', SLUG, N1), `.old-${N2}`, 'index.json'].sort())
    assert.equal(readFileSync(join(dir, swapDirName('old', SLUG, N1), 'index.html'), 'utf8'), OLD_HTML)
    assert.equal(readFileSync(join(dir, `.old-${N2}`, 'index.html'), 'utf8'), '<h1>legacy old</h1>')
  } finally { cleanup() }
})

test('unreadable manifest (no index.json): every .old is kept, .staging still swept', () => {
  const { dir, cleanup } = pagesDir()
  try {
    writePage(dir, swapDirName('old', SLUG, N1), OLD_HTML)
    writePage(dir, `.old-${N2}`, '<h1>legacy old</h1>')
    writePage(dir, `.staging-${N1}`, NEW_HTML)
    void new PagesStore({ pagesDir: dir })
    assert.deepEqual(listing(dir), [swapDirName('old', SLUG, N1), `.old-${N2}`].sort())
    assert.equal(readFileSync(join(dir, swapDirName('old', SLUG, N1), 'index.html'), 'utf8'), OLD_HTML)
    assert.equal(readFileSync(join(dir, `.old-${N2}`, 'index.html'), 'utf8'), '<h1>legacy old</h1>')
  } finally { cleanup() }
})

test('control: a valid manifest does not list the slug, so its orphan .old is swept', () => {
  const { dir, cleanup } = pagesDir()
  try {
    writeManifest(dir, { [SLUG2]: {} })
    writePage(dir, SLUG2, OLD_HTML)
    writePage(dir, swapDirName('old', SLUG, N1), OLD_HTML)
    void new PagesStore({ pagesDir: dir })
    assert.deepEqual(listing(dir), ['index.json', SLUG2].sort())
  } finally { cleanup() }
})

// ── failure injection: a renameSync that throws during recovery ──────────────
let failRename = false
mock.module('node:fs', {
  namedExports: {
    ...realFs,
    renameSync(from, to) {
      if (failRename && String(from).includes('.old-')) {
        const e = new Error('EXDEV: injected')
        e.code = 'EXDEV'
        throw e
      }
      return realFs.renameSync(from, to)
    },
  },
})
const { PagesStore: MockedStore } = await import('../src/pages-store.js?recovery-mock')

test('no throw: a failing recovery rename leaves the store constructible, other entries intact, .old kept', () => {
  const { dir, cleanup } = pagesDir()
  try {
    writeManifest(dir, { [SLUG]: {}, [SLUG2]: {} })
    writePage(dir, SLUG2, OLD_HTML)
    writePage(dir, swapDirName('old', SLUG, N1), OLD_HTML) // SLUG live dir missing
    writePage(dir, swapDirName('staging', SLUG2, N1), NEW_HTML)
    failRename = true
    let store
    assert.doesNotThrow(() => { store = new MockedStore({ pagesDir: dir }) })
    failRename = false
    assert.equal(served(store, SLUG2), OLD_HTML)
    assert.ok(store.get(SLUG))
    // The failed restore keeps the only copy; the other stray is still swept.
    assert.deepEqual(listing(dir), [swapDirName('old', SLUG, N1), 'index.json', SLUG2].sort())
  } finally { failRename = false; cleanup() }
})
