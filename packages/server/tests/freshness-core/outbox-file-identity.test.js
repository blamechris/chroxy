/**
 * The outbox writer notices a consumer rotating its file by the file's inode. A
 * Number `ino` rounds above 2^53, so on a filesystem with 64-bit file IDs the old
 * and the new file can read as one, and a stale tail then reports a line the new
 * file does not have as already written (#9351). The fake stat hands back
 * Number(id) for a plain stat and the exact BigInt for `{ bigint: true }`, with two
 * IDs that collide only as Numbers.
 */

import { afterEach, describe, it, mock } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openOutbox, outboxRecord } from '../../src/freshness/outbox.js'

const ID_A = (1n << 60n) + 1n
const ID_B = (1n << 60n) + 2n

let dir
afterEach(() => {
  mock.restoreAll()
  if (dir) fs.rmSync(dir, { recursive: true, force: true })
  dir = null
})

const rec = (n) => outboxRecord({ at: 0, rec: String(n).padStart(32, '0'), key: 'k'.repeat(32), op: 'post', cls: 'item', status: 'open', text: 't' })

// Every stat of `file` reports `idOf()`; any other path is left alone.
const fakeIno = (file, idOf) => {
  const real = fs.statSync
  mock.method(fs, 'statSync', (p, opts) => {
    const st = real(p, opts)
    if (p !== file) return st
    const fake = Object.assign(Object.create(Object.getPrototypeOf(st)), st)
    fake.ino = opts?.bigint ? idOf() : Number(idOf())
    return fake
  })
}

describe('outbox rotation is judged by the exact file ID (#9351)', () => {
  it('a rotation to a larger file whose ID collides with the old one only as a Number is seen', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'outbox-id-'))
    const file = path.join(dir, 'outbox.jsonl')
    let id = ID_A
    fakeIno(file, () => id)
    const h = openOutbox(file)
    const realOpen = fs.openSync
    let tailReads = 0
    mock.method(fs, 'openSync', (p, flags, ...rest) => {
      if (p === file && flags === 'r') tailReads++
      return realOpen(p, flags, ...rest)
    })
    assert.equal(h.append(rec(1)), 'written')
    assert.equal(h.append(rec(1)), 'duplicate', 'control: the tail is trusted while the file is the same')
    assert.equal(tailReads, 1, 'control: the unchanged file was not read again (its ID compares equal across the two stats)')
    // The consumer rotates: a different file (ID B), larger, without our line.
    fs.renameSync(file, file + '.old')
    fs.writeFileSync(file, JSON.stringify({ rec: 'z'.repeat(32), pad: 'p'.repeat(2000) }) + '\n')
    id = ID_B
    assert.equal(h.append(rec(1)), 'written', 'the rotated file does not hold the line, so it is written again')
  })

  it('an ino of 0n (no inode numbers) is the same file, as 0 === 0 was', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'outbox-id-'))
    const file = path.join(dir, 'outbox.jsonl')
    fakeIno(file, () => 0n)
    const h = openOutbox(file)
    assert.equal(h.append(rec(1)), 'written')
    assert.equal(h.append(rec(1)), 'duplicate', 'the tail is still trusted when the ID cannot tell files apart')
  })
})
