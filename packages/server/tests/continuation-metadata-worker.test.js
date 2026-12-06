/**
 * The continuation fingerprint is a string compared in memory against the next
 * probe of the same seed. Its device and inode come from a BigInt stat so a 64-bit
 * file ID is not rounded to a Number (#9351), and the times keep their sub-millisecond
 * resolution as nanoseconds. The worker runs as a child, so a fake stat cannot reach
 * it: this runs the worker in-process with `fs.statSync` faked, through a copy that
 * imports a stub.
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const WORKER = fileURLToPath(new URL('../src/continuation-metadata-worker.js', import.meta.url))
const ID_A = (1n << 60n) + 1n
const ID_B = (1n << 60n) + 2n

// The worker's own source, with `node:fs` pointed at a stub whose statSync reports
// ID `$ID`: Number(id) for a plain stat, the exact BigInt for `{ bigint: true }`.
function probeWith(id, dir, seedPath) {
  const stub = join(dir, `stub-${id}.mjs`)
  writeFileSync(stub, `import { statSync as real } from 'node:fs'
export const statSync = (p, opts) => {
  const st = real(p, opts)
  const fake = Object.assign(Object.create(Object.getPrototypeOf(st)), st)
  fake.ino = opts && opts.bigint ? ${id}n : Number(${id}n)
  return fake
}
`)
  const copy = join(dir, `worker-${id}.mjs`)
  const src = readFileSync(WORKER, 'utf8')
  assert.equal(src.split("from 'node:fs'").length, 2, 'the worker imports node:fs once')
  writeFileSync(copy, src.replace("from 'node:fs'", `from ${JSON.stringify('./' + `stub-${id}.mjs`)}`))
  const out = spawnSync(process.execPath, ['--', copy], {
    input: JSON.stringify([{ id: 'x', seedPath, cwd: dir }]),
    encoding: 'utf8',
    timeout: 20_000,
  })
  assert.equal(out.status, 0, `the worker exited 0 (stderr: ${String(out.stderr).slice(0, 200)})`)
  return JSON.parse(out.stdout).x
}

describe('continuation metadata worker fingerprint (#9351)', () => {
  it('tells two files apart whose file IDs collide only as Numbers', () => {
    const dir = mkdtempSync(join(tmpdir(), 'continuation-id-'))
    try {
      const seed = join(dir, 'NEXT-x.md')
      writeFileSync(seed, 'seed')
      const a = probeWith(ID_A, dir, seed)
      const b = probeWith(ID_B, dir, seed)
      assert.equal(typeof a, 'string')
      assert.notEqual(a, b, 'the fingerprints differ when the exact IDs differ')
      assert.ok(a.startsWith(`${ID_A}:`) || a.includes(`:${ID_A}:`), 'the exact ID is in the key, not a rounded one')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('is stable for one file probed twice', () => {
    const dir = mkdtempSync(join(tmpdir(), 'continuation-id-'))
    try {
      const seed = join(dir, 'NEXT-x.md')
      writeFileSync(seed, 'seed')
      assert.equal(probeWith(ID_A, dir, seed), probeWith(ID_A, dir, seed))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
