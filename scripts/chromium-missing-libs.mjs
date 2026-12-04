#!/usr/bin/env node
// chromium-missing-libs.mjs — print the apt packages Playwright's chromium needs
// on THIS runner that are not installed yet, one per line (#9487).
//
// WHY THIS EXISTS. The Dashboard Smoke job used to run
// `npx playwright install --with-deps chromium`. `--with-deps` apt-installs
// Playwright's `tools` list (xvfb plus ~20 MB of font packages) AND its
// `chromium` list (shared libraries) on every run. A slow mirror (27 kB/s,
// twice on 2026-12-04) spent the job's whole 15 minutes inside that apt call and
// the job was cancelled with no verdict. Headless chromium here needs none of
// the fonts or xvfb, and the hosted ubuntu-24.04 image already ships the
// libraries, so the right amount of apt traffic is usually ZERO packages.
//
// WHAT IT DOES. Reads the `chromium` list for this runner's distro out of the
// installed playwright-core's own `nativeDeps.js` (so it follows Playwright
// upgrades instead of a hand-typed list), adds the font-RENDERING libraries
// (libfontconfig*, libfreetype*) from the `tools` list but none of the font
// packages or xvfb, asks dpkg which of those are not installed, and prints
// those. ci.yml installs exactly that output, and runs NO apt command at all
// (not even `apt-get update`, which also hits the mirror) when it is empty.
//
// FAIL CLOSED. "Could not determine the list" must never read as "nothing is
// missing" (docs/false-safety-guards.md: "cannot check this" treated as
// "nothing to check"; #7503's filter that matched nothing). Exit 2, with a
// message on stderr and NOTHING on stdout, when: nativeDeps.js cannot be found
// or loaded, it has no entry for the distro key, the entry's chromium list is
// empty or malformed, the distro key cannot be derived, or dpkg-query cannot be
// run. Exit 0 with only the `OK <N>` line means exactly "the list was read, non-empty,
// and every package on it is installed".
//
// OUTPUT CONTRACT. stdout is the missing package names, one per line, followed
// by a FINAL line exactly `OK <N>` (N = packages checked, at least 1). The
// installer requires that marker: a run that exits 0 without ever running main
// (an entry-point guard that reads false, a truncated process) prints nothing,
// and nothing must not read as "nothing is missing" (#7503's shape).
//
// NAMES. Every required name must match the Debian package-name grammar
// (below) before anything is returned; a name that does not is a
// CannotDetermineError, so nothing starting with `-` or containing whitespace
// can ever reach apt as an option or extra argument.
//
// Usage:
//   node scripts/chromium-missing-libs.mjs
//        [--native-deps <nativeDeps.js>]  default: playwright-core resolved from packages/server
//        [--distro <key>]                 default: <os-release ID><VERSION_ID>-<x64|arm64>
//        [--installed-list <file>]        TEST SEAM: newline list of installed packages, no dpkg
// Exit: 0 ok (stdout = missing packages then `OK <N>`), 2 cannot determine.

import { createRequire } from 'node:module'
import { readFileSync, existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isEntryPoint } from './lib/is-entry-point.mjs'

export class CannotDetermineError extends Error {}

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
// Font RENDERING libraries, taken by NAME PATTERN from Playwright's `tools`
// list. Font packages (fonts-*, xfonts-*, ttf-*) and xvfb never match.
// Debian package names: lowercase alphanumerics, `+`, `.`, `-`, starting with an
// alphanumeric and at least two characters, optionally `:<arch>`.
export const PACKAGE_NAME = /^[a-z0-9][a-z0-9+.-]+(:[a-z0-9-]+)?$/
const RENDER_LIB = /^lib(fontconfig|freetype)/

/** playwright-core's own distro key: `<ID><VERSION_ID>-<x64|arm64>`. */
export function distroKey(osReleaseText, arch) {
  const field = (k) => {
    const m = new RegExp(`^${k}=(.*)$`, 'm').exec(osReleaseText || '')
    return m ? m[1].trim().replace(/^"|"$/g, '') : ''
  }
  const id = field('ID')
  const ver = field('VERSION_ID')
  const a = arch === 'x64' ? 'x64' : arch === 'arm64' ? 'arm64' : ''
  if (!id || !ver || !a) {
    throw new CannotDetermineError(`cannot derive the distro key (ID=${JSON.stringify(id)} VERSION_ID=${JSON.stringify(ver)} arch=${JSON.stringify(arch)})`)
  }
  return `${id}${ver}-${a}`
}

/** The packages to check for `key`, from a loaded `deps` table. Throws, never returns empty. */
export function requiredPackages(deps, key) {
  if (!deps || typeof deps !== 'object') throw new CannotDetermineError('nativeDeps.js exports no `deps` table')
  const entry = deps[key]
  if (!entry || typeof entry !== 'object') {
    throw new CannotDetermineError(`nativeDeps.js has no entry for ${JSON.stringify(key)} (known: ${Object.keys(deps).filter((k) => /-(x64|arm64)$/.test(k)).join(', ')})`)
  }
  const chromium = entry.chromium
  if (!Array.isArray(chromium) || chromium.length === 0 || !chromium.every((p) => typeof p === 'string' && p)) {
    throw new CannotDetermineError(`nativeDeps.js ${JSON.stringify(key)} has an empty or malformed chromium list`)
  }
  const tools = Array.isArray(entry.tools) ? entry.tools : []
  const required = [...new Set([...chromium, ...tools.filter((p) => typeof p === 'string' && RENDER_LIB.test(p))])]
  const bad = required.filter((p) => !PACKAGE_NAME.test(p))
  if (bad.length) {
    throw new CannotDetermineError(`${JSON.stringify(key)} lists package names that are not valid Debian names: ${bad.map((p) => JSON.stringify(p)).join(', ')}`)
  }
  return required
}

/** `isInstalled(pkg) -> boolean` is the seam; it must THROW when it cannot answer. */
export function missingPackages(required, isInstalled) {
  return required.filter((p) => !isInstalled(p))
}

/** dpkg-backed seam. Installed when ANY output line is exactly `installed` (one line per arch); an unrunnable dpkg-query throws. */
export function dpkgIsInstalled(pkg, run = spawnSync) {
  // Newline-terminated: with a foreign architecture enabled dpkg prints one
  // status per installed arch, and without a separator they run together
  // (`installedinstalled`), which would read as missing and cause needless apt.
  const r = run('dpkg-query', ['-W', '-f=${db:Status-Status}\n', pkg], { encoding: 'utf8' })
  if (r.error) throw new CannotDetermineError(`cannot run dpkg-query: ${r.error.message}`)
  // rc 1 with "no packages found" is dpkg's normal answer for an unknown package.
  if (r.status !== 0 && r.status !== 1) throw new CannotDetermineError(`dpkg-query exited ${r.status} for ${pkg}: ${(r.stderr || '').trim()}`)
  return r.status === 0 && (r.stdout || '').split('\n').some((l) => l.trim() === 'installed')
}

function resolveNativeDeps() {
  let pkgJson
  try {
    pkgJson = createRequire(join(REPO_ROOT, 'packages/server/package.json')).resolve('playwright-core/package.json')
  } catch (err) {
    throw new CannotDetermineError(`cannot resolve playwright-core from packages/server (${err.code || err.message}); was npm ci run?`)
  }
  return join(dirname(pkgJson), 'lib/server/registry/nativeDeps.js')
}

function loadDeps(path) {
  if (!existsSync(path)) throw new CannotDetermineError(`nativeDeps.js not found at ${path}`)
  try {
    return createRequire(import.meta.url)(path).deps
  } catch (err) {
    throw new CannotDetermineError(`cannot load ${path}: ${err.message}`)
  }
}

export function run(argv) {
  const opt = (name) => {
    const i = argv.indexOf(name)
    if (i === -1) return undefined
    if (i + 1 >= argv.length) throw new CannotDetermineError(`${name} needs a value`)
    return argv[i + 1]
  }
  const nativeDeps = opt('--native-deps') ?? resolveNativeDeps()
  const key = opt('--distro') ?? distroKey(readOsRelease(), process.arch)
  const required = requiredPackages(loadDeps(nativeDeps), key)
  const listFile = opt('--installed-list')
  let isInstalled
  if (listFile !== undefined) {
    if (!existsSync(listFile)) throw new CannotDetermineError(`--installed-list file not found: ${listFile}`)
    const set = new Set(readFileSync(listFile, 'utf8').split('\n').map((s) => s.trim()).filter(Boolean))
    isInstalled = (p) => set.has(p)
  } else {
    isInstalled = (p) => dpkgIsInstalled(p)
  }
  return { key, required, missing: missingPackages(required, isInstalled) }
}

function readOsRelease() {
  try { return readFileSync('/etc/os-release', 'utf8') } catch { return '' }
}

if (isEntryPoint(import.meta.url)) {
  try {
    const { key, required, missing } = run(process.argv.slice(2))
    process.stderr.write(`chromium-missing-libs: ${key}: ${required.length} required, ${missing.length} missing\n`)
    process.stdout.write([...missing, `OK ${required.length}`].join('\n') + '\n')
    process.exit(0)
  } catch (err) {
    if (!(err instanceof CannotDetermineError)) throw err
    process.stderr.write(`chromium-missing-libs: CANNOT DETERMINE — ${err.message}\n`)
    process.exit(2)
  }
}
