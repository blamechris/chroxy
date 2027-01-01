import { it, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { copyIO, contained } from '../src/folder-trust-copy-io.js'
import { classifyCopyDocument, parseCopyDocument } from '../src/folder-trust-copy-policy.js'
import { validCopyRecord } from '../src/folder-trust-copy-records.js'
import { copySetDigest, compareCopySet } from '../src/folder-trust-copy-walk.js'

const dirs = []
const fixture = () => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'copy-guards-'))
  dirs.push(dir)
  fs.writeFileSync(join(dir, 'file'), 'example')
  return dir
}
afterEach(() => {
  mock.restoreAll()
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})
it('containment compares components rather than prefixes', () => {
  assert.equal(contained('/repo', '/repo/file'), true)
  assert.equal(contained('/repo', '/repo-other/file'), false)
  assert.equal(contained('/repo', '/repo/../outside'), false)
})
it('IO binds files, directory membership, and selected ancestor membership', () => {
  const dir = fixture()
  const io = copyIO()
  io.read(join(dir, 'file'))
  // The same length, so only the times differ. Two writes in one clock tick leave them equal (#10383), so set one.
  fs.writeFileSync(join(dir, 'file'), 'changed')
  fs.utimesSync(join(dir, 'file'), new Date(0), new Date(0))
  assert.throws(() => io.verify(), /path changed/)
  const listing = copyIO()
  listing.list(dir)
  fs.writeFileSync(join(dir, 'new'), 'new')
  fs.utimesSync(dir, new Date(0), new Date(0))
  assert.throws(() => listing.verify(), /path changed/)
  const parent = copyIO()
  assert.deepEqual(parent.location(dir, ['AGENTS.md', 'file']), ['file'])
  fs.writeFileSync(join(dir, 'AGENTS.md'), 'new')
  assert.throws(() => parent.verify(), /ancestor changed/)
  // A folder above a checkout may hold any number of unrelated entries.
  assert.deepEqual(copyIO({ maxNestedEntries: 0 }).location(dir, ['AGENTS.md']), ['AGENTS.md'])
})
it('IO enforces file, byte, directory, depth and clock budgets', () => {
  const dir = fixture()
  const file = join(dir, 'file')
  assert.throws(() => copyIO({ maxFiles: 0 }).read(file), /file budget/)
  assert.throws(() => copyIO({ maxFileBytes: 0 }).read(file), /copy read failed/)
  assert.throws(() => copyIO({ maxTotalBytes: 0 }).read(file), /copy read failed/)
  assert.throws(() => copyIO({ maxNestedDirs: 0 }).list(dir), /directory unreadable/)
  assert.throws(() => copyIO({ maxNestedEntries: 0 }).list(dir), /directory unreadable/)
  assert.throws(() => copyIO().list(dir, 100000), /depth budget/)
  const io = copyIO({ nestedBudgetMs: 1 })
  const now = Date.now()
  mock.method(Date, 'now', () => now + 100)
  assert.throws(() => io.check(), /copy budget/)
})
it('admin reads require an actual regular file, never a link', () => {
  const dir = fixture()
  fs.symlinkSync('file', join(dir, 'link'))
  assert.throws(() => copyIO().read(join(dir, 'link'), 4096, true), /regular file required/)
})
it('documents reject duplicate case keys, unsafe keys, aliases, excess depth and non-JSON', () => {
  for (const text of ['{"model":"x","model":"y"}', '{"model":"x","Model":"y"}', '{"__proto__":{}}', '{"constructor":{}}', '{"prototype":{}}', '[]', 'null', 'model: x']) assert.throws(() => parseCopyDocument(text))
  assert.throws(() => parseCopyDocument('a: &a [*a]', false), /aliases/)
  assert.throws(() => parseCopyDocument('{"a":'.repeat(34) + '{}' + '}'.repeat(34)), /document budget/)
  assert.throws(() => parseCopyDocument(JSON.stringify({ a: 'x'.repeat(256 * 1024) })), /document too large/)
  assert.throws(() => parseCopyDocument(JSON.stringify({ a: Array(20001).fill(0) })), /document budget/)
})
it('frontmatter malformed or unknown shapes refuse', () => {
  for (const text of ['---\nname: x', '---\nname: [x]\n---\nbody', '---\na: 1\na: 2\n---\nbody', '---\nhooks: {}\n---\nbody', '---\nmcpServers:\n  x:\n    type: stdio\n---\nbody']) assert.notEqual(classifyCopyDocument(text, 'frontmatter'), null)
})
it('MCP accepts only the exact static remote allowlist', () => {
  for (const server of [null, [], { url: 'file:///test' }, { url: 'https://example.invalid', type: 'unknown' }, { url: 'https://example.invalid', headers: [] }, { url: 'https://example.invalid', headers: { x: 1 } }, { url: 'https://example.invalid', headersHelper: 'x' }, { url: 'https://example.invalid', command: 'x' }, { url: 'https://example.invalid', args: [] }, { url: 'https://example.invalid', env: {} }, { url: 'https://example.invalid', unknown: true }]) {
    assert.notEqual(classifyCopyDocument(JSON.stringify({ mcpServers: { x: server } }), 'mcp'), null)
  }
  assert.notEqual(classifyCopyDocument('{"mcpServers":[]}', 'mcp'), null)
  assert.notEqual(classifyCopyDocument('{"model":"x"}', 'mcp'), null)
})
it('settings reject unsupported shapes and path-valued keys', () => {
  for (const doc of [{ model: {} }, { env: [] }, { Env: {} }, { enabledPlugins: [] }, { attribution: { unknown: 'x' } }, { permissions: { allow: [1] } }, { permissions: { extra: true } }, { additionalDirectories: [] }, { autoMemoryDirectory: 'x' }, { claudeMdExcludes: [] }, { worktree: {} }, { future: true }]) assert.notEqual(classifyCopyDocument(JSON.stringify(doc), 'settings'), null)
})
const entry = (ns, path, sha256 = 'a'.repeat(64)) => ({ ns, path, sha256 })
const set = (entries) => ({ entries, digest: copySetDigest(entries) })
it('copy records validate shape, digest, namespaces and duplicate normalized keys', () => {
  const record = { v: 3, kind: 'copyset', path: '/main', directDigest: 'a'.repeat(64), copyPolicy: 1, copySet: set([entry('rel', 'CLAUDE.md')]) }
  assert.equal(validCopyRecord(record), true)
  for (const patch of [{ v: 2 }, { kind: 'unknown' }, { path: '' }, { directDigest: 'bad' }, { copyPolicy: 0 }, { copyPolicy: 1.5 }, { copySet: null }, { copySet: { entries: [], digest: 'bad' } }, { copySet: { ...record.copySet, digest: 'b'.repeat(64) } }]) assert.equal(validCopyRecord({ ...record, ...patch }), false)
  for (const entries of [[entry('unknown', 'x')], [entry('rel', '')], [entry('rel', 'x', 'bad')], [{ ...entry('rel', 'x'), linkTarget: 1 }], [entry('rel', 'x'), entry('rel', 'X')], [entry('rel', 'é'), entry('rel', 'e\u0301')], Array(20001).fill(entry('rel', 'x'))]) assert.equal(validCopyRecord({ ...record, copySet: set(entries) }), false)
  assert.equal(validCopyRecord({ v: 3, kind: 'deny', path: '/work', worktreeId: 'id' }), true)
  assert.equal(validCopyRecord({ v: 3, kind: 'deny', path: '/work', worktreeId: '' }), false)
})
it('comparison binds every namespace, removed rel paths and link targets, caps details', () => {
  const approved = set([entry('rel', 'rule'), entry('abs', '/outside')])
  assert.equal(compareCopySet(set([entry('rel', 'rule')]), approved).count, 0)
  assert.equal(compareCopySet(set([entry('rel', 'rule'), entry('anc', 'rule')]), approved).count, 0)
  assert.equal(compareCopySet(set([entry('anc', 'rule')]), approved).count, 1, 'a file above the worktree does not stand in for its own')
  assert.equal(compareCopySet(set([]), approved).count, 1)
  assert.equal(compareCopySet(set([entry('rel', 'rule')]), approved, { exact: true }).count, 1)
  assert.equal(compareCopySet(set([entry('rel', 'rule', 'b'.repeat(64))]), approved).count, 1)
  assert.equal(compareCopySet(set([{ ...entry('rel', 'rule'), linkTarget: 'other' }]), approved).count, 1)
  const difference = compareCopySet(set(Array.from({ length: 11 }, (_, i) => entry('rel', String(i)))), set([]))
  assert.equal(difference.count, 11)
  assert.equal(difference.files.length, 10)
})
