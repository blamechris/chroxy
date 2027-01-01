import { it } from 'node:test'
import assert from 'node:assert/strict'
import { TrustFolderSchema, UntrustFolderSchema } from '../src/schemas/client.ts'
import { ServerFolderTrustStateSchema, ServerFolderTrustResultSchema } from '../src/schemas/server/session.ts'
const digest = 'a'.repeat(64)
it('legacy trust requests and frames remain valid', () => {
  assert.equal(TrustFolderSchema.safeParse({ type: 'trust_folder', sessionId: 's', digest }).success, true)
  assert.equal(UntrustFolderSchema.safeParse({ type: 'untrust_folder', sessionId: 's' }).success, true)
  assert.equal(ServerFolderTrustStateSchema.safeParse({ type: 'folder_trust_state', sessionId: 's', status: 'trusted', appliesFrom: 'restart' }).success, true)
})
it('copy approval and server-derived main targeting are optional and typed', () => {
  assert.equal(TrustFolderSchema.safeParse({ type: 'trust_folder', sessionId: 's', digest, copyDigest: digest, target: 'main' }).success, true)
  for (const extra of [{ copyDigest: 'bad' }, { target: '/client/path' }]) assert.equal(TrustFolderSchema.safeParse({ type: 'trust_folder', sessionId: 's', digest, ...extra }).success, false)
  for (const scope of ['copy', 'main']) assert.equal(UntrustFolderSchema.safeParse({ type: 'untrust_folder', sessionId: 's', scope, target: 'main' }).success, true)
  assert.equal(UntrustFolderSchema.safeParse({ type: 'untrust_folder', sessionId: 's', scope: 'all' }).success, false)
})
it('copy mismatch has a bounded file list and known reasons', () => {
  const frame = { type: 'folder_trust_state', sessionId: 's', status: 'untrusted', appliesFrom: 'restart', copyOf: '/main', copyDigest: digest, copyPolicy: 1, copyMismatch: { reason: 'copy_differs', files: [{ ns: 'rel', path: 'CLAUDE.md', change: 'changed' }], count: 1 } }
  assert.equal(ServerFolderTrustStateSchema.safeParse(frame).success, true)
  assert.equal(ServerFolderTrustStateSchema.safeParse({ ...frame, copyMismatch: { ...frame.copyMismatch, reason: 'unknown' } }).success, false)
  assert.equal(ServerFolderTrustStateSchema.safeParse({ ...frame, copyMismatch: { ...frame.copyMismatch, files: Array(11).fill(frame.copyMismatch.files[0]) } }).success, false)
  assert.equal(ServerFolderTrustResultSchema.safeParse({ type: 'folder_trust_result', sessionId: 's', ok: true, status: 'untrusted', directWorktrees: ['/work'] }).success, true)
})
