export const NODE_RANGE_TEXT = '^22.13.0 || >=23.4.0'

export function parseNodeVersion(version) {
  if (typeof version !== 'string') return null
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(version.trim())
  if (!match) return null
  const parts = match.slice(1).map(Number)
  return parts.every(Number.isSafeInteger) ? parts : null
}

export function compareNodeVersions(a, b) {
  const left = Array.isArray(a) ? a : parseNodeVersion(a)
  const right = Array.isArray(b) ? b : parseNodeVersion(b)
  if (!left || !right) throw new TypeError('Invalid Node.js version')
  for (let i = 0; i < 3; i++) {
    if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1
  }
  return 0
}

export function satisfiesNodeRange(version) {
  const parts = parseNodeVersion(version)
  if (!parts) return false
  const [major, minor] = parts
  return (major === 22 && minor >= 13) || (major === 23 && minor >= 4) || major > 23
}
