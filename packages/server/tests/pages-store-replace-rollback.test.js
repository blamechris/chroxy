// #9366 — PagesStore.replace() rollback: a failure in the directory swap or the
// manifest save must leave the old page served and no stray dirs. Injects the
// failure by mocking node:fs for a private copy of the store module, so no
// production seam is needed.
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import * as realFs from 'node:fs'
import { mkdtempSync, rmSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

// renameSync call n (1-based) that should fail; 0 = never.
let failOn = 0
let calls = 0
mock.module('node:fs', {
  namedExports: {
    ...realFs,
    renameSync(from, to) {
      calls += 1
      if (calls === failOn) {
        const e = new Error(`EXDEV: injected failure renaming ${from}`)
        e.code = 'EXDEV'
        throw e
      }
      return realFs.renameSync(from, to)
    },
  },
})
const { PagesStore } = await import('../src/pages-store.js?rollback')

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'chroxy-pages-rollback-'))
  const store = new PagesStore({ pagesDir: dir })
  // publish() renames the manifest once (call 1 if counting from here).
  const v1 = store.publish({
    title: 'v1',
    files: [{ path: 'index.html', content: '<h1>old</h1>' }, { path: 'a.css', content: 'p{}' }],
  })
  calls = 0
  return { dir, store, v1, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

const NEW = { title: 'v2', files: [{ path: 'index.html', content: '<h1>new</h1>' }] }

test('a failed first rename (live → aside) leaves the old page served and no staging dir', () => {
  const { dir, store, v1, cleanup } = setup()
  try {
    failOn = 1
    assert.throws(() => store.replace(v1.slug, NEW), (e) => e.code === 'EXDEV')
    failOn = 0
    assert.equal(readFileSync(store.resolveFile(v1.slug, ''), 'utf8'), '<h1>old</h1>')
    assert.ok(store.resolveFile(v1.slug, 'a.css'))
    assert.equal(store.get(v1.slug).title, 'v1')
    assert.deepEqual(readdirSync(dir).sort(), ['index.json', v1.slug].sort())
  } finally { failOn = 0; cleanup() }
})

test('a failed second rename (staging → live) rolls the old dir back', () => {
  const { dir, store, v1, cleanup } = setup()
  try {
    failOn = 2
    assert.throws(() => store.replace(v1.slug, NEW), (e) => e.code === 'EXDEV')
    failOn = 0
    assert.equal(readFileSync(store.resolveFile(v1.slug, ''), 'utf8'), '<h1>old</h1>')
    assert.ok(store.resolveFile(v1.slug, 'a.css'))
    assert.equal(store.get(v1.slug).title, 'v1')
    assert.deepEqual(readdirSync(dir).sort(), ['index.json', v1.slug].sort())
  } finally { failOn = 0; cleanup() }
})

test('a failed manifest save restores the old page and the old manifest entry', () => {
  const { dir, store, v1, cleanup } = setup()
  try {
    failOn = 3 // 1: live → aside, 2: staging → live, 3: manifest tmp → index.json
    assert.throws(() => store.replace(v1.slug, NEW), (e) => e.code === 'EXDEV')
    failOn = 0
    assert.equal(readFileSync(store.resolveFile(v1.slug, ''), 'utf8'), '<h1>old</h1>')
    assert.ok(store.resolveFile(v1.slug, 'a.css'))
    assert.equal(store.get(v1.slug).title, 'v1')
    assert.equal(store.get(v1.slug).updatedAt, undefined)
    assert.deepEqual(readdirSync(dir).sort(), ['index.json', v1.slug].sort())
    const onDisk = JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8'))
    assert.equal(onDisk.pages[v1.slug].title, 'v1')
  } finally { failOn = 0; cleanup() }
})
