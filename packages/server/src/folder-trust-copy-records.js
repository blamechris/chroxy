/** Copy sets supplement v2 approvals; revocation removes the direct approval
 * and writes a v3 deny atomically so a v2-only downgrade remains revoked. */
import { copySetDigest } from './folder-trust-copy-walk.js'
const hex = (s) => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s)
export function validCopyRecord(r) {
  if (!r || r.v !== 3 || typeof r.path !== 'string' || !r.path) return false
  if (r.kind === 'deny') return typeof r.worktreeId === 'string' && r.worktreeId.length > 0
  if (r.kind !== 'copyset' || !hex(r.directDigest) || !Number.isSafeInteger(r.copyPolicy) || r.copyPolicy < 1) return false
  const set = r.copySet
  if (!set || !hex(set.digest) || !Array.isArray(set.entries) || set.entries.length > 20000) return false
  const seen = new Set()
  for (const e of set.entries) {
    if (!e || !['rel', 'anc', 'abs'].includes(e.ns) || typeof e.path !== 'string' || !e.path || !hex(e.sha256)) return false
    if (e.linkTarget !== undefined && typeof e.linkTarget !== 'string') return false
    const key = `${e.ns}:${e.path.normalize('NFC').toLowerCase()}`
    if (seen.has(key)) return false
    seen.add(key)
  }
  return copySetDigest(set.entries) === set.digest
}
// A path can hold several denies: one per worktree identity revoked there.
export const recordKey = (r) => `${r.v === 3 ? r.kind : 'direct'}:${r.path}${r.kind === 'deny' ? `:${r.worktreeId}` : ''}`
export const recordsKey = (records) => JSON.stringify(records)
