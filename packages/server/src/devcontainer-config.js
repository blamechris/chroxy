/**
 * DevContainer config helpers (#5024, #5077).
 *
 * Shared helpers used by BOTH the per-session DockerByokSession path
 * and the persistent EnvironmentManager.create() path to parse and
 * validate `.devcontainer/devcontainer.json`. Single source of truth
 * for devcontainer field handling — touch one place, not two.
 *
 * Exports:
 *   - `parseDevContainer(cwd, { logger })` — read + parse + filter
 *     unsupported fields. Returns `{}` when no file is present.
 *   - `validateMounts(mounts, cwd, { logger })` — rebuild bind mounts
 *     with existing canonical sources contained by the canonical cwd.
 *   - `sanitizeContainerEnv(containerEnv, { logger })` — drop keys
 *     that don't match POSIX env-var name rules.
 *   - `extractMountSource(mount)` — pull the source path out of a
 *     short-form (`source:target`) or long-form
 *     (`source=...,target=...`) mount string. Handles Windows
 *     drive-letter colons.
 *
 * The `logger` arg is optional — when omitted, a no-op logger is
 * used. Tests do not need to thread a logger through every call.
 */

import fs, { realpathSync } from 'fs'
import { dirname, join, resolve, sep } from 'path'
import { homedir } from 'os'

const VALID_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const MAX_CONFIG_BYTES = 1024 * 1024

const NOOP_LOG = { info: () => {}, warn: () => {}, error: () => {} }

/**
 * Parse a `.devcontainer/devcontainer.json` (or `.devcontainer.json`
 * sidecar) from the given cwd.
 */
export function parseDevContainer(cwd, { logger = NOOP_LOG, _fs = fs, _platform = process.platform } = {}) {
  const candidates = [
    join(cwd, '.devcontainer', 'devcontainer.json'),
    join(cwd, '.devcontainer.json'),
  ]
  let filePath
  for (const candidate of candidates) {
    if (_fs.existsSync(candidate)) { filePath = candidate; break }
  }
  if (!filePath) {
    logger.info('No devcontainer.json found, using defaults')
    return {}
  }
  let canonicalFilePath
  let pathFd
  let fd
  let raw
  const notContained = () => {
    logger.warn(`devcontainer.json ${filePath} resolves outside the project dir (ignored)`)
    return {}
  }
  const unconfirmed = () => {
    logger.warn(`devcontainer.json ${filePath} could not confirm location (ignored)`)
    return {}
  }
  try {
    const projectRoot = _fs.realpathSync(cwd)
    const prefix = projectRoot.endsWith(sep) ? projectRoot : projectRoot + sep
    canonicalFilePath = _fs.realpathSync(filePath)
    if (!canonicalFilePath.startsWith(prefix)) return notContained()
    const before = _fs.statSync(canonicalFilePath)
    if (!before.isFile()) {
      logger.warn(`devcontainer.json ${filePath} is not a regular file (ignored)`)
      return {}
    }
    const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0, O_PATH = 0o10000000 } = _fs.constants
    // Linux checks the object without opening devices or FIFOs for reading.
    // Other platforms retain the nonblocking, no-follow read path.
    if (_platform === 'linux') pathFd = _fs.openSync(canonicalFilePath, O_PATH | O_NOFOLLOW | O_NONBLOCK)
    else fd = _fs.openSync(canonicalFilePath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
    const opened = _fs.fstatSync(pathFd ?? fd)
    if (!opened.isFile()) {
      logger.warn(`devcontainer.json ${filePath} is not a regular file (ignored)`)
      return {}
    }
    const checkedPath = _fs.realpathSync(filePath)
    if (!checkedPath.startsWith(prefix)) return notContained()
    if (checkedPath !== canonicalFilePath) return unconfirmed()
    const checked = _fs.statSync(checkedPath)
    if (before.dev !== opened.dev || before.ino !== opened.ino
      || checked.dev !== opened.dev || checked.ino !== opened.ino) return unconfirmed()
    if (_platform === 'linux') {
      const descriptorPath = '/proc/self/fd/' + pathFd
      let kernelPath
      try { kernelPath = _fs.readlinkSync(descriptorPath) }
      catch { return unconfirmed() }
      if (kernelPath.endsWith(' (deleted)')) return unconfirmed()
      if (!kernelPath.startsWith(prefix)) return notContained()
      if (kernelPath !== canonicalFilePath) return unconfirmed()
      fd = _fs.openSync(descriptorPath, O_RDONLY | O_NONBLOCK)
      const readable = _fs.fstatSync(fd)
      if (readable.dev !== opened.dev || readable.ino !== opened.ino) return unconfirmed()
    }
    // On macOS/non-Linux, path checks are not atomic:
    // the opened object's location is confirmed by separate path lookups.
    if (opened.size > MAX_CONFIG_BYTES) {
      logger.warn(`devcontainer.json ${filePath} exceeds the ${MAX_CONFIG_BYTES} byte limit (ignored)`)
      return {}
    }
    // Reading the descriptor keeps the contents tied to the checked object.
    // Bound allocation and reads to the captured size, even if the file grows.
    const buffer = Buffer.alloc(opened.size)
    let bytes = 0
    while (bytes < buffer.length) {
      const count = _fs.readSync(fd, buffer, bytes, buffer.length - bytes, null)
      if (count === 0) break
      bytes += count
    }
    try { raw = JSON.parse(buffer.toString('utf-8', 0, bytes)) }
    catch { logger.warn(`Failed to parse ${canonicalFilePath}`); return {} }
  } catch {
    logger.warn(`Failed to read ${filePath}`)
    return {}
  } finally {
    try { if (fd !== undefined) _fs.closeSync(fd) }
    finally { if (pathFd !== undefined) _fs.closeSync(pathFd) }
  }

  logger.info(`Parsed devcontainer.json from ${filePath}`)

  const SUPPORTED_FIELDS = new Set([
    'image', 'forwardPorts', 'containerEnv', 'mounts',
    'remoteUser', 'postCreateCommand',
    // #5078 — build-from-Dockerfile and compose-from-devcontainer.
    'build', 'dockerFile', 'dockerComposeFile', 'service',
  ])
  for (const key of Object.keys(raw)) {
    if (!SUPPORTED_FIELDS.has(key)) {
      logger.warn(`devcontainer.json: unsupported field "${key}" (ignored)`)
    }
  }

  const config = {}
  // `dir` is the directory the devcontainer.json lives in — `build.context`
  // and `dockerComposeFile` are resolved relative to THIS directory (the
  // devcontainer spec), not the session cwd. Surfaced so the consuming
  // session can compute the docker-build context / compose-file path
  // without re-deriving the file location.
  config.dir = dirname(filePath)
  if (typeof raw.image === 'string') {
    if (raw.image && !raw.image.startsWith('-') && !/[\s\p{Cc}]/u.test(raw.image)) config.image = raw.image
    else logger.warn('devcontainer.json image rejected (requires a non-empty reference without a leading dash, whitespace or control characters)')
  }
  if (typeof raw.remoteUser === 'string' && raw.remoteUser.trim()) config.remoteUser = raw.remoteUser.trim()
  if (typeof raw.postCreateCommand === 'string' && raw.postCreateCommand.trim()) config.postCreateCommand = raw.postCreateCommand.trim()
  if (raw.containerEnv && typeof raw.containerEnv === 'object' && !Array.isArray(raw.containerEnv)) config.containerEnv = raw.containerEnv
  if (Array.isArray(raw.forwardPorts)) config.forwardPorts = raw.forwardPorts.filter(p => typeof p === 'number' || typeof p === 'string')
  if (Array.isArray(raw.mounts)) config.mounts = raw.mounts.filter(m => typeof m === 'string')
  // #5078 — `service` is the official devcontainer spec name for the
  // primary compose service (used with `dockerComposeFile`). Kept as a
  // trimmed string so the session can pick the right service container.
  if (typeof raw.service === 'string' && raw.service.trim()) config.service = raw.service.trim()
  // #5078 — `dockerComposeFile` is a string or array of compose-file
  // paths relative to the devcontainer.json dir. Normalise to an array of
  // non-empty strings; drop the field entirely if nothing usable remains.
  const composeFiles = parseDockerComposeFile(raw.dockerComposeFile, { logger })
  if (composeFiles) config.dockerComposeFile = composeFiles
  // #5078 — `build` (object) and `dockerFile` (legacy string) both
  // declare a Dockerfile-driven image. Normalise to a single `build`
  // shape: { dockerfile, context, args, target }. The legacy `dockerFile`
  // string is sugar for `{ build: { dockerfile: <string> } }`. An explicit
  // `build` object wins when both are present.
  const build = parseBuild(raw.build, raw.dockerFile, { logger })
  if (build) config.build = build
  return config
}

/**
 * #5078 — Normalise `dockerComposeFile` (string | array) into an array of
 * non-empty path strings. Returns undefined when nothing usable remains so
 * the caller can `if (composeFiles)` cleanly.
 */
function parseDockerComposeFile(value, { logger = NOOP_LOG } = {}) {
  if (value == null) return undefined
  const list = Array.isArray(value) ? value : [value]
  const files = list.filter((f) => typeof f === 'string' && f.trim()).map((f) => f.trim())
  if (files.length === 0) {
    if (value !== undefined) logger.warn('devcontainer.json: dockerComposeFile has no usable string paths (ignored)')
    return undefined
  }
  return files
}

/**
 * #5078 — Normalise `build` (object) + legacy `dockerFile` (string) into a
 * single `{ dockerfile, context, args, target }` shape. All fields are
 * optional except that SOME Dockerfile reference must exist. Returns
 * undefined when neither input declares a build.
 *
 * Strictness: `build.args` values must be primitive (string/number/bool) —
 * an object/array value is dropped with a warning, because these are
 * threaded into `docker build --build-arg KEY=VALUE` and a non-scalar
 * value has no safe textual form. `dockerfile` / `context` / `target`
 * must be strings; non-string values are dropped with a warning rather
 * than silently coerced.
 */
function parseBuild(rawBuild, rawDockerFile, { logger = NOOP_LOG } = {}) {
  let dockerfile
  let context
  let target
  let args

  if (rawBuild && typeof rawBuild === 'object' && !Array.isArray(rawBuild)) {
    if (typeof rawBuild.dockerfile === 'string' && rawBuild.dockerfile.trim()) {
      dockerfile = rawBuild.dockerfile.trim()
    }
    if (typeof rawBuild.context === 'string' && rawBuild.context.trim()) {
      context = rawBuild.context.trim()
    }
    if (typeof rawBuild.target === 'string' && rawBuild.target.trim()) {
      target = rawBuild.target.trim()
    }
    if (rawBuild.args && typeof rawBuild.args === 'object' && !Array.isArray(rawBuild.args)) {
      const out = {}
      let has = false
      for (const [key, value] of Object.entries(rawBuild.args)) {
        if (!VALID_ENV_KEY_RE.test(key)) {
          logger.warn(`devcontainer.json: build.args key rejected (invalid characters): ${key}`)
          continue
        }
        if (value == null || typeof value === 'object') {
          logger.warn(`devcontainer.json: build.args["${key}"] rejected (must be a scalar)`)
          continue
        }
        out[key] = String(value)
        has = true
      }
      if (has) args = out
    }
  }

  // Legacy `dockerFile` string is sugar for build.dockerfile. The explicit
  // build object wins when both name a Dockerfile.
  if (!dockerfile && typeof rawDockerFile === 'string' && rawDockerFile.trim()) {
    dockerfile = rawDockerFile.trim()
  }

  // A build with no Dockerfile and no context is meaningless — but the
  // devcontainer spec defaults the Dockerfile to `Dockerfile` relative to
  // the context. Only emit a build when at least one signal is present.
  if (!dockerfile && !context && !target && !args) return undefined

  const build = {}
  // Default the dockerfile to `Dockerfile` (the docker / devcontainer
  // default) when a build object was declared without naming one.
  build.dockerfile = dockerfile || 'Dockerfile'
  if (context) build.context = context
  if (target) build.target = target
  if (args) build.args = args
  return build
}

const MOUNT_KEYS = new Map([
  ['type', 'type'],
  ['source', 'source'], ['src', 'source'],
  ['target', 'target'], ['dst', 'target'], ['destination', 'target'],
  ['readonly', 'readonly'], ['ro', 'readonly'],
  ['consistency', 'consistency'], ['bind-propagation', 'bind-propagation'],
])
const CONSISTENCIES = new Set(['consistent', 'cached', 'delegated'])
const PROPAGATIONS = new Set(['private', 'rprivate', 'shared', 'rshared', 'slave', 'rslave'])

/** Parse one Docker CSV record: quotes enclose whole fields; doubled quotes escape quotes. */
function parseMountCsv(mount) {
  if (/[\r\n\0]/.test(mount)) throw new Error('unparseable CSV record')
  const fields = []
  let index = 0
  while (index < mount.length) {
    let field = ''
    if (mount[index] === '"') {
      index++
      let closed = false
      while (index < mount.length) {
        const char = mount[index++]
        if (char !== '"') field += char
        else if (mount[index] === '"') { field += '"'; index++ }
        else { closed = true; break }
      }
      if (!closed || (index < mount.length && mount[index] !== ',')) {
        throw new Error('unparseable CSV quoting')
      }
    } else {
      const end = mount.indexOf(',', index)
      const next = end === -1 ? mount.length : end
      field = mount.slice(index, next)
      if (field.includes('"')) throw new Error('unparseable CSV quoting')
      index = next
    }
    fields.push(field)
    if (index === mount.length) break
    index++
    if (index === mount.length) throw new Error('empty mount field')
  }
  return fields
}

function isLongFormMount(mount) {
  return mount.startsWith('"') || /^(?:[A-Za-z][A-Za-z-]*=|(?:readonly|ro)(?:,|$))/.test(mount)
}

function parseMount(mount) {
  if (typeof mount !== 'string' || !mount || /[\r\n\0]/.test(mount)) {
    throw new Error('unparseable mount')
  }
  const fields = new Map()
  const add = (key, value) => {
    const canonical = MOUNT_KEYS.get(key)
    if (!canonical) throw new Error(`unsupported mount field: ${key}`)
    if (fields.has(canonical)) throw new Error(`duplicate mount field: ${canonical}`)
    fields.set(canonical, value)
  }
  if (isLongFormMount(mount)) {
    for (const field of parseMountCsv(mount)) {
      const equals = field.indexOf('=')
      const key = equals === -1 ? field : field.slice(0, equals)
      if (equals === -1 && key !== 'readonly' && key !== 'ro') {
        throw new Error('mount field requires a value')
      }
      add(key, equals === -1 ? 'true' : field.slice(equals + 1))
    }
  } else {
    // A drive-letter colon belongs to its path, not to the short-form separator.
    if (/^[A-Za-z]:[\\/]/.test(mount) && mount.indexOf(':', 2) === -1) {
      throw new Error('unparseable short-form mount')
    }
    const match = mount.match(/^((?:[A-Za-z]:[\\/])?[^:]+):((?:[A-Za-z]:[\\/])?[^:]+)(?::([^:]+))?$/)
    if (!match) throw new Error('unparseable short-form mount')
    add('type', 'bind')
    add('source', match[1])
    add('target', match[2])
    if (match[3]) {
      for (const option of match[3].split(',')) {
        if (option === 'ro' || option === 'rw') add('readonly', option === 'ro' ? 'true' : 'false')
        else if (CONSISTENCIES.has(option)) add('consistency', option)
        else if (PROPAGATIONS.has(option)) add('bind-propagation', option)
        else throw new Error(`unsupported short-form option: ${option}`)
      }
    }
  }
  return fields
}

function quoteMountField(field) {
  return /[",]/.test(field) ? `"${field.replaceAll('"', '""')}"` : field
}

/**
 * Return rebuilt bind specifications. Long-form mounts require
 * explicit type=bind: Docker defaults omitted types to volume. Named volumes
 * do not declare a project bind source and are unsupported.
 * Short-form binds retain their format for other backends. Docker callers use
 * longForm=true to request --mount specifications for every accepted input.
 * They also set rootOnly=true: Docker must resolve only the project root,
 * never a child path that can be replaced through the workspace mount.
 * projectRoot is the launcher's captured realpath, shared with its primary bind.
 */
export function validateMounts(mounts, cwd, { logger = NOOP_LOG, longForm = false, rootOnly = false, projectRoot } = {}) {
  if (!Array.isArray(mounts) || mounts.length === 0) return undefined
  let project
  try { project = projectRoot ?? realpathSync(cwd) }
  catch {
    for (const mount of mounts) logger.warn(`devcontainer mount rejected (project dir must exist): ${mount}`)
    return undefined
  }
  const projectPrefix = project.endsWith(sep) ? project : project + sep
  const insideProject = source => source === project || source.startsWith(projectPrefix)
  const allowed = []
  for (const mount of mounts) {
    try {
      const fields = parseMount(mount)
      if (fields.get('type') !== 'bind') throw new Error('explicit type=bind required')
      const source = fields.get('source')
      const target = fields.get('target')
      if (!source) throw new Error('bind source required')
      if (!target || !target.startsWith('/')) throw new Error('absolute target required')
      const expanded = source.startsWith('~/') ? join(homedir(), source.slice(2)) : source
      const resolved = resolve(expanded)
      let canonical
      try { canonical = realpathSync(resolved) }
      catch {
        // Preserve the outside-project report for paths outside either spelling
        // of the project, including absent paths.
        const lexicalProject = resolve(cwd)
        const prefix = lexicalProject.endsWith(sep) ? lexicalProject : lexicalProject + sep
        if (!insideProject(resolved) && resolved !== lexicalProject && !resolved.startsWith(prefix)) {
          throw new Error('outside project dir')
        }
        throw new Error('source must exist')
      }
      if (!insideProject(canonical)) throw new Error('outside project dir')
      if (rootOnly && canonical !== project) throw new Error('source must be the project root')
      if (/[\r\n\0]/.test(canonical)) throw new Error('unparseable canonical source')
      const rebuilt = ['type=bind', `source=${canonical}`, `target=${target}`]
      for (const key of ['readonly', 'consistency', 'bind-propagation']) {
        if (!fields.has(key)) continue
        const value = fields.get(key)
        if (key === 'readonly' && value !== 'true' && value !== 'false') throw new Error('readonly must be true or false')
        if (key === 'consistency' && !CONSISTENCIES.has(value)) throw new Error('unsupported consistency')
        if (key === 'bind-propagation' && !PROPAGATIONS.has(value)) throw new Error('unsupported bind-propagation')
        rebuilt.push(`${key}=${value}`)
      }
      if (!longForm && !isLongFormMount(mount)) {
        // Preserve the short-form contract used by the other environment backends.
        // Canonical paths still have to fit that grammar (apart from a drive colon).
        if (canonical.replace(/^[A-Za-z]:[\\/]/, '').includes(':')) throw new Error('unparseable canonical short-form source')
        const options = []
        if (fields.has('readonly')) options.push(fields.get('readonly') === 'true' ? 'ro' : 'rw')
        for (const key of ['consistency', 'bind-propagation']) {
          if (fields.has(key)) options.push(fields.get(key))
        }
        allowed.push(`${canonical}:${target}${options.length ? ':' + options.join(',') : ''}`)
      } else {
        allowed.push(rebuilt.map(quoteMountField).join(','))
      }
    } catch (err) {
      logger.warn(`devcontainer mount rejected (${err.message}): ${mount}`)
    }
  }
  return allowed.length > 0 ? allowed : undefined
}

/** Extract an unambiguous source from a long-form or short-form mount. */
export function extractMountSource(mount) {
  try { return parseMount(mount).get('source') || null }
  catch { return null }
}

/** Return Docker port mappings for supported numeric forwardPorts entries. */
export function validateForwardPorts(ports, { logger = NOOP_LOG } = {}) {
  const allowed = []
  if (!Array.isArray(ports)) return allowed
  for (const port of ports) {
    if (typeof port === 'number' && Number.isFinite(port) && port > 0 && port < 65536) {
      allowed.push(`${port}:${port}`)
    } else if (typeof port === 'string' && /^\d+(:\d+)?$/.test(port)) {
      allowed.push(port.includes(':') ? port : `${port}:${port}`)
    } else {
      logger.warn(`devcontainer.json forwardPorts entry rejected (invalid): ${port}`)
    }
  }
  return allowed
}

/** Sanitize containerEnv keys. */
export function sanitizeContainerEnv(containerEnv, { logger = NOOP_LOG } = {}) {
  if (!containerEnv || typeof containerEnv !== 'object') return undefined
  const sanitized = Object.create(null)
  let hasKeys = false
  for (const [key, value] of Object.entries(containerEnv)) {
    if (!VALID_ENV_KEY_RE.test(key)) {
      logger.warn(`devcontainer env key rejected (invalid characters): ${key}`)
      continue
    }
    sanitized[key] = value
    hasKeys = true
  }
  return hasKeys ? sanitized : undefined
}
