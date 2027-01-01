/** Bounded, process-free index reader. Format: https://git-scm.com/docs/index-format */
import { createHash } from 'node:crypto'

export const MAX_INDEX_BYTES = 32 * 1024 * 1024
export const MAX_INDEX_ENTRIES = 200000
export const MAX_INDEX_PATH_BYTES = 4096
// These optional caches do not change the entry list. We never consult their contents.
const CACHES = new Set(['TREE', 'REUC', 'UNTR', 'FSMN', 'EOIE', 'IEOT'])
const decoder = new TextDecoder('utf-8', { fatal: true })

/** null means unreadable/unsupported; no caller may treat it as an empty index. */
export function parseCopyIndex(buf) {
  try {
    if (!Buffer.isBuffer(buf) || buf.length > MAX_INDEX_BYTES || buf.length < 32) return null
    const hashBytes = [20, 32].find((n) => buf.length >= n + 12 && createHash(n === 20 ? 'sha1' : 'sha256').update(buf.subarray(0, -n)).digest().equals(buf.subarray(-n)))
    if (!hashBytes) return null
    const end = buf.length - hashBytes
    let offset = 0
    const take = (n) => {
      if (!Number.isSafeInteger(n) || n < 0 || n > end - offset) throw new Error('truncated index')
      const start = offset
      offset += n
      return buf.subarray(start, offset)
    }
    const u32 = () => take(4).readUInt32BE(0)
    if (take(4).toString('ascii') !== 'DIRC') return null
    const version = u32()
    if (![2, 3, 4].includes(version)) return null
    const count = u32()
    if (count > MAX_INDEX_ENTRIES) return null
    let previous = Buffer.alloc(0)
    let expandedBytes = 0
    const paths = []
    for (let i = 0; i < count; i++) {
      const start = offset
      const stat = take(40)
      const mode = stat.readUInt32BE(24)
      if (![0o100644, 0o100755, 0o120000, 0o160000].includes(mode)) return null
      take(hashBytes)
      const flags = take(2).readUInt16BE(0)
      if (flags & 0x4000) {
        if (version === 2 || (take(2).readUInt16BE(0) & ~0x6000)) return null
      }
      let strip = 0
      if (version === 4) {
        let byte = take(1)[0]
        strip = byte & 0x7f
        while (byte & 0x80) {
          if (strip > MAX_INDEX_PATH_BYTES) return null
          byte = take(1)[0]
          strip = (strip + 1) * 128 + (byte & 0x7f)
        }
        if (strip > previous.length) return null
      }
      const pathStart = offset
      while (offset < end && buf[offset] !== 0 && offset - pathStart <= MAX_INDEX_PATH_BYTES) offset++
      if (offset === end || offset - pathStart > MAX_INDEX_PATH_BYTES) return null
      const suffix = buf.subarray(pathStart, offset)
      take(1)
      const bytes = version === 4 ? Buffer.concat([previous.subarray(0, previous.length - strip), suffix]) : suffix
      if (!bytes.length || bytes.length > MAX_INDEX_PATH_BYTES || (flags & 0xfff) !== Math.min(bytes.length, 0xfff)) return null
      expandedBytes += bytes.length
      if (expandedBytes > MAX_INDEX_BYTES) return null
      const path = decoder.decode(bytes)
      if (path.includes('\0') || path.includes('\\') || /^[A-Za-z]:/.test(path) || path.split('/').some((p) => !p || ['.', '..', '.git'].includes(p.toLowerCase()))) return null
      if (version !== 4) {
        const padding = (8 - ((offset - start) % 8)) % 8
        if (take(padding).some((b) => b !== 0)) return null
      }
      previous = bytes
      paths.push(path)
    }
    const seen = new Set()
    while (offset < end) {
      const signature = take(4).toString('ascii')
      const length = u32()
      if (!CACHES.has(signature) || seen.has(signature)) return null
      seen.add(signature)
      take(length)
    }
    return paths
  } catch { return null }
}
