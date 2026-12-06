// #5683 / #5684 — Chroxy Pages store.
//
// Manages HTML artifacts published to an unguessable, self-hosted URL served by
// the daemon's own HTTP server over the existing tunnel (see the `/p/<slug>`
// route in http-routes.js). The slug IS the access capability — anyone with the
// link can view the page, no bearer token required — so the slug must be
// cryptographically random and the serve path must be tightly contained.
//
// Storage layout (under ~/.chroxy/pages/, redirectable via the constructor for
// sandbox-safe tests):
//   pages/<slug>/index.html        — the page entry + any co-located assets
//   pages/index.json               — manifest { version, pages: { <slug>: meta } }
//
// Design: docs/design/chroxy-pages.md

import { randomBytes } from 'node:crypto'
import {
  readFileSync, writeFileSync, renameSync, mkdirSync, rmSync,
  existsSync, realpathSync, readdirSync, lstatSync,
} from 'node:fs'
import { join, resolve, sep, posix } from 'node:path'
import { createLogger } from './logger.js'

const log = createLogger('pages-store')

export const MANIFEST_VERSION = 1
export const DEFAULT_MAX_PAGE_BYTES = 5 * 1024 * 1024 //  5 MB per page
export const DEFAULT_MAX_TOTAL_BYTES = 100 * 1024 * 1024 // 100 MB across all pages
export const SLUG_BYTES = 16 // → 22-char base64url
export const DEFAULT_ENTRY = 'index.html'
// Cap the file COUNT independently of total bytes: thousands of zero-byte files
// pass the byte cap but still amplify into inode/dir-entry exhaustion + a long
// synchronous mkdir/write loop. A page is a report, not a filesystem.
export const MAX_FILES_PER_PAGE = 256

// base64url alphabet; length-bounded to reject anything that isn't a plausible
// minted slug before it ever touches the filesystem.
const SLUG_RE = /^[A-Za-z0-9_-]{16,64}$/

/** True iff `slug` matches the minted-slug shape (cheap pre-fs guard). */
export function isValidSlug(slug) {
  return typeof slug === 'string' && SLUG_RE.test(slug)
}

// #9577 — names of the temporary dirs `replace` swaps through. A leading dot can
// never pass isValidSlug, so such a dir is never served. The slug is part of the
// name so a crashed replace can be put back at load (see
// PagesStore._recoverInterruptedReplaces). This pair of helpers is the ONLY place
// the shape is built or read.
const NONCE_HEX_LEN = 12 // randomBytes(6) as hex
const SWAP_NAME_RE = new RegExp(`^\\.(staging|old)-(.+)-([0-9a-f]{${NONCE_HEX_LEN}})$`)
// Written by the first replace (#9576), before the slug was part of the name.
const LEGACY_SWAP_NAME_RE = new RegExp(`^\\.(staging|old)-([0-9a-f]{${NONCE_HEX_LEN}})$`)

/** Build a swap dir name: kind is 'staging' or 'old'. */
export function swapDirName(kind, slug, nonce) {
  return `.${kind}-${slug}-${nonce}`
}

/**
 * Parse a swap dir name, exactly: `{ kind, slug, nonce }` (slug passes
 * isValidSlug), `{ kind, slug: null, nonce, legacy: true }` for the pre-slug
 * names, or null for anything else (including a well-shaped name whose slug
 * part is not a valid slug or whose nonce is not hex).
 */
export function parseSwapDirName(name) {
  if (typeof name !== 'string') return null
  const m = SWAP_NAME_RE.exec(name)
  if (m) return isValidSlug(m[2]) ? { kind: m[1], slug: m[2], nonce: m[3] } : null
  const l = LEGACY_SWAP_NAME_RE.exec(name)
  if (l) return { kind: l[1], slug: null, nonce: l[2], legacy: true }
  return null
}

// Upper bound on entries visited when re-measuring a page dir at load.
const MAX_MEASURE_ENTRIES = 10000

const EXT_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', // served, but script-src 'none' CSP blocks execution
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
}

/** MIME type for a file path by extension; `application/octet-stream` fallback. */
export function mimeForPath(p) {
  const dot = p.lastIndexOf('.')
  const ext = dot >= 0 ? p.slice(dot).toLowerCase() : ''
  return EXT_MIME[ext] || 'application/octet-stream'
}

/**
 * Schema check gating destructive recovery: `pages` is a plain (non-array)
 * object, every key is a valid slug, and every value is a plain object with a
 * finite numeric `bytes` (publish has written `bytes` since the first version).
 */
function manifestPagesAreSane(pages) {
  if (!pages || typeof pages !== 'object' || Array.isArray(pages)) return false
  for (const slug of Object.keys(pages)) {
    if (!isValidSlug(slug)) return false
    const v = pages[slug]
    if (!v || typeof v !== 'object' || Array.isArray(v) || !Number.isFinite(v.bytes)) return false
  }
  return true
}

export class PagesStore {
  /**
   * @param {object} opts
   * @param {string} opts.pagesDir          root dir for published pages (e.g. ~/.chroxy/pages)
   * @param {number} [opts.maxPageBytes]     per-page size cap
   * @param {number} [opts.maxTotalBytes]    total-across-pages size cap
   */
  constructor({ pagesDir, maxPageBytes = DEFAULT_MAX_PAGE_BYTES, maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES } = {}) {
    if (!pagesDir) throw new Error('PagesStore requires a pagesDir')
    this._pagesDir = resolve(pagesDir)
    this._maxPageBytes = maxPageBytes
    this._maxTotalBytes = maxTotalBytes
    this._manifestPath = join(this._pagesDir, 'index.json')
    this._manifest = this._loadManifest()
    // The store assumes one writer per pages dir. Recovery acts only on swap
    // dirs, which exist only during a replace or after a crash; a second process
    // overlapping a live replace is a narrow, unsupported window.
    this._recoverInterruptedReplaces()
  }

  /** lstat that never throws and never follows a symlink: stat or null. */
  _lstat(path) {
    try { return lstatSync(path) } catch { return null }
  }

  /** Sum of regular-file sizes under `dir` (symlinks not followed), or null if unbounded/unreadable. */
  _measureDir(dir) {
    let total = 0
    let visited = 0
    const walk = (d) => {
      for (const ent of readdirSync(d, { withFileTypes: true })) {
        if (++visited > MAX_MEASURE_ENTRIES) throw new Error('too many entries')
        const p = join(d, ent.name)
        if (ent.isDirectory()) walk(p)
        else if (ent.isFile()) total += lstatSync(p).size
      }
    }
    try { walk(dir) } catch { return null }
    return total
  }

  /**
   * #9577 — put the pages dir back in a consistent state after a `replace` that
   * was interrupted by a crash, and sweep stray swap dirs. Synchronous, run once
   * from the constructor, and best-effort: it never throws, and a step that
   * fails leaves the disk as it was for that entry. The rule throughout: when it
   * cannot be sure, it keeps the data and warns; it never guesses destructively.
   *
   * The manifest is the commit point: a replace is committed once its manifest
   * save succeeded. The swap is live → .old-<slug>-<nonce>, .staging-<slug>-<nonce>
   * → live, save manifest, remove .old. A crash leaves one of:
   *  (a) between the renames: manifest lists the slug, live dir is missing, an
   *      .old holds the previous page. Nothing newer was ever served, so rename
   *      the .old back. Only when there is exactly ONE candidate: with several, an
   *      earlier cleanup may have half-removed one (which changes its mtime), so
   *      no mtime can say which is whole. Restore none, keep all, warn.
   *  (b) after the second rename, before the manifest save: the live dir holds
   *      the NEW content and is already being served; the replace was requested
   *      and nothing reverted it, so keep the live dir, drop the .old, and
   *      refresh the entry's bytes from disk so the total cap stays honest.
   *      The title was never saved, so it stays as it was.
   *  (c) after the manifest save, the .old removal failed or never ran: on disk
   *      identical to (b), and also resolved by keeping the live dir. The
   *      re-measured bytes already equal the manifest's, so (c) rewrites bytes
   *      only when they differ.
   * The live dir in (b)/(c) is trusted only if it is "usable": the entry file is
   * a regular file with size above 0 (a non-empty entry file also implies a
   * positive total). A power loss can keep the rename yet lose the contents,
   * leaving .old as the only good copy; then nothing is touched for that slug.
   * bytes are reconciled from disk, with ONE manifest save, for (i) a slug
   * restored in (a), (ii) a slug with a swap dir of its own, and (iii) every
   * listed slug when ANY legacy swap dir exists (a crash under #9576's code left
   * new content plus a legacy .old-<nonce> and the slug cannot be known). If a
   * measurement or the save fails, that slug's .old dirs are kept, and so is every
   * legacy .old when (iii) applied.
   * Never touched: a dir whose name passes isValidSlug, index.json, unknown names,
   * and any symlink (lstat). Every .staging dir (slugged or legacy) is swept: it
   * is never committed content. A legacy .old-<nonce> may be the only copy of a
   * page whose slug cannot be known, so it is swept only when every listed slug
   * has a usable live dir and (iii) succeeded. When the manifest could not be
   * read (or fails the schema check) no .old dir is removed at all.
   * Logs show a slug as its first 6 characters only (a slug is the page's access
   * capability and logs are shared) and never print a full swap-dir name.
   */
  _recoverInterruptedReplaces() {
    try {
      let names
      try { names = readdirSync(this._pagesDir) } catch { return }
      const short = (slug) => `${String(slug).slice(0, 6)}…`
      const label = (it) => `${it.slug ? '' : 'legacy '}.${it.kind} dir${it.slug ? ` for page ${short(it.slug)}` : ''}`
      const olds = new Map() // slug → [{ path, kind, slug, name }]
      const legacyOlds = []
      const stagings = []
      let legacyAny = false
      for (const name of names) {
        const parsed = parseSwapDirName(name)
        if (!parsed) continue
        const path = join(this._pagesDir, name)
        const st = this._lstat(path)
        if (!st || !st.isDirectory()) continue // symlink / file: leave alone
        const item = { path, name, kind: parsed.kind, slug: parsed.slug }
        if (!parsed.slug) legacyAny = true
        if (parsed.kind === 'staging') stagings.push(item)
        else if (parsed.slug) {
          if (!olds.has(parsed.slug)) olds.set(parsed.slug, [])
          olds.get(parsed.slug).push(item)
        } else legacyOlds.push(item)
      }

      const remove = (item, why) => {
        try {
          rmSync(item.path, { recursive: true, force: true })
          log.info(`${why}: removed ${label(item)}`)
        } catch (err) {
          log.warn(`${why}: could not remove ${label(item)}: ${err?.code || 'error'}`)
        }
      }

      const keptSlugs = new Set() // slugs whose .old dirs must survive
      let legacyOk = true
      let allUsable = true

      if (this._manifestFromDisk) {
        const pages = this._manifest.pages
        const listed = Object.keys(pages).filter(isValidSlug)
        const measure = new Set()

        for (const slug of listed) {
          const group = olds.get(slug)
          if (!group) continue
          if (this._lstat(join(this._pagesDir, slug))) continue
          // (a) live dir missing
          if (group.length !== 1) {
            log.warn(`page ${short(slug)}: ${group.length} .old dirs and no live dir, restoring none and keeping all`)
            keptSlugs.add(slug)
            continue
          }
          try {
            renameSync(group[0].path, join(this._pagesDir, slug))
            olds.delete(slug)
            measure.add(slug)
            log.info(`recovered page ${short(slug)}: restored its .old dir`)
          } catch (err) {
            log.warn(`could not restore ${label(group[0])}: ${err?.code || 'error'}`)
            keptSlugs.add(slug)
          }
        }
        for (const slug of listed) {
          if (olds.has(slug) || stagings.some((t) => t.slug === slug)) measure.add(slug)
          if (legacyAny) measure.add(slug)
        }

        // Classify and measure every listed slug that has a live dir.
        const measured = new Map() // slug → bytes (usable only)
        for (const slug of listed) {
          const livePath = join(this._pagesDir, slug)
          const liveSt = this._lstat(livePath)
          if (!liveSt || !liveSt.isDirectory()) {
            allUsable = false
            if (liveSt && olds.has(slug)) keptSlugs.add(slug) // file/symlink at the slug
            continue
          }
          if (!measure.has(slug)) {
            // Untouched slug: only matters for gating the legacy sweep.
            continue
          }
          const rel = this._safeRelPath(pages[slug].entry || DEFAULT_ENTRY)
          const entrySt = rel ? this._lstat(join(livePath, rel)) : null
          const total = this._measureDir(livePath)
          if (total === null) {
            log.warn(`page ${short(slug)}: could not measure its live dir, keeping its .old dirs`)
            keptSlugs.add(slug)
            allUsable = false
          } else if (!entrySt || !entrySt.isFile() || entrySt.size <= 0) {
            log.warn(`page ${short(slug)}: live dir is not usable (entry file missing, not a regular file or empty), keeping its .old dirs`)
            keptSlugs.add(slug)
            allUsable = false
          } else {
            measured.set(slug, total)
          }
        }

        // ONE manifest save for every bytes change.
        const before = new Map()
        for (const [slug, total] of measured) {
          if (pages[slug].bytes !== total) {
            before.set(slug, pages[slug])
            pages[slug] = { ...pages[slug], bytes: total }
          }
        }
        if (before.size > 0) {
          try {
            this._saveManifest()
            log.info(`recovered bytes for ${before.size} page(s)`)
          } catch (err) {
            for (const [slug, entry] of before) {
              pages[slug] = entry
              keptSlugs.add(slug)
            }
            legacyOk = false
            log.warn(`could not save recovered page sizes: ${err?.code || 'error'}`)
          }
        }
        if (legacyAny && !allUsable) legacyOk = false
        if (!legacyAny) legacyOk = true
      }

      let keptUnreadable = 0
      for (const [slug, group] of olds) {
        for (const g of group) {
          if (!this._manifestFromDisk) { keptUnreadable += 1; continue }
          if (keptSlugs.has(slug)) continue
          remove(g, 'swept stray')
        }
      }
      for (const item of legacyOlds) {
        if (!this._manifestFromDisk) { keptUnreadable += 1; continue }
        if (!allUsable || !legacyOk) {
          log.warn(`kept ${label(item)}: it may hold the only copy of a page`)
          continue
        }
        remove(item, 'swept stray')
      }
      for (const item of stagings) remove(item, 'swept stray')
      if (keptUnreadable > 0) {
        log.warn(`kept ${keptUnreadable} .old dir(s): the pages manifest could not be read, so they may hold the only copy of a page`)
      }
    } catch (err) {
      try { log.warn(`page replace recovery failed: ${err?.code || 'error'}`) } catch { /* never throw */ }
    }
  }

  /** Per-page byte cap — also used as a serve-side ceiling (defence-in-depth). */
  get maxPageBytes() {
    return this._maxPageBytes
  }

  _loadManifest() {
    // True only when index.json was read, parsed and passed the schema check. Read
    // solely by _recoverInterruptedReplaces: an empty manifest from a failed read
    // is not evidence that nothing needs keeping.
    this._manifestFromDisk = false
    try {
      const raw = JSON.parse(readFileSync(this._manifestPath, 'utf8'))
      if (raw && typeof raw === 'object' && raw.pages && typeof raw.pages === 'object') {
        this._manifestFromDisk = manifestPagesAreSane(raw.pages)
        return { version: MANIFEST_VERSION, pages: raw.pages }
      }
    } catch {
      // missing / malformed → fresh manifest
    }
    return { version: MANIFEST_VERSION, pages: {} }
  }

  _saveManifest() {
    // Per-pid temp suffix avoids a collision if two writers race the rename.
    const tmp = `${this._manifestPath}.${process.pid}.tmp`
    try {
      // 0700 dir / 0600 file: slugs are capability URLs, so the manifest
      // (index.json) and page contents must not be world-readable even under a
      // permissive umask. umask can only clear bits, never add them, so passing
      // the mode guarantees at-most these permissions.
      mkdirSync(this._pagesDir, { recursive: true, mode: 0o700 })
      writeFileSync(tmp, JSON.stringify(this._manifest), { encoding: 'utf8', mode: 0o600 })
      renameSync(tmp, this._manifestPath)
    } catch (err) {
      try { rmSync(tmp, { force: true }) } catch { /* ignore */ }
      throw err
    }
  }

  /**
   * Manifest entry for a slug, or null: an own-property lookup behind
   * isValidSlug, shared by get, remove, resolveFile and replace. `pages` is a
   * plain object, so without hasOwn a slug-shaped inherited name such as
   * `__defineGetter__` would resolve to a prototype member.
   */
  _entry(slug) {
    if (!isValidSlug(slug)) return null
    return Object.hasOwn(this._manifest.pages, slug) ? this._manifest.pages[slug] : null
  }

  /** Mint a fresh, unique, cryptographically-random base64url slug. */
  _mintSlug() {
    for (let i = 0; i < 8; i++) {
      const slug = randomBytes(SLUG_BYTES).toString('base64url')
      if (!this._manifest.pages[slug]) return slug
    }
    // Astronomically unlikely; fail loudly rather than overwrite.
    throw new Error('Failed to mint a unique page slug')
  }

  /** Current total bytes across all published pages. */
  _totalBytes() {
    let total = 0
    for (const slug in this._manifest.pages) total += this._manifest.pages[slug].bytes || 0
    return total
  }

  /**
   * Validate a relative file path supplied by a publisher: a forward-slash
   * relative path with no traversal, drive, or absolute component. Returns the
   * normalized relative path, or null if it would escape the page directory.
   */
  _safeRelPath(relPath) {
    if (typeof relPath !== 'string' || relPath.length === 0) return null
    // Reject backslashes, NUL, leading slash, drive letters up front.
    if (relPath.includes('\0') || relPath.includes('\\')) return null
    if (relPath.startsWith('/') || /^[A-Za-z]:/.test(relPath)) return null
    const normalized = posix.normalize(relPath)
    if (normalized === '.' || normalized.startsWith('..') || normalized.includes('/../') || normalized.endsWith('/..')) {
      return null
    }
    if (normalized.startsWith('/')) return null
    return normalized
  }

  /**
   * Validate a publisher-supplied file list and size it. Shared by publish and
   * replace so the path / count / size / entry rules exist exactly once.
   * Throws plain Errors for client faults. Does NOT apply the total-bytes cap,
   * which differs between a new page and a replacement.
   * @returns {{ prepared: Array<{rel: string, content: Buffer}>, bytes: number }}
   */
  _validateFiles(files) {
    if (!Array.isArray(files) || files.length === 0) {
      throw new Error('publish requires a non-empty files array')
    }
    if (files.length > MAX_FILES_PER_PAGE) {
      throw new Error(`Too many files: ${files.length} exceeds the ${MAX_FILES_PER_PAGE}-file per-page cap`)
    }
    // Normalize + validate every file path, and compute total size.
    const prepared = []
    let bytes = 0
    let hasEntry = false
    for (const f of files) {
      const rel = this._safeRelPath(f?.path)
      if (!rel) throw new Error(`Invalid page file path: ${JSON.stringify(f?.path)}`)
      const content = Buffer.isBuffer(f.content) ? f.content : Buffer.from(String(f.content ?? ''), 'utf8')
      bytes += content.byteLength
      if (rel === DEFAULT_ENTRY) hasEntry = true
      prepared.push({ rel, content })
    }
    if (!hasEntry) throw new Error(`publish requires an "${DEFAULT_ENTRY}" file`)
    if (bytes > this._maxPageBytes) {
      throw new Error(`Page too large: ${bytes} bytes exceeds the ${this._maxPageBytes}-byte per-page cap`)
    }
    return { prepared, bytes }
  }

  /** Write validated files under `dir` (0700 dirs / 0600 files). */
  _writeFiles(dir, prepared) {
    // 0700 dirs / 0600 files — page contents + slugs are sensitive (see
    // _saveManifest). A permissive umask can't widen these.
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    for (const { rel, content } of prepared) {
      const dest = join(dir, rel)
      mkdirSync(resolve(dest, '..'), { recursive: true, mode: 0o700 })
      writeFileSync(dest, content, { mode: 0o600 })
    }
  }

  /**
   * Publish a page from an array of in-memory files.
   * @param {object} opts
   * @param {string} [opts.title]
   * @param {Array<{path: string, content: Buffer|string}>} opts.files — must include `index.html`
   * @returns {{ slug, title, createdAt, bytes, entry }}
   */
  publish({ title = 'Untitled', files } = {}) {
    const { prepared, bytes } = this._validateFiles(files)
    if (this._totalBytes() + bytes > this._maxTotalBytes) {
      throw new Error(`Publishing would exceed the ${this._maxTotalBytes}-byte total pages cap`)
    }

    const slug = this._mintSlug()
    this._writeFiles(join(this._pagesDir, slug), prepared)
    const meta = { slug, title: String(title).slice(0, 200), createdAt: Date.now(), bytes, entry: DEFAULT_ENTRY }
    this._manifest.pages[slug] = meta
    this._saveManifest()
    return meta
  }

  /**
   * Replace a published page's content in place, keeping its slug (and so its
   * share URL). Returns the updated manifest entry, or null when the slug is
   * invalid or unknown (nothing is written). Validation errors are plain Errors
   * and fs faults carry an errno `code`, exactly as in publish().
   *
   * The whole page dir is swapped, not overwritten file by file, so an asset
   * that existed only in the old version stops being served. Everything is
   * validated before the live page is touched; the new files are staged under a
   * dot-prefixed name (never a valid slug, so never servable).
   */
  replace(slug, { title, files } = {}) {
    const old = this._entry(slug)
    if (!old) return null

    const { prepared, bytes } = this._validateFiles(files)
    // The page's new bytes stand in for its old bytes in the total cap.
    if (this._totalBytes() - (old.bytes || 0) + bytes > this._maxTotalBytes) {
      throw new Error(`Replacing would exceed the ${this._maxTotalBytes}-byte total pages cap`)
    }

    const liveDir = join(this._pagesDir, slug)
    const nonce = randomBytes(6).toString('hex')
    const stagingDir = join(this._pagesDir, swapDirName('staging', slug, nonce))
    const asideDir = join(this._pagesDir, swapDirName('old', slug, nonce))

    try {
      this._writeFiles(stagingDir, prepared)
    } catch (err) {
      try { rmSync(stagingDir, { recursive: true, force: true }) } catch { /* best-effort */ }
      throw err
    }

    // Swap: live → aside, staging → live. Roll back the first rename if the
    // second fails so the old page keeps being served.
    try {
      renameSync(liveDir, asideDir)
    } catch (err) {
      try { rmSync(stagingDir, { recursive: true, force: true }) } catch { /* best-effort */ }
      throw err
    }
    try {
      renameSync(stagingDir, liveDir)
    } catch (err) {
      try { renameSync(asideDir, liveDir) } catch { /* nothing more to do */ }
      try { rmSync(stagingDir, { recursive: true, force: true }) } catch { /* best-effort */ }
      throw err
    }

    const meta = {
      ...old,
      // No title supplied: keep the page's current one.
      title: title === undefined ? old.title : String(title).slice(0, 200),
      bytes,
      updatedAt: Date.now(),
    }
    this._manifest.pages[slug] = meta
    try {
      this._saveManifest()
    } catch (err) {
      // Manifest not updated: put the old page back so disk and manifest agree.
      this._manifest.pages[slug] = old
      try {
        renameSync(liveDir, stagingDir)
        renameSync(asideDir, liveDir)
      } catch { /* best-effort */ }
      try { rmSync(stagingDir, { recursive: true, force: true }) } catch { /* best-effort */ }
      throw err
    }
    try { rmSync(asideDir, { recursive: true, force: true }) } catch { /* best-effort */ }
    return meta
  }

  /** Convenience: publish a single self-contained HTML document. */
  publishHtml({ title, html } = {}) {
    return this.publish({ title, files: [{ path: DEFAULT_ENTRY, content: html }] })
  }

  /** Manifest entry for a slug, or null. */
  get(slug) {
    return this._entry(slug)
  }

  /** All published pages, newest first. */
  list() {
    return Object.values(this._manifest.pages).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
  }

  /** Delete a page (revokes its share link). Returns true if it existed. */
  remove(slug) {
    if (!this._entry(slug)) return false
    delete this._manifest.pages[slug]
    this._saveManifest()
    try { rmSync(join(this._pagesDir, slug), { recursive: true, force: true }) } catch { /* best-effort */ }
    return true
  }

  /**
   * Resolve a request for `pages/<slug>/<relPath>` to an absolute, CONTAINED
   * file path. Returns null when the slug is unknown/invalid, the relative path
   * is unsafe, or the resolved real path escapes the page directory (symlink
   * defence). An empty relPath resolves to the page's entry (index.html).
   */
  resolveFile(slug, relPath) {
    const meta = this._entry(slug)
    if (!meta) return null

    const rel = (!relPath || relPath === '' || relPath === '/') ? meta.entry || DEFAULT_ENTRY : this._safeRelPath(relPath)
    if (!rel) return null

    const pageDir = join(this._pagesDir, slug)
    const candidate = resolve(pageDir, rel)
    // Lexical containment: the resolved path must sit under the page dir.
    const pageDirWithSep = resolve(pageDir) + sep
    if (candidate !== resolve(pageDir) && !candidate.startsWith(pageDirWithSep)) return null
    if (!existsSync(candidate)) return null
    // Symlink defence: the REAL path must also stay contained.
    let real
    try { real = realpathSync(candidate) } catch { return null }
    const realDir = (() => { try { return realpathSync(pageDir) } catch { return resolve(pageDir) } })()
    if (real !== realDir && !real.startsWith(realDir + sep)) return null
    return real
  }
}
