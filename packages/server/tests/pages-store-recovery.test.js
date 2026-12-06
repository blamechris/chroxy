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
import { addLogListener, removeLogListener, setLogLevel, getLogLevel } from '../src/logger.js'

const SLUG = 'Xa9f8k2lmZ0qPwRtUvWxYz'
const SLUG2 = 'Bb9f8k2lmZ0qPwRtUvWxYz'
const SLUG3 = 'ab-cd_efGHIJ-KLMNOPqrstu' // hyphen and underscore inside the slug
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
  assert.equal(isValidSlug(SLUG3), true)
  assert.deepEqual(parseSwapDirName(swapDirName('old', SLUG3, N1)), { kind: 'old', slug: SLUG3, nonce: N1 })
  assert.deepEqual(parseSwapDirName(`.staging-${SLUG3}-bbbbbbbbbbbb`), { kind: 'staging', slug: SLUG3, nonce: N2 })
})

test('(a) died between the renames: the old page is renamed back and served', () => {
  const { dir, cleanup } = pagesDir()
  try {
    writeManifest(dir, { [SLUG]: {} })
    writePage(dir, `.old-${SLUG}-aaaaaaaaaaaa`, OLD_HTML)
    const store = new PagesStore({ pagesDir: dir })
    assert.ok(store.get(SLUG))
    assert.equal(served(store, SLUG), OLD_HTML)
    assert.deepEqual(listing(dir), ['index.json', SLUG].sort())
  } finally { cleanup() }
})

test('(b) died before the manifest save: the live (new) dir is kept, .old dropped, bytes refreshed', () => {
  const { dir, cleanup } = pagesDir()
  try {
    writeManifest(dir, { [SLUG]: { title: 'Keep me' } })
    writePage(dir, SLUG, NEW_HTML)
    writePage(dir, `.old-${SLUG}-aaaaaaaaaaaa`, OLD_HTML)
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
    writePage(dir, `.old-${SLUG}-aaaaaaaaaaaa`, OLD_HTML)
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
    writePage(dir, `.staging-${SLUG}-aaaaaaaaaaaa`, NEW_HTML)
    writePage(dir, `.old-${SLUG}-bbbbbbbbbbbb`, OLD_HTML)
    writePage(dir, `.staging-${SLUG2}-aaaaaaaaaaaa`, NEW_HTML) // slug not in the manifest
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
    writePage(a.dir, `.staging-aaaaaaaaaaaa`, NEW_HTML)
    writePage(a.dir, `.old-bbbbbbbbbbbb`, OLD_HTML)
    void new PagesStore({ pagesDir: a.dir })
    assert.deepEqual(listing(a.dir), ['index.json', SLUG].sort())
  } finally { a.cleanup() }

  const b = pagesDir()
  try {
    writeManifest(b.dir, { [SLUG]: {}, [SLUG2]: {} })
    writePage(b.dir, SLUG, OLD_HTML) // SLUG2 has no live dir
    writePage(b.dir, `.staging-aaaaaaaaaaaa`, NEW_HTML)
    writePage(b.dir, `.old-bbbbbbbbbbbb`, OLD_HTML)
    void new PagesStore({ pagesDir: b.dir })
    assert.deepEqual(listing(b.dir), ['.old-' + N2, 'index.json', SLUG].sort())
    assert.equal(readFileSync(join(b.dir, `.old-bbbbbbbbbbbb`, 'index.html'), 'utf8'), OLD_HTML)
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
    symlinkSync(target, join(dir, `.old-${SLUG}-aaaaaaaaaaaa`))
    symlinkSync(target, join(dir, `.staging-${SLUG}-bbbbbbbbbbbb`))
    writeFileSync(join(dir, `.old-${SLUG}-${'c'.repeat(12)}`), 'a plain file')
    const before = listing(dir)
    void new PagesStore({ pagesDir: dir })
    assert.deepEqual(listing(dir), before)
    assert.ok(lstatSync(join(dir, `.old-${SLUG}-aaaaaaaaaaaa`)).isSymbolicLink())
    assert.equal(readlinkSync(join(dir, `.old-${SLUG}-aaaaaaaaaaaa`)), target)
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
    writePage(dir, `.old-${SLUG}-aaaaaaaaaaaa`, OLD_HTML)
    void new PagesStore({ pagesDir: dir })
    assert.ok(lstatSync(join(dir, SLUG)).isSymbolicLink())
    assert.ok(existsSync(join(dir, `.old-${SLUG}-aaaaaaaaaaaa`)))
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
    writePage(dir, `.old-${SLUG}-aaaaaaaaaaaa`, OLD_HTML)
    writePage(dir, `.old-bbbbbbbbbbbb`, '<h1>legacy old</h1>')
    writePage(dir, `.staging-${SLUG}-bbbbbbbbbbbb`, NEW_HTML)
    assert.doesNotThrow(() => new PagesStore({ pagesDir: dir }))
    assert.deepEqual(listing(dir), [`.old-${SLUG}-aaaaaaaaaaaa`, `.old-bbbbbbbbbbbb`, 'index.json'].sort())
    assert.equal(readFileSync(join(dir, `.old-${SLUG}-aaaaaaaaaaaa`, 'index.html'), 'utf8'), OLD_HTML)
    assert.equal(readFileSync(join(dir, `.old-bbbbbbbbbbbb`, 'index.html'), 'utf8'), '<h1>legacy old</h1>')
  } finally { cleanup() }
})

test('unreadable manifest (no index.json): every .old is kept, .staging still swept', () => {
  const { dir, cleanup } = pagesDir()
  try {
    writePage(dir, `.old-${SLUG}-aaaaaaaaaaaa`, OLD_HTML)
    writePage(dir, `.old-bbbbbbbbbbbb`, '<h1>legacy old</h1>')
    writePage(dir, `.staging-aaaaaaaaaaaa`, NEW_HTML)
    void new PagesStore({ pagesDir: dir })
    assert.deepEqual(listing(dir), [`.old-${SLUG}-aaaaaaaaaaaa`, `.old-bbbbbbbbbbbb`].sort())
    assert.equal(readFileSync(join(dir, `.old-${SLUG}-aaaaaaaaaaaa`, 'index.html'), 'utf8'), OLD_HTML)
    assert.equal(readFileSync(join(dir, `.old-bbbbbbbbbbbb`, 'index.html'), 'utf8'), '<h1>legacy old</h1>')
  } finally { cleanup() }
})

test('control: a valid manifest does not list the slug, so its orphan .old is swept', () => {
  const { dir, cleanup } = pagesDir()
  try {
    writeManifest(dir, { [SLUG2]: {} })
    writePage(dir, SLUG2, OLD_HTML)
    writePage(dir, `.old-${SLUG}-aaaaaaaaaaaa`, OLD_HTML)
    void new PagesStore({ pagesDir: dir })
    assert.deepEqual(listing(dir), ['index.json', SLUG2].sort())
  } finally { cleanup() }
})


function capture(fn) {
  const lines = []
  const prev = getLogLevel()
  const listener = (e) => { if (e.component === 'pages-store') lines.push(`${e.level}: ${e.message}`) }
  setLogLevel('debug')
  addLogListener(listener)
  try { fn() } finally { removeLogListener(listener); setLogLevel(prev) }
  return lines
}

test('(a) a slug containing - and _ is restored from its literal-named .old', () => {
  const { dir, cleanup } = pagesDir()
  try {
    writeManifest(dir, { [SLUG3]: {} })
    writePage(dir, `.old-${SLUG3}-aaaaaaaaaaaa`, OLD_HTML)
    const store = new PagesStore({ pagesDir: dir })
    assert.equal(served(store, SLUG3), OLD_HTML)
    assert.deepEqual(listing(dir), ['index.json', SLUG3].sort())
  } finally { cleanup() }
})

test('(a) two .old dirs, the older generation has the NEWER mtime: neither restored, both kept, warned', () => {
  const { dir, cleanup } = pagesDir()
  try {
    writeManifest(dir, { [SLUG]: {} })
    writePage(dir, `.old-${SLUG}-aaaaaaaaaaaa`, '<h1>older, half-deleted</h1>')
    writePage(dir, `.old-${SLUG}-bbbbbbbbbbbb`, OLD_HTML)
    utimesSync(join(dir, `.old-${SLUG}-aaaaaaaaaaaa`), new Date(9000), new Date(9000)) // looks newest
    utimesSync(join(dir, `.old-${SLUG}-bbbbbbbbbbbb`), new Date(1000), new Date(1000))
    let store
    const lines = capture(() => { store = new PagesStore({ pagesDir: dir }) })
    assert.deepEqual(listing(dir), ['.old-' + SLUG + '-aaaaaaaaaaaa', '.old-' + SLUG + '-bbbbbbbbbbbb', 'index.json'].sort())
    assert.equal(readFileSync(join(dir, `.old-${SLUG}-aaaaaaaaaaaa`, 'index.html'), 'utf8'), '<h1>older, half-deleted</h1>')
    assert.equal(readFileSync(join(dir, `.old-${SLUG}-bbbbbbbbbbbb`, 'index.html'), 'utf8'), OLD_HTML)
    assert.equal(store.resolveFile(SLUG, ''), null)
    assert.ok(lines.some((l) => l.startsWith('warn:')), 'a warning is logged')
  } finally { cleanup() }
})

test('(b) an empty live dir is not trusted: it and the .old holding the page are both kept, manifest unchanged', () => {
  const { dir, cleanup } = pagesDir()
  try {
    writeManifest(dir, { [SLUG]: {} })
    mkdirSync(join(dir, SLUG))
    writePage(dir, `.old-${SLUG}-aaaaaaaaaaaa`, OLD_HTML)
    const before = readFileSync(join(dir, 'index.json'), 'utf8')
    void new PagesStore({ pagesDir: dir })
    assert.deepEqual(listing(dir), ['.old-' + SLUG + '-aaaaaaaaaaaa', 'index.json', SLUG].sort())
    assert.deepEqual(readdirSync(join(dir, SLUG)), [])
    assert.equal(readFileSync(join(dir, `.old-${SLUG}-aaaaaaaaaaaa`, 'index.html'), 'utf8'), OLD_HTML)
    assert.equal(readFileSync(join(dir, 'index.json'), 'utf8'), before)
  } finally { cleanup() }
})

test('legacy crash (#9576 code): live content of 11 bytes, manifest says 3: bytes reconciled, legacy .old swept', () => {
  const { dir, cleanup } = pagesDir()
  try {
    writeManifest(dir, { [SLUG]: { bytes: 3 } })
    writePage(dir, SLUG, '<h1>hi</h1>')
    writePage(dir, '.old-cccccccccccc', OLD_HTML)
    const store = new PagesStore({ pagesDir: dir })
    assert.equal(store.get(SLUG).bytes, 11)
    assert.equal(JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8')).pages[SLUG].bytes, 11)
    assert.deepEqual(listing(dir), ['index.json', SLUG].sort())
  } finally { cleanup() }
})

test('manifest that fails the schema check: every .old is kept, .staging still swept', () => {
  const bad = {
    'pages is an array': '{"version":1,"pages":[]}',
    'a value is an array': JSON.stringify({ version: 1, pages: { [SLUG]: [] } }),
    'bytes is not numeric': JSON.stringify({ version: 1, pages: { [SLUG]: { bytes: '13' } } }),
    'a key is not a slug': JSON.stringify({ version: 1, pages: { nope: { bytes: 1 } } }),
  }
  for (const [why, body] of Object.entries(bad)) {
    const { dir, cleanup } = pagesDir()
    try {
      writeFileSync(join(dir, 'index.json'), body)
      writePage(dir, `.old-${SLUG}-aaaaaaaaaaaa`, OLD_HTML)
      writePage(dir, '.old-bbbbbbbbbbbb', OLD_HTML)
      writePage(dir, `.staging-${SLUG}-aaaaaaaaaaaa`, NEW_HTML)
      void new PagesStore({ pagesDir: dir })
      assert.deepEqual(listing(dir), ['.old-' + SLUG + '-aaaaaaaaaaaa', '.old-bbbbbbbbbbbb', 'index.json'].sort(), why)
    } finally { cleanup() }
  }
})

test('logs never carry a full slug or a full swap-dir name', () => {
  const { dir, cleanup } = pagesDir()
  try {
    writeManifest(dir, { [SLUG]: {}, [SLUG2]: {}, [SLUG3]: { bytes: 3 } })
    writePage(dir, `.old-${SLUG}-aaaaaaaaaaaa`, OLD_HTML) // (a): restored
    writePage(dir, SLUG2, OLD_HTML)
    writePage(dir, `.old-${SLUG2}-aaaaaaaaaaaa`, OLD_HTML) // swept
    writePage(dir, `.staging-${SLUG2}-bbbbbbbbbbbb`, NEW_HTML) // swept
    writePage(dir, SLUG3, NEW_HTML)
    writePage(dir, `.old-${SLUG3}-aaaaaaaaaaaa`, OLD_HTML) // (b)
    mkdirSync(join(dir, `.old-${SLUG}-cccccccccccc`)) // second candidate -> kept, warned
    writePage(dir, '.old-dddddddddddd', OLD_HTML) // legacy
    const lines = capture(() => { void new PagesStore({ pagesDir: dir }) })
    assert.ok(lines.length >= 3, `expected several recovery log lines, got ${lines.length}`)
    for (const l of lines) {
      for (const secret of [SLUG, SLUG2, SLUG3, 'aaaaaaaaaaaa', 'bbbbbbbbbbbb', 'cccccccccccc', 'dddddddddddd']) {
        assert.ok(!l.includes(secret), `a log line leaks ${secret.slice(0, 4)}…`)
      }
    }
  } finally { cleanup() }
})

// ── failure injection: a renameSync that throws during recovery ──────────────
let failRename = false
let failMeasure = false
let failSave = false
let manifestRenames = 0
mock.module('node:fs', {
  namedExports: {
    ...realFs,
    readdirSync(path, opts) {
      if (failMeasure && opts && opts.withFileTypes) {
        const e = new Error('EIO: injected')
        e.code = 'EIO'
        throw e
      }
      return realFs.readdirSync(path, opts)
    },
    writeFileSync(path, ...rest) {
      if (failSave && String(path).includes('index.json')) {
        const e = new Error('ENOSPC: injected')
        e.code = 'ENOSPC'
        throw e
      }
      return realFs.writeFileSync(path, ...rest)
    },
    renameSync(from, to) {
      if (String(to).endsWith('index.json')) manifestRenames += 1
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
    writePage(dir, `.old-${SLUG}-aaaaaaaaaaaa`, OLD_HTML) // SLUG live dir missing
    writePage(dir, `.staging-${SLUG2}-aaaaaaaaaaaa`, NEW_HTML)
    failRename = true
    let store
    assert.doesNotThrow(() => { store = new MockedStore({ pagesDir: dir }) })
    failRename = false
    assert.equal(served(store, SLUG2), OLD_HTML)
    assert.ok(store.get(SLUG))
    // The failed restore keeps the only copy; the other stray is still swept.
    assert.deepEqual(listing(dir), [`.old-${SLUG}-aaaaaaaaaaaa`, 'index.json', SLUG2].sort())
  } finally { failRename = false; cleanup() }
})

test('legacy crash where measurement fails: the legacy .old is kept', () => {
  const { dir, cleanup } = pagesDir()
  try {
    writeManifest(dir, { [SLUG]: { bytes: 3 } })
    writePage(dir, SLUG, '<h1>hi</h1>')
    writePage(dir, '.old-cccccccccccc', OLD_HTML)
    failMeasure = true
    assert.doesNotThrow(() => { void new MockedStore({ pagesDir: dir }) })
    failMeasure = false
    assert.deepEqual(listing(dir), ['.old-cccccccccccc', 'index.json', SLUG].sort())
    assert.equal(readFileSync(join(dir, '.old-cccccccccccc', 'index.html'), 'utf8'), OLD_HTML)
  } finally { failMeasure = false; cleanup() }
})

test('(b) the live dir has no REGULAR entry file (missing, or a directory) though other files have bytes: both kept, manifest unchanged', () => {
  for (const variant of ['missing', 'directory']) {
    const { dir, cleanup } = pagesDir()
    try {
      writeManifest(dir, { [SLUG]: {} })
      mkdirSync(join(dir, SLUG))
      writeFileSync(join(dir, SLUG, 'other.css'), 'p{color:red}')
      if (variant === 'directory') {
        mkdirSync(join(dir, SLUG, 'index.html'))
        writeFileSync(join(dir, SLUG, 'index.html', 'inner.txt'), 'inner bytes')
      }
      writePage(dir, `.old-${SLUG}-aaaaaaaaaaaa`, OLD_HTML)
      const before = readFileSync(join(dir, 'index.json'), 'utf8')
      void new PagesStore({ pagesDir: dir })
      assert.deepEqual(listing(dir), ['.old-' + SLUG + '-aaaaaaaaaaaa', 'index.json', SLUG].sort(), variant)
      assert.equal(readFileSync(join(dir, `.old-${SLUG}-aaaaaaaaaaaa`, 'index.html'), 'utf8'), OLD_HTML, variant)
      assert.equal(readFileSync(join(dir, 'index.json'), 'utf8'), before, variant)
    } finally { cleanup() }
  }
})

test('(b) the live entry file is 0 bytes though another file has bytes: both kept', () => {
  const { dir, cleanup } = pagesDir()
  try {
    writeManifest(dir, { [SLUG]: {} })
    mkdirSync(join(dir, SLUG))
    writeFileSync(join(dir, SLUG, 'index.html'), '')
    writeFileSync(join(dir, SLUG, 'other.css'), 'p{color:red}')
    writePage(dir, `.old-${SLUG}-aaaaaaaaaaaa`, OLD_HTML)
    const before = readFileSync(join(dir, 'index.json'), 'utf8')
    void new PagesStore({ pagesDir: dir })
    assert.deepEqual(listing(dir), ['.old-' + SLUG + '-aaaaaaaaaaaa', 'index.json', SLUG].sort())
    assert.equal(readFileSync(join(dir, `.old-${SLUG}-aaaaaaaaaaaa`, 'index.html'), 'utf8'), OLD_HTML)
    assert.equal(readFileSync(join(dir, 'index.json'), 'utf8'), before)
  } finally { cleanup() }
})

test('(b) the manifest save fails: the slug\'s .old is kept, manifest on disk byte-identical, no throw', () => {
  const { dir, cleanup } = pagesDir()
  try {
    writeManifest(dir, { [SLUG]: {} }) // bytes 13, live is 18 so a save is needed
    writePage(dir, SLUG, NEW_HTML)
    writePage(dir, `.old-${SLUG}-aaaaaaaaaaaa`, OLD_HTML)
    const before = readFileSync(join(dir, 'index.json'), 'utf8')
    failSave = true
    let store
    assert.doesNotThrow(() => { store = new MockedStore({ pagesDir: dir }) })
    failSave = false
    assert.deepEqual(listing(dir), ['.old-' + SLUG + '-aaaaaaaaaaaa', 'index.json', SLUG].sort())
    assert.equal(readFileSync(join(dir, 'index.json'), 'utf8'), before)
    assert.equal(store.get(SLUG).bytes, OLD_HTML.length) // in-memory entry restored
  } finally { failSave = false; cleanup() }
})

test('the same save failure with a legacy .old present and every slug usable: the legacy .old is kept', () => {
  const { dir, cleanup } = pagesDir()
  try {
    writeManifest(dir, { [SLUG]: {} })
    writePage(dir, SLUG, NEW_HTML)
    writePage(dir, '.old-cccccccccccc', OLD_HTML)
    const before = readFileSync(join(dir, 'index.json'), 'utf8')
    failSave = true
    assert.doesNotThrow(() => { void new MockedStore({ pagesDir: dir }) })
    failSave = false
    assert.deepEqual(listing(dir), ['.old-cccccccccccc', 'index.json', SLUG].sort())
    assert.equal(readFileSync(join(dir, 'index.json'), 'utf8'), before)
  } finally { failSave = false; cleanup() }
})

test('(b) measuring the live dir fails with NO legacy dir: the slug\'s .old is kept', () => {
  const { dir, cleanup } = pagesDir()
  try {
    writeManifest(dir, { [SLUG]: {} })
    writePage(dir, SLUG, NEW_HTML)
    writePage(dir, `.old-${SLUG}-aaaaaaaaaaaa`, OLD_HTML)
    failMeasure = true
    assert.doesNotThrow(() => { void new MockedStore({ pagesDir: dir }) })
    failMeasure = false
    assert.deepEqual(listing(dir), ['.old-' + SLUG + '-aaaaaaaaaaaa', 'index.json', SLUG].sort())
  } finally { failMeasure = false; cleanup() }
})

test('(a) restore where the manifest says 3 bytes and the .old holds 11: served, bytes reconciled to 11', () => {
  const { dir, cleanup } = pagesDir()
  try {
    writeManifest(dir, { [SLUG]: { bytes: 3 } })
    writePage(dir, `.old-${SLUG}-aaaaaaaaaaaa`, '<h1>hi</h1>')
    const store = new PagesStore({ pagesDir: dir })
    assert.equal(served(store, SLUG), '<h1>hi</h1>')
    assert.equal(store.get(SLUG).bytes, 11)
    assert.equal(JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8')).pages[SLUG].bytes, 11)
  } finally { cleanup() }
})

test('two pages that both need reconciliation cost exactly ONE manifest save', () => {
  const { dir, cleanup } = pagesDir()
  try {
    writeManifest(dir, { [SLUG]: { bytes: 3 }, [SLUG2]: { bytes: 3 } })
    for (const slug of [SLUG, SLUG2]) {
      writePage(dir, slug, NEW_HTML)
      writePage(dir, `.old-${slug}-aaaaaaaaaaaa`, OLD_HTML)
    }
    manifestRenames = 0
    const store = new MockedStore({ pagesDir: dir })
    assert.equal(manifestRenames, 1)
    assert.equal(store.get(SLUG).bytes, NEW_HTML.length)
    assert.equal(store.get(SLUG2).bytes, NEW_HTML.length)
    assert.deepEqual(listing(dir), ['index.json', SLUG, SLUG2].sort())
  } finally { cleanup() }
})
