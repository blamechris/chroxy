import { spawnSync, spawn } from 'node:child_process'
import { existsSync, realpathSync, mkdtempSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { satisfiesNodeRange } from './node-runtime-range.js'
import { isEntryPoint } from './utils/is-entry-point.js'

const OUTPUT_LIMIT = 64 * 1024
export function keeperScriptFor(chroxyBin) {
  return join(dirname(realpathSync(chroxyBin)), 'state-keeper.js')
}

// The keeper must run without inherited code or process-control switches.
export function keeperNodeArgs(args, words = args) {
  const kept = []
  for (let i = 0; i < args.length; i++) {
    const word = words[i].replaceAll('_', '-')
    if (/^--(?:require|import|loader|experimental-loader|eval|print|input-type)(?:=|$)/.test(word) || /^-[rep]/.test(word)) {
      if (/^(?:--require|--import|--loader|--experimental-loader|--eval|--print|--input-type|-[rep]|-pe)$/.test(word)) i++
      continue
    }
    if (/^--(?:inspect|debug)(?:-|=|$)/.test(word)) {
      if (/^--(?:inspect-port|inspect-publish-uid|debug-port)$/.test(word) && words[i + 1] && !words[i + 1].startsWith('-')) i++
      continue
    }
    if (/^--(?:watch|test)(?:-|=|$)/.test(word)) {
      if (/^--(?:watch-path|watch-kill-signal|test-(?:concurrency|timeout|name-pattern|skip-pattern|reporter|reporter-destination|shard|isolation|coverage-(?:branches|functions|lines|include|exclude)))$/.test(word) && words[i + 1] && !words[i + 1].startsWith('-')) i++
      continue
    }
    if (/^--env-file(?:-if-exists)?(?:=|$)/.test(word)) {
      if (!word.includes('=')) i++
      continue
    }
    kept.push(args[i])
  }
  return kept
}

export function keeperNodeOptions(options) {
  // Preserve each original token's quoting and escapes for Node's parser.
  const tokens = options?.match(/(?:[^\s"\\]|\\.|"(?:[^"\\]|\\.)*")+/g)
  return tokens ? keeperNodeArgs(tokens, tokens.map(token => token.replace(/\\(.)|"/g, (_, escaped) => escaped || ''))).join(' ') : undefined
}

export function cleanEnv(nodeOptions) {
  const env = {}
  for (const key of ['HOME', 'PATH', 'TMPDIR', 'TEMP', 'TMP', 'LD_LIBRARY_PATH', 'DYLD_LIBRARY_PATH', 'DYLD_FALLBACK_LIBRARY_PATH', 'SystemRoot', 'SYSTEMROOT', 'windir', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA']) {
    if (process.env[key]) env[key] = process.env[key]
  }
  if (nodeOptions) env.NODE_OPTIONS = nodeOptions
  return env
}

// The preflight retains the replacement's preloads. Inspectors would pause or
// compete with the running process, so only those switches are omitted.
export function probeNodeArgs(args) {
  const words = args.map(arg => arg.replace(/^"(.*)"$/, '$1'))
  return args.filter((arg, i) => !/^--(?:inspect(?:-brk|-wait|-port)?|debug(?:-brk|-port)?)(?:=|$)/.test(words[i]) && !(i > 0 && /^--(?:inspect|debug)-port$/.test(words[i - 1]) && !arg.startsWith('-')))
}

export function probeNodeOptions(options) {
  const tokens = options?.match(/(?:[^\s"\\]|\\.|"(?:[^"\\]|\\.)*")+/g)
  return tokens ? probeNodeArgs(tokens).join(' ') : undefined
}

export function keeperArgs(nodeArgs, keeper, modeArgs) {
  return ['--disable-warning=ExperimentalWarning', ...keeperNodeArgs(nodeArgs), keeper, ...modeArgs]
}

export function probeArgs(nodeArgs, keeper, dir, modeArgs = ['--probe', '--dir', dir]) {
  // Warning switches must precede a preserved end-of-options delimiter.
  return ['--disable-warning=ExperimentalWarning', ...probeNodeArgs(nodeArgs), keeper, ...modeArgs]
}

function spawnOptions(timeout, nodeOptions) {
  return { env: cleanEnv(nodeOptions), timeout, killSignal: 'SIGKILL', maxBuffer: OUTPUT_LIMIT, windowsHide: true, encoding: 'utf8' }
}

function failureCode(result) {
  const code = result.error?.code
  if (code === 'ENOENT') return 'not-found'
  if (code === 'EACCES' || code === 'EPERM') return 'not-executable'
  if (code === 'ETIMEDOUT' || result.timedOut) return 'timeout'
  if (code === 'ENOBUFS' || result.overflow) return 'bad-output'
  return result.error || result.signal ? 'unexpected' : null
}

function versionReport(exe, result) {
  const code = failureCode(result)
  const text = String(result.stdout || '').trim()
  const version = /^v?\d+\.\d+\.\d+$/.test(text) ? text : null
  if (code || result.status !== 0) {
    return { ok: false, code: code || 'not-executable', exe, version: null, detail: '', stage: 'version', timeoutMs: 5000 }
  }
  return { ok: satisfiesNodeRange(version), code: satisfiesNodeRange(version) ? 'ok' : 'unsupported-version', exe, version, detail: '', stage: 'version', timeoutMs: 5000 }
}

export function probeNodeVersionSync({ exe, spawnSync: run = spawnSync }) {
  let result
  try { result = run(exe, ['--version'], spawnOptions(5000)) } catch (error) { result = { error } }
  return versionReport(exe, result)
}

function probeReport(base, result) {
  const failed = failureCode(result)
  if (failed) return { ...base, ok: false, code: failed, detail: '' }
  let output
  try {
    const text = String(result.stdout || '')
    if (Buffer.byteLength(text) > OUTPUT_LIMIT) throw new Error('Oversized output')
    const frames = text.split(/\r?\n/).filter(line => /"probe"\s*:/.test(line))
    if (frames.length !== 1) throw new Error('Expected one probe frame')
    output = JSON.parse(frames[0])
    if (!output || output.probe !== 1 || typeof output.ok !== 'boolean') throw new Error('Invalid probe result')
  } catch {
    return { ...base, ok: false, code: 'bad-output', detail: '' }
  }
  if (result.status === 0 && output.ok === true) {
    return { ...base, ...output, exe: base.exe, ok: true, code: 'ok' }
  }
  if (output.ok !== false) return { ...base, ok: false, code: 'bad-output' }
  const code = { 1: 'unexpected', 2: 'usage', 3: 'sqlite-unavailable', 4: 'lock-failed', 5: 'write-failed' }[result.status]
  return { ...base, ok: false, code: code || 'bad-output', detail: typeof output.detail === 'string' ? output.detail : '' }
}

function missingScript(exe, keeper) {
  return { ok: false, code: 'probe-script-missing', exe, keeper, version: null, detail: '' }
}

export function probeRuntimeSync({ exe, keeper, nodeArgs = [], nodeOptions, spawnSync: run = spawnSync }) {
  if (!keeper || !existsSync(keeper)) return missingScript(exe, keeper)
  const base = { ...probeNodeVersionSync({ exe, spawnSync: run }), keeper }
  if (!base.ok) return base
  let dir
  try {
    dir = mkdtempSync(join(tmpdir(), 'chroxy-runtime-'))
    let result
    try {
      result = run(exe, probeArgs(nodeArgs, keeper, dir), spawnOptions(15000, probeNodeOptions(nodeOptions)))
    } catch (error) { result = { error } }
    return probeReport({ ...base, stage: 'probe', timeoutMs: 15000 }, result)
  } catch (error) {
    return { ...base, ok: false, code: 'write-failed', detail: error.message }
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
}

function runAsync(exe, args, timeout, start, nodeOptions, signal) {
  return new Promise((done) => {
    let child
    const { timeout: _timeout, ...options } = spawnOptions(timeout, nodeOptions)
    try { child = start(exe, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] }) } catch (error) {
      done({ error })
      return
    }
    const result = { stdout: '', stderr: '', status: null }
    let size = 0
    const stop = () => {
      child.kill('SIGKILL')
      // Descendants must not keep our pipes open after the interpreter exits.
      child.stdout.destroy()
      child.stderr.destroy()
    }
    const abort = () => { result.error = { code: 'ABORT_ERR' }; stop() }
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
    const timer = setTimeout(() => {
      result.timedOut = true
      stop()
    }, timeout)
    const collect = (key) => (chunk) => {
      if (result.overflow) return
      size += Buffer.byteLength(chunk)
      if (size > OUTPUT_LIMIT) {
        result.overflow = true
        stop()
      } else result[key] += chunk.toString()
    }
    child.stdout.on('data', collect('stdout'))
    child.stderr.on('data', collect('stderr'))
    child.on('error', (error) => { result.error = error })
    child.on('close', (status, exitSignal) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      done({ ...result, status, signal: exitSignal })
    })
  })
}

export async function probeRuntime({ exe, keeper, spawn: start = spawn, nodeOptions, nodeArgs = [], signal }) {
  if (!keeper || !existsSync(keeper)) return missingScript(exe, keeper)
  const base = { ...versionReport(exe, await runAsync(exe, ['--version'], 5000, start, undefined, signal)), keeper }
  if (!base.ok) return base
  let dir
  try {
    dir = mkdtempSync(join(tmpdir(), 'chroxy-runtime-'))
    return probeReport({ ...base, stage: 'probe', timeoutMs: 15000 }, await runAsync(exe, probeArgs(nodeArgs, keeper, dir), 15000, start, probeNodeOptions(nodeOptions), signal))
  } catch (error) {
    return { ...base, ok: false, code: 'write-failed', detail: error.message }
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
}

export function formatRuntimeRefusal(report, site) {
  const reasons = {
    'unsupported-version': 'Use Node.js 22.13 or later in the 22 line, or 23.4 or later.',
    'sqlite-unavailable': 'The built-in node:sqlite module could not load. Remove options that disable SQLite or use a Node.js build with SQLite.',
    'lock-failed': 'The SQLite lock check failed in a temporary folder. Check that the temporary filesystem supports exclusive SQLite locks.',
    'write-failed': 'The temporary-file check failed. Check temporary-folder permissions and free space.',
    timeout: `The ${report.stage === 'version' ? 'version' : 'runtime'} check did not finish within ${(report.timeoutMs || 15000) / 1000} seconds. Check the executable and startup preloads.`,
    'not-found': 'The Node.js executable is missing. Select an existing Node.js executable.',
    'not-executable': 'Node.js could not start. Check executable permissions, Node flags and startup preloads.',
    'probe-script-missing': 'This Chroxy tree is missing state-keeper.js. Restore the complete installation in this tree.',
    'wrapper-unreadable': 'The service wrapper could not be read. Check its path and read permissions.',
    'wrapper-unparseable': 'The service wrapper has no literal Node.js launch. Use a literal, absolute Node.js executable path.',
    'service-unresolved': 'The service launch could not be resolved. Check its program and arguments.',
    'bad-output': 'The runtime check returned an invalid probe result. Check startup preloads and restore the check script in this tree.',
  }
  const subject = report.exe ? `Node.js at ${report.exe} (${report.version || 'version unknown'})` : `the configured service launch${report.wrapper ? ` at ${report.wrapper}` : report.tree ? ` in ${report.tree}` : ''}`
  const repair = site === 'service'
    ? ' If reinstalling, run chroxy service install --force from the intended tree.'
    : site === 'deploy' ? ' The next deploy tick will retry.'
      : site === 'preview' && ['not-found', 'not-executable', 'unsupported-version'].includes(report.code)
        ? ' Select that Node.js directory with PREVIEW_DAEMON_NODE_DIR.' : ''
  const running = ['service', 'deploy', 'supervisor', 'preview'].includes(site) ? ' This attempt stopped no running Chroxy server.' : ''
  return `Chroxy cannot validate ${subject}. ${reasons[report.code] || 'The runtime check failed. Check Node flags and startup preloads.'}${report.keeper ? ` Check script: ${report.keeper}.` : ''}${repair}${running}`
}

export class RuntimeRefusedError extends Error {
  constructor(report, site) {
    super(formatRuntimeRefusal(report, site))
    this.name = 'RuntimeRefusedError'
    this.report = report
  }
}

if (isEntryPoint(import.meta.url)) {
  const args = process.argv.slice(2)
  const values = {}
  let valid = args.length === 6
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i]
    if (!['--exe', '--keeper', '--cli', '--site'].includes(key) || !args[i + 1] || values[key]) valid = false
    values[key] = args[i + 1]
  }
  let keeper = values['--keeper']
  try { if (values['--cli']) keeper = keeperScriptFor(values['--cli']) } catch {}
  const report = valid ? probeRuntimeSync({ exe: values['--exe'], keeper }) : { ok: false, code: 'usage', exe: values['--exe'] || 'unknown' }
  if (!report.ok) process.stderr.write(formatRuntimeRefusal(report, values['--site']) + '\n')
  process.exitCode = report.ok ? 0 : 1
}
