/**
 * #7363 (part 2) — can a path named in chat be opened in the Files viewer, and
 * as which absolute path?
 *
 * Pure and lexical. The viewer is only offered a path that sits strictly INSIDE
 * the active session's working folder; a `~` path, a path outside the folder,
 * one that leaves it through `..`, a directory, or no known folder is not
 * openable, so nothing is offered and nothing fails after the fact. This is a
 * courtesy filter, not the security boundary: the server confines `read_file`
 * itself (symlinks included) and refuses what lies outside, whatever is asked.
 *
 * The path token itself comes from `chatCopyTargets` (`classifyPath`); this
 * module only resolves it. It never detects paths.
 */

export interface OpenTarget {
  /** Absolute, `/`-separated, normalised: what the viewer is asked to open. */
  path: string
  /** 1-based line to go to, when the text carried `:line` (or `:line:column`). */
  line?: number
}

interface Parsed {
  /** `/` for a POSIX path, or the lower-cased drive (`c:`) for a Windows one. */
  root: string
  segments: string[]
}

const DRIVE = /^([A-Za-z]:)(?:\/|$)/

/** Split an absolute path into root + normalised segments; null when it climbs above the root. */
function parseAbsolute(raw: string): Parsed | null {
  const p = raw.replace(/\\/g, '/')
  let root: string
  let rest: string
  const drive = DRIVE.exec(p)
  if (drive) {
    root = (drive[1] as string).toLowerCase()
    rest = p.slice(2)
  } else if (p.startsWith('/')) {
    root = '/'
    rest = p
  } else {
    return null
  }
  const segments: string[] = []
  for (const part of rest.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (segments.length === 0) return null
      segments.pop()
    } else {
      segments.push(part)
    }
  }
  return { root, segments }
}

function parseLine(line: string | undefined): number | undefined {
  if (line === undefined) return undefined
  const n = Number(line)
  return Number.isSafeInteger(n) && n >= 1 ? n : undefined
}

/**
 * Resolve `path` (as written in a message; relative to `cwd` unless absolute)
 * against the session's working folder. Null when it is not a file the viewer
 * can be asked to open.
 */
export function resolveOpenableChatPath(
  path: string,
  line: string | undefined,
  cwd: string | null | undefined,
): OpenTarget | null {
  if (!cwd || !path) return null
  if (path.startsWith('~')) return null
  // A trailing separator names a directory: there is no file to show.
  if (/[\\/]$/.test(path)) return null
  const base = parseAbsolute(cwd)
  // A session at the filesystem root has no folder to be inside of.
  if (!base || base.segments.length === 0) return null

  let segments: string[]
  const normalised = path.replace(/\\/g, '/')
  if (normalised.startsWith('/') || DRIVE.test(normalised)) {
    const abs = parseAbsolute(normalised)
    if (!abs || abs.root !== base.root) return null
    if (abs.segments.length <= base.segments.length) return null // the folder itself, or above it
    for (let i = 0; i < base.segments.length; i++) {
      if (abs.segments[i] !== base.segments[i]) return null
    }
    segments = abs.segments
  } else {
    const rel: string[] = []
    for (const part of normalised.split('/')) {
      if (part === '' || part === '.') continue
      if (part === '..') {
        if (rel.length === 0) return null // leaves the folder
        rel.pop()
      } else {
        rel.push(part)
      }
    }
    if (rel.length === 0) return null // `.` or `a/..`: the folder itself
    segments = [...base.segments, ...rel]
  }

  const prefix = base.root === '/' ? '/' : `${cwd.replace(/\\/g, '/').slice(0, 2)}/`
  const out: OpenTarget = { path: prefix + segments.join('/') }
  const n = parseLine(line)
  if (n !== undefined) out.line = n
  return out
}
