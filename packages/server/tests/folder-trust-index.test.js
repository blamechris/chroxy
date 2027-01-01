import { it } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { parseCopyIndex, MAX_INDEX_BYTES, MAX_INDEX_ENTRIES, MAX_INDEX_PATH_BYTES } from '../src/folder-trust-index.js'
const u32 = (n) => { const b = Buffer.alloc(4)
b.writeUInt32BE(n)
return b }
const sign = (body) => Buffer.concat([body, createHash('sha1').update(body).digest()])
function index(paths = ['normal.txt'], { version = 2, extension, mode = 0o100644, flags = 0, extended = 0, strip = 0 } = {}) {
  const entries = paths.map((path) => {
    const name = Buffer.from(path)
    const fixed = Buffer.alloc(62)
    fixed.writeUInt32BE(mode, 24)
    fixed.writeUInt16BE(flags | Math.min(name.length, 0xfff), 60)
    const extra = flags & 0x4000 ? Buffer.from([extended >> 8, extended & 255]) : Buffer.alloc(0)
    const bytes = Buffer.concat([fixed, extra, ...(version === 4 ? [Buffer.from([strip])] : []), name, Buffer.from([0])])
    return version === 4 ? bytes : Buffer.concat([bytes, Buffer.alloc((8 - bytes.length % 8) % 8)])
  })
  return sign(Buffer.concat([Buffer.from('DIRC'), u32(version), u32(paths.length), ...entries, ...(extension ? [Buffer.from(extension), u32(0)] : [])]))
}
for (const version of [2, 3, 4]) it(`reads index v${version}`, () => { assert.deepEqual(parseCopyIndex(index(['node_modules/example'], { version })), ['node_modules/example']) })
it('v3 extended flags are understood', () => { assert.deepEqual(parseCopyIndex(index(['x'], { version: 3, flags: 0x4000, extended: 0x6000 })), ['x']) })
for (const ext of ['TREE', 'REUC', 'UNTR', 'FSMN', 'EOIE', 'IEOT']) it(`skips understood optional ${ext} cache`, () => { assert.deepEqual(parseCopyIndex(index(['x'], { extension: ext })), ['x']) })
for (const ext of ['link', 'sdir', 'xxxx', 'WHAT']) it(`refuses unsupported extension ${ext}`, () => { assert.equal(parseCopyIndex(index(['x'], { extension: ext })), null) })
for (const path of ['/absolute', '../parent', 'x/../parent', 'x//empty', 'x/.git/name', 'C:/drive', 'x\\windows', 'x\0suffix', '', 'x'.repeat(MAX_INDEX_PATH_BYTES + 1)]) it(`refuses invalid index path ${path.slice(0, 40)}`, () => { assert.equal(parseCopyIndex(index([path])), null) })
it('rejects v4 prefix stripping past previous path', () => { assert.equal(parseCopyIndex(index(['x'], { version: 4, strip: 1 })), null) })
it('rejects sparse mode, unsupported version, reserved flags and wrong v2 extended flags', () => {
  assert.equal(parseCopyIndex(index(['x'], { mode: 0o40000 })), null)
  assert.equal(parseCopyIndex(index(['x'], { version: 5 })), null)
  assert.equal(parseCopyIndex(index(['x'], { version: 3, flags: 0x4000, extended: 1 })), null)
  assert.equal(parseCopyIndex(index(['x'], { flags: 0x4000 })), null)
})
it('rejects corrupt checksum and over-budget bytes or entries', () => {
  const good = index()
  good[20] ^= 1
  assert.equal(parseCopyIndex(good), null)
  assert.equal(parseCopyIndex(Buffer.alloc(MAX_INDEX_BYTES + 1)), null)
  assert.equal(parseCopyIndex(sign(Buffer.concat([Buffer.from('DIRC'), u32(2), u32(MAX_INDEX_ENTRIES + 1)]))), null)
})
it('rejects a valid oversized index with an optional cache', () => {
  const body = index([]).subarray(0, -20)
  assert.equal(parseCopyIndex(sign(Buffer.concat([body, Buffer.from('TREE'), u32(MAX_INDEX_BYTES), Buffer.alloc(MAX_INDEX_BYTES)]))), null)
})
it('rejects a valid excessive entry count', () => {
  const names = Array.from({ length: MAX_INDEX_ENTRIES + 1 }, (_, i) => `file-${i}`)
  assert.ok(parseCopyIndex(index(names)) === null, 'entry-count budget refuses a complete excessive index')
})
it('caps expanded v4 path bytes as well as encoded index bytes', () => {
  const count = Math.floor(MAX_INDEX_BYTES / MAX_INDEX_PATH_BYTES) + 1
  const fixed = Buffer.alloc(62)
  fixed.writeUInt32BE(0o100644, 24)
  fixed.writeUInt16BE(0xfff, 60)
  const first = Buffer.concat([fixed, Buffer.from([0]), Buffer.from('a'.repeat(MAX_INDEX_PATH_BYTES)), Buffer.from([0])])
  const next = Buffer.concat([fixed, Buffer.from([0, 0])])
  const bytes = sign(Buffer.concat([Buffer.from('DIRC'), u32(4), u32(count), first, ...Array(count - 1).fill(next)]))
  assert.ok(parseCopyIndex(bytes) === null, 'expanded path bytes stay within the index budget')
})
it('bounds-checks every truncated entry with a valid checksum', () => {
  const good = index().subarray(0, -20)
  for (let end = 12; end < good.length; end++) assert.equal(parseCopyIndex(sign(good.subarray(0, end))), null, `truncated at ${end}`)
})
it('rejects a truncated extension and nonzero padding', () => {
  const body = index().subarray(0, -20)
  assert.equal(parseCopyIndex(sign(Buffer.concat([body, Buffer.from('TREE'), u32(123)]))), null)
  body[body.length - 1] = 1
  assert.equal(parseCopyIndex(sign(body)), null)
})
