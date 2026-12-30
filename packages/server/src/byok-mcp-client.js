/**
 * MCP client lifecycle for the claude-byok provider (#4077, #6821).
 *
 * Two transports live here behind one interface (state / tools / start() /
 * callTool() / destroy() + the same state/ready/dead events):
 *
 *   - MCPClient       — stdio: owns one MCP server CHILD PROCESS. Handles
 *     spawn, JSON-RPC handshake (initialize → initialized → tools/list), crash
 *     detection with exponential backoff between restart attempts (1s/2s/4s,
 *     #4453), and SIGTERM/SIGKILL grace on destroy.
 *   - MCPRemoteClient — network (#6821): speaks the MCP Streamable HTTP
 *     transport (POST JSON-RPC to a url, honour the Mcp-Session-Id header,
 *     read an SSE-upgraded response when the server streams one) with a
 *     legacy HTTP+SSE fallback for `type: 'sse'` servers. No child process,
 *     so the process-restart model does not apply — a network client makes a
 *     single connect attempt and surfaces a clear status on failure (notably
 *     `oauth-required` on a 401, deferred to #6822).
 *
 * `createMcpClient(config, opts)` picks the transport from the config shape
 * (a `url` selects the remote client) so the fleet stays transport-agnostic.
 *
 * Out of scope (next stages):
 *   - Materializing into Anthropic SDK tools[] (#4078).
 */

import { spawn } from 'node:child_process'
import { lookup } from 'node:dns/promises'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { createLogger } from './logger.js'
import { isBlockedMetadataHost } from './byok-mcp-config.js'
import { CHROXY_SECRET_DENYLIST, stripInheritedChroxySecrets, stripParentClaudeSessionEnv } from './utils/spawn-env.js'
import { prepareSpawn } from './utils/win-spawn.js'
import * as realOAuthFlow from './byok-mcp-oauth.js'
import * as realOAuthStore from './byok-mcp-oauth-store.js'

// #4453: exponential restart backoff. The first restart still fires at ~1s
// after the death (no regression on the existing acceptance test); the
// second waits ~2s after that failure; the third waits ~4s. Total budget
// before DEAD is ~7s, up from the previous fixed 3s. This better matches
// "wedged dependency that needs a moment to recover" failure modes (e.g.
// a transient port conflict that resolves in ~5s would have been blown
// past by the previous 1/1/1 schedule).
//
// The array length is the authoritative max-attempt count — derive
// MAX_RESTART_ATTEMPTS from it so an operator who edits the schedule
// can't accidentally desync the two.
const RESTART_BACKOFF_MS = [1000, 2000, 4000]
const MAX_RESTART_ATTEMPTS = RESTART_BACKOFF_MS.length
const KILL_GRACE_MS = 1000
// #4454: handshake-request timeout. Some MCP servers (sandboxed containers,
// servers that download packages on startup) legitimately take >5s to reply
// to initialize / tools/list. Override per-config via `handshakeTimeoutMs`
// (preferred — sourced from ~/.claude.json → byok-mcp-config) or per-
// MCPClient via `opts.handshakeTimeoutMs` (used by tests). The export
// makes #4078 / future tooling able to read the default without
// re-deriving it. Both export and the override remain on the same
// "absolute upper bound for ONE handshake request" semantics — total
// handshake budget is up to 2× this (initialize + tools/list).
export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 5000
export const DEFAULT_TOOL_CALL_TIMEOUT_MS = 30_000
// Match the MCP SDK's 10 MiB stdio buffer cap. Applies before JSON parsing to
// every call, including handshake listings; not a per-caller attachment limit.
// Equality is accepted: stdio counts raw bytes before LF (including any CR),
// HTTP JSON counts the entire decoded body, and SSE counts raw event fields
// and their line endings (LF/CR/CRLF), excluding the final blank-line terminator.
export const MCP_RESPONSE_MAX_BYTES = 10 * 1024 * 1024

function responseLimitError() {
  return new Error(`MCP response exceeds limit of ${MCP_RESPONSE_MAX_BYTES} bytes`)
}
// #9782: the `reason` of a notifications/cancelled. One sentence that is true
// whenever the caller stops waiting (a Stop, a teardown, a superseded turn).
export const MCP_CANCEL_REASON = 'the request was cancelled'

// #4452: MCP spec version we request on initialize. Bumping this is a
// deliberate change — when MCP releases a new spec date and we adopt it,
// update this constant + verify against the negotiation log-warn output.
// Servers that don't recognise it should still accept the handshake
// (per spec) and reply with their own protocolVersion; the negotiation
// warn surfaces the mismatch without erroring.
export const MCP_PROTOCOL_VERSION = '2024-11-05'

// #4452: clientInfo.version on initialize. Derived from this package's
// package.json so MCP-server-side logs/debugging name a real chroxy
// version instead of the previous '1' placeholder. Synchronous read at
// module load is fine because the file is tiny and never changes
// mid-process.
function readPackageVersion() {
  try {
    const here = dirname(fileURLToPath(import.meta.url))
    const pkgPath = join(here, '..', 'package.json')
    const raw = readFileSync(pkgPath, 'utf8')
    const parsed = JSON.parse(raw)
    if (typeof parsed?.version === 'string' && parsed.version.length > 0) {
      return parsed.version
    }
  } catch {
    // Fall through — never block startup on a missing/unreadable package.json.
  }
  return '0.0.0'
}
export const MCP_CLIENT_VERSION = readPackageVersion()

export const MCP_STATES = Object.freeze({
  IDLE: 'idle',
  STARTING: 'starting',
  READY: 'ready',
  RESTARTING: 'restarting',
  DEAD: 'dead',
  DESTROYED: 'destroyed',
})

export class MCPClient extends EventEmitter {
  constructor(config, opts = {}) {
    super()
    this.name = config.name
    this._config = config
    this._log = opts.log || createLogger('byok-mcp')
    // #4457: optional async gate consulted before EACH start() (not each
    // restart — a trust decision applies to the whole spawn config (#7001),
    // which doesn't change between restart attempts). Returns true →
    // proceed; false → state=DEAD permanently, no child is ever spawned.
    this._trustGate = opts.trustGate || null
    // #4454: per-instance handshake timeout. Precedence (high → low):
    //   1. opts.handshakeTimeoutMs (constructor; tests / fleet pass-through)
    //   2. config.handshakeTimeoutMs (per-MCP-server, sourced from ~/.claude.json)
    //   3. DEFAULT_HANDSHAKE_TIMEOUT_MS module constant
    // Same defensive guard as resultTimeoutMs in byok-session: non-finite
    // / non-positive (NaN, Infinity, 0, -1, '5s') falls through to the next
    // tier because setTimeout coerces those to 0ms and would make every
    // handshake look broken.
    this._handshakeTimeoutMs =
      (Number.isFinite(opts.handshakeTimeoutMs) && opts.handshakeTimeoutMs > 0 && opts.handshakeTimeoutMs) ||
      (Number.isFinite(config?.handshakeTimeoutMs) && config.handshakeTimeoutMs > 0 && config.handshakeTimeoutMs) ||
      DEFAULT_HANDSHAKE_TIMEOUT_MS
    this._state = MCP_STATES.IDLE
    this._tools = []
    // #6823: MCP prompts + resources, populated after tools/list during the
    // handshake but ONLY when the server advertises the matching capability on
    // initialize (`capabilities.prompts` / `capabilities.resources`). Servers
    // that don't implement them never get a `prompts/list` / `resources/list`
    // request, so a tools-only server degrades cleanly with no method-not-found
    // spam. Cleared on child exit alongside `_tools`.
    this._prompts = []
    this._resources = []
    // The `capabilities` object the server returned on initialize. Read to
    // gate the prompts/resources list calls; null until a successful handshake.
    this._serverCapabilities = null
    this._child = null
    this._stdoutBuf = ''
    this._stdoutBytes = 0
    this._stdoutDecoder = new TextDecoder()
    this._nextId = 1
    this._pending = new Map()
    this._restartTimer = null
    this._restartAttempts = 0
    this._destroyed = false
  }

  get state() { return this._state }
  get tools() { return this._tools }
  get prompts() { return this._prompts }
  get resources() { return this._resources }

  async start() {
    if (this._destroyed) throw new Error('MCPClient destroyed')
    if (this._state === MCP_STATES.READY) return
    if (this._state === MCP_STATES.DEAD) return
    // #4457: trust gate fires BEFORE spawn. Deny → permanent DEAD, no child
    // process is ever created. Trust gate throwing is treated as deny so
    // the spawn surface fails closed.
    if (this._trustGate) {
      let allowed
      try {
        allowed = await this._trustGate()
      } catch (err) {
        this._log.warn(`MCP server ${this.name}: trust gate threw: ${err?.message || err}`)
        allowed = false
      }
      // #7906: destroy() can land while the trust gate above was pending. No
      // child exists yet, so a concurrent destroy() already resolved cleanly
      // (see destroy()'s `!child` branch below) and set state=DESTROYED —
      // bail here instead of spawning an untracked child once this suspended
      // start() resumes.
      if (this._destroyed) return
      if (!allowed) {
        this._setState(MCP_STATES.DEAD)
        this.emit('dead')
        return
      }
    }
    this._spawnAndHandshake()
    // Resolve when state stabilises — first READY (handshake success), DEAD
    // (max restart attempts exhausted), or DESTROYED (#7906: destroy() can
    // land while _spawnAndHandshake()'s handshake is in flight — see the
    // _destroyed re-check at the end of _handshake(). That path never
    // reaches READY/DEAD, so without DESTROYED here this promise would hang
    // forever — _onExit() forces DESTROYED once the already-signalled
    // child actually exits, but nothing upstream of it is READY/DEAD).
    // RESTARTING intermediate states are transparent to the caller; what
    // they want is "is this thing usable or not (or gone)", and that's the
    // steady-state answer.
    if (this._state !== MCP_STATES.READY && this._state !== MCP_STATES.DEAD) {
      await new Promise((resolve) => {
        const onState = ({ next }) => {
          if (next === MCP_STATES.READY || next === MCP_STATES.DEAD || next === MCP_STATES.DESTROYED) {
            this.off('state', onState)
            resolve()
          }
        }
        this.on('state', onState)
      })
    }
  }

  /**
   * Build the env for the spawned MCP server child. Inherits the operator's
   * full process env plus any user-configured `_config.env`, then strips the
   * chroxy-owned daemon secrets (#6311) — the full-authority API_TOKEN must
   * never reach an MCP server subprocess, which could read it and seize the
   * daemon. Extracted so the strip is unit-testable without a real spawn.
   *
   * Also strips CHROXY_PORT/CHROXY_HOOK_SECRET (#7360): an MCP server has no
   * legitimate use for the daemon's permission-hook secret — it is not a
   * hook-consuming child — so any value present here is necessarily
   * AMBIENTLY inherited (e.g. this daemon was itself launched from inside
   * another chroxy session) rather than something this client set itself.
   *
   * @returns {Record<string, string>}
   */
  _buildChildEnv() {
    const env = { ...process.env, ...this._config.env }
    for (const key of CHROXY_SECRET_DENYLIST) {
      delete env[key]
    }
    stripInheritedChroxySecrets(env)
    stripParentClaudeSessionEnv(env) // #8262
    return env
  }

  _spawnAndHandshake() {
    this._setState(MCP_STATES.STARTING)
    let child
    try {
      // #6504 — route a user-configured .cmd/.bat MCP command through cmd.exe on
      // Windows (Node 24 rejects spawning a .cmd shim directly with EINVAL, e.g.
      // an npx-style shim). prepareSpawn is a no-op for .exe/POSIX, so non-Windows
      // behaviour is unchanged; its cross-spawn escaping passes the user-supplied
      // args verbatim through cmd.exe (round-tripped in win-spawn.test.js).
      const spawnSpec = prepareSpawn(this._config.command, this._config.args)
      child = spawn(spawnSpec.command, spawnSpec.args, {
        env: this._buildChildEnv(),
        stdio: ['pipe', 'pipe', 'pipe'],
        ...spawnSpec.options,
      })
    } catch (err) {
      this._log.warn(`MCP server ${this.name}: spawn threw: ${err?.message || err}`)
      this._onExit(null, null)
      return
    }
    this._child = child
    child.on('error', (err) => {
      this._log.warn(`MCP server ${this.name}: child error: ${err?.message || err}`)
    })
    // #7906: a write can race the child's actual death — SIGTERM is sent,
    // but stdin.writable can still read true for a brief window before the
    // OS pipe is fully torn down (destroy() racing _notify()'s handshake
    // write is one real path here: initialize resolves late, _notify()
    // fires immediately after, right as the killed child is exiting). A
    // stream write failure (EPIPE) is reported asynchronously as an
    // 'error' event, not a catchable exception at the write() call site —
    // with no listener, Node treats it as unhandled and CRASHES THE WHOLE
    // PROCESS. _request()'s write passes a callback (which absorbs a
    // reported error) but _notify()'s does not, so this listener is the
    // one guard that covers every stdin write regardless of call site.
    child.stdin.on('error', (err) => {
      this._log.debug(`MCP server ${this.name}: stdin write error: ${err?.message || err}`)
    })
    child.stderr.on('data', (chunk) => {
      this._log.debug(`MCP server ${this.name} stderr: ${chunk.toString().trimEnd()}`)
    })
    child.stdout.on('data', (chunk) => this._onStdoutChunk(chunk))
    child.on('exit', (code, signal) => this._onExit(code, signal))

    this._handshake().catch((err) => {
      this._log.warn(`MCP server ${this.name}: handshake failed: ${err?.message || err}`)
      this._killChild()
    })
  }

  async _handshake() {
    const initResult = await this._request('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'chroxy-byok', version: MCP_CLIENT_VERSION },
    }, this._handshakeTimeoutMs)
    if (!initResult || typeof initResult !== 'object') {
      throw new Error('initialize returned non-object result')
    }
    // #4452: negotiation log-warn. If the server replies with a different
    // protocolVersion than we requested, log it once so a future spec
    // mismatch is debuggable. Per spec the server's value wins — we don't
    // error, both sides are expected to interoperate at the server's
    // declared version. Bumping MCP_PROTOCOL_VERSION should silence the
    // warn for the matching server.
    const serverVersion = initResult.protocolVersion
    if (typeof serverVersion === 'string' && serverVersion !== MCP_PROTOCOL_VERSION) {
      this._log.warn(`MCP server ${this.name}: protocolVersion mismatch — requested=${MCP_PROTOCOL_VERSION} server=${serverVersion} (negotiating to server value)`)
    }
    // #6823: remember the server's advertised capabilities so the
    // prompts/resources list calls below are only made when the server
    // actually implements them.
    this._serverCapabilities =
      initResult.capabilities && typeof initResult.capabilities === 'object'
        ? initResult.capabilities
        : {}
    this._notify('notifications/initialized')
    const toolsResult = await this._request('tools/list', {}, this._handshakeTimeoutMs)
    const tools = Array.isArray(toolsResult?.tools) ? toolsResult.tools : []
    this._tools = Object.freeze(tools.map((t) => Object.freeze({ ...t })))
    // #6823: capability-gated prompts/list + resources/list. A failure here is
    // NON-fatal — the server is otherwise usable for tools, so we log at debug
    // and leave the list empty rather than failing the handshake into a restart
    // loop (see _loadListing).
    if (this._serverCapabilities.prompts) {
      this._prompts = await this._loadListing('prompts/list', 'prompts')
    }
    if (this._serverCapabilities.resources) {
      this._resources = await this._loadListing('resources/list', 'resources')
    }
    this._restartAttempts = 0
    // #7906: destroy() can land at any point during the handshake awaits
    // above (initialize / tools/list / prompts/list / resources/list) —
    // the child's stdout data can already be buffered/received before
    // destroy()'s SIGTERM actually terminates the process, so the pending
    // _request() promises above can still resolve successfully after
    // _destroyed flips true. _onExit() will eventually force state back to
    // DESTROYED once the (already-signalled) child actually exits, but
    // without this check the handshake would resurrect a destroyed client
    // as READY — and emit 'ready' with populated tools — in the meantime.
    if (this._destroyed) return
    this._setState(MCP_STATES.READY)
    this.emit('ready', this._tools)
  }

  /**
   * #6823: fetch a capability-gated list (prompts/list or resources/list),
   * returning a frozen array. Errors (timeout, method-not-found from a server
   * that advertised the capability but doesn't honour the request, malformed
   * result) degrade to an empty list with a debug log — never a throw, so the
   * handshake still reaches READY on the strength of tools alone.
   */
  async _loadListing(method, field) {
    try {
      const result = await this._request(method, {}, this._handshakeTimeoutMs)
      const list = Array.isArray(result?.[field]) ? result[field] : []
      return Object.freeze(list.map((item) => Object.freeze({ ...item })))
    } catch (err) {
      this._log.debug(`MCP server ${this.name}: ${method} failed: ${err?.message || err}`)
      return []
    }
  }

  /**
   * #6823: fetch one prompt's messages (MCP `prompts/get`). `args` is the
   * caller-supplied argument map; omitted from the request when empty so
   * no-argument prompts stay first-class. Throws when the server is not READY
   * or the JSON-RPC call errors (a missing required argument surfaces here).
   */
  async getPrompt(name, args, timeoutMs = DEFAULT_TOOL_CALL_TIMEOUT_MS) {
    if (this._state !== MCP_STATES.READY) {
      throw new Error(`MCP server ${this.name} not ready (state=${this._state})`)
    }
    const params = { name }
    if (args && typeof args === 'object' && Object.keys(args).length > 0) {
      params.arguments = args
    }
    return this._request('prompts/get', params, timeoutMs)
  }

  /**
   * #6823: read one resource's contents (MCP `resources/read`). Throws when the
   * server is not READY or the JSON-RPC call errors.
   */
  async readResource(uri, timeoutMs = DEFAULT_TOOL_CALL_TIMEOUT_MS) {
    if (this._state !== MCP_STATES.READY) {
      throw new Error(`MCP server ${this.name} not ready (state=${this._state})`)
    }
    return this._request('resources/read', { uri }, timeoutMs)
  }

  /**
   * `abort` (#9782) is `{ signal, info }`: when the signal aborts while the call
   * is in flight the request stops waiting at once, the protocol's
   * `notifications/cancelled` goes to the child, and `info.cancelSent` says
   * whether that notice was handed to the child. A response that arrives later
   * finds no pending entry and is dropped as an orphan.
   */
  async callTool(toolName, args, timeoutMs = DEFAULT_TOOL_CALL_TIMEOUT_MS, abort) {
    if (this._state !== MCP_STATES.READY) {
      throw new Error(`MCP server ${this.name} not ready (state=${this._state})`)
    }
    return this._request('tools/call', { name: toolName, arguments: args || {} }, timeoutMs, abort)
  }

  _request(method, params, timeoutMs, abort) {
    return new Promise((resolve, reject) => {
      const signal = abort?.signal
      if (signal?.aborted) {
        // Never written: nothing reached the server, so there is nothing to cancel.
        reject(new Error(`MCP ${method} aborted before it was sent`))
        return
      }
      const id = this._nextId++
      const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'
      let timer = null
      const onAbort = () => {
        const writable = !!this._child?.stdin?.writable
        if (writable) this._notify('notifications/cancelled', { requestId: id, reason: MCP_CANCEL_REASON })
        if (abort.info) abort.info.cancelSent = writable
        settle(new Error(`MCP ${method} aborted`))
      }
      const settle = (err, val) => {
        if (timer) clearTimeout(timer)
        if (signal) signal.removeEventListener('abort', onAbort)
        this._pending.delete(id)
        if (err) reject(err); else resolve(val)
      }
      this._pending.set(id, settle)
      timer = setTimeout(() => settle(new Error(`MCP ${method} timeout`)), timeoutMs)
      if (signal) signal.addEventListener('abort', onAbort, { once: true })
      if (!this._child?.stdin?.writable) {
        settle(new Error('MCP child stdin not writable'))
        return
      }
      this._child.stdin.write(payload, (err) => {
        if (err) settle(err)
      })
    })
  }

  _notify(method, params) {
    if (!this._child?.stdin?.writable) return
    this._child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n')
  }

  _onStdoutChunk(chunk) {
    if (this._destroyed) return
    // Frame on raw bytes so fragmented UTF-8 counts correctly and is decoded
    // intact. Check each line before retaining it, even without a trailing LF.
    let start = 0
    while (start < chunk.length) {
      const end = chunk.indexOf(10, start)
      const part = chunk.subarray(start, end === -1 ? chunk.length : end)
      if (this._stdoutBytes + part.length > MCP_RESPONSE_MAX_BYTES) {
        const err = responseLimitError()
        this._log.warn(`MCP server ${this.name}: ${err.message}; closing stdio connection`)
        for (const settle of this._pending.values()) settle(err)
        this._stdoutBuf = ''
        this._stdoutBytes = 0
        // An incomplete JSON frame has no trustworthy request id. Close only
        // this MCP child, using the existing TERM/KILL teardown, without restart.
        this._child?.stdout.destroy()
        void this.destroy()
        return
      }
      this._stdoutBytes += part.length
      this._stdoutBuf += this._stdoutDecoder.decode(part, { stream: true })
      if (end === -1) return
      const line = this._stdoutBuf + this._stdoutDecoder.decode()
      this._stdoutBuf = ''
      this._stdoutBytes = 0
      start = end + 1
      if (!line) continue
      let msg
      try {
        msg = JSON.parse(line)
      } catch (_err) {
        this._log.warn(`MCP server ${this.name}: non-JSON line: ${line.slice(0, 80)}`)
        continue
      }
      if (msg.id == null) {
        // Notification from the server (per JSON-RPC spec: `id` is required
        // on responses, absent on notifications). Ignored silently — they
        // are a normal part of the protocol (e.g. `notifications/cancelled`,
        // server-initiated progress events) and would only add log noise.
        continue
      }
      if (this._pending.has(msg.id)) {
        const settle = this._pending.get(msg.id)
        if (msg.error) settle(new Error(msg.error.message || 'MCP RPC error'))
        else settle(null, msg.result)
      } else {
        // #4455: orphan response — server emitted a response with an id we
        // never sent (or one we already settled). Could be a buggy server
        // emitting a stale id after restart, a state-machine bug on the
        // server side, or a duplicate. Not necessarily an error (don't
        // warn); but without a log we'd have no audit trail when debugging
        // "why doesn't my MCP tool respond". Capture the unmatched id and
        // a small shape marker so future investigation has something to
        // grep for.
        const shape = msg.error ? 'error' : 'result'
        this._log.debug(`MCP server ${this.name}: orphan JSON-RPC response id=${msg.id} shape=${shape}`)
      }
    }
  }

  _onExit(code, signal) {
    const wasStartingOrReady = this._state === MCP_STATES.STARTING || this._state === MCP_STATES.READY
    for (const settle of this._pending.values()) settle(new Error('MCP child exited'))
    this._pending.clear()
    this._stdoutBuf = ''
    this._stdoutBytes = 0
    this._stdoutDecoder = new TextDecoder()
    this._child = null

    if (this._destroyed) {
      this._setState(MCP_STATES.DESTROYED)
      return
    }
    if (!wasStartingOrReady) return

    this._tools = []
    // #6823: a dead server contributes zero prompts/resources too, mirroring
    // the tools reset so a crashed-then-restart-exhausted server cleanly
    // disappears from the next turn's slash-command + resource surfaces.
    this._prompts = []
    this._resources = []
    this._restartAttempts += 1
    // #4453: gate on `>` (not `>=`) so the FULL RESTART_BACKOFF_MS schedule
    // is consumed before declaring DEAD. Pre-#4453 the gate fired on `>=`
    // and MAX_RESTART_ATTEMPTS=3 — meaning only 2 restart delays were
    // actually applied (the 3rd post-spawn-death went straight to DEAD with
    // the 3rd entry of the schedule unused). Under `>`, MAX=3 yields 3
    // applied delays (1s/2s/4s), and DEAD fires after the 4th post-death
    // count crosses the bound. Issue framing: "max 3 attempts before
    // declaring dead" means 3 restarts actually happen, then DEAD.
    if (this._restartAttempts > MAX_RESTART_ATTEMPTS) {
      this._log.warn(`MCP server ${this.name}: dead after ${this._restartAttempts - 1} failed attempts (last exit code=${code} signal=${signal})`)
      this._setState(MCP_STATES.DEAD)
      this.emit('dead')
      return
    }

    this._setState(MCP_STATES.RESTARTING)
    this.emit('restart', { attempt: this._restartAttempts, code, signal })
    // #4453: pick the delay for this attempt from the backoff schedule.
    // _restartAttempts was bumped above; subtract 1 to index. Defensive
    // fallback to the last entry guards against a future refactor that
    // diverges MAX_RESTART_ATTEMPTS from the array length.
    const delayIdx = Math.min(this._restartAttempts - 1, RESTART_BACKOFF_MS.length - 1)
    const delay = RESTART_BACKOFF_MS[delayIdx]
    this._restartTimer = setTimeout(() => {
      this._restartTimer = null
      if (this._destroyed) return
      this._spawnAndHandshake()
    }, delay)
  }

  _killChild() {
    if (!this._child) return
    try { this._child.kill('SIGTERM') } catch {}
  }

  destroy() {
    if (this._destroyed) return Promise.resolve()
    this._destroyed = true
    if (this._restartTimer) {
      clearTimeout(this._restartTimer)
      this._restartTimer = null
    }
    const child = this._child
    if (!child) {
      this._setState(MCP_STATES.DESTROYED)
      return Promise.resolve()
    }
    return new Promise((resolve) => {
      const onExit = () => {
        clearTimeout(killTimer)
        resolve()
      }
      child.once('exit', onExit)
      try { child.kill('SIGTERM') } catch {}
      const killTimer = setTimeout(() => {
        try { child.kill('SIGKILL') } catch {}
      }, KILL_GRACE_MS)
    })
  }

  _setState(next) {
    if (this._state === next) return
    const prev = this._state
    this._state = next
    this.emit('state', { prev, next })
  }
}

// ---------------------------------------------------------------------------
// Remote transport (#6821): MCP Streamable HTTP + legacy HTTP+SSE.
// ---------------------------------------------------------------------------

/**
 * Iterate a fetch response body as chunks. Node's `fetch` returns a web
 * ReadableStream (undici); prefer async iteration when available, else fall
 * back to an explicit reader so the SSE loop works across node versions.
 */
async function* iterateStream(stream) {
  if (!stream) return
  if (typeof stream[Symbol.asyncIterator] === 'function') {
    yield* stream
    return
  }
  const reader = stream.getReader()
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return
      if (value) yield value
    }
  } finally {
    try { await reader.cancel() } catch { /* stream already closed */ }
    try { reader.releaseLock() } catch { /* stream already closed */ }
  }
}

/** Bound each SSE event, not the lifetime of a persistent legacy stream. */
async function* readSseEvents(body) {
  // Grow geometrically up to the cap: short lines must not retain a Buffer
  // view and array entry apiece. Growth briefly retains at most two buffers.
  let buffer = Buffer.alloc(0)
  let bytes = 0
  const append = (data, start, end) => {
    const nextBytes = bytes + end - start
    if (nextBytes > MCP_RESPONSE_MAX_BYTES) throw responseLimitError()
    if (nextBytes > buffer.length) {
      const capacity = Math.min(MCP_RESPONSE_MAX_BYTES, Math.max(64 * 1024, buffer.length * 2, nextBytes))
      const next = Buffer.allocUnsafe(capacity)
      buffer.copy(next, 0, 0, bytes)
      buffer = next
    }
    data.copy(buffer, bytes, start, end)
    bytes = nextBytes
  }
  let lineBytes = 0
  let afterCR = false
  let firstEvent = true
  for await (const chunk of iterateStream(body)) {
    const data = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
    let start = 0
    while (start < data.length) {
      // A CRLF split across reads is one newline, including its raw byte cost.
      if (afterCR) {
        afterCR = false
        if (data[start] === 10) {
          if (bytes > 0) {
            append(data, start, start + 1)
          }
          start++
          continue
        }
      }
      let stop = start
      while (stop < data.length && data[stop] !== 13 && data[stop] !== 10) stop++
      const size = stop - start
      if (size) append(data, start, stop)
      lineBytes += size
      if (stop === data.length) break
      afterCR = data[stop] === 13
      if (lineBytes === 0) {
        let event = buffer.toString('utf8', 0, bytes).replace(/\r\n/g, '\n').replace(/\r/g, '\n')
        // SSE ignores one BOM at the start of the stream, as TextDecoder did
        // before framing moved to raw bytes. Later BOMs remain payload bytes.
        if (firstEvent) event = event.replace(/^\uFEFF/, '')
        firstEvent = false
        yield event
        buffer = Buffer.alloc(0)
        bytes = 0
      } else {
        append(data, stop, stop + 1)
        lineBytes = 0
      }
      start = stop + 1
    }
  }
}

async function readJsonBody(body) {
  const decoder = new TextDecoder()
  let text = ''
  let bytes = 0
  for await (const chunk of iterateStream(body)) {
    bytes += chunk.byteLength
    if (bytes > MCP_RESPONSE_MAX_BYTES) throw responseLimitError()
    text += decoder.decode(chunk, { stream: true })
  }
  return text + decoder.decode()
}

/**
 * Parse one SSE event block into `{ event, data }`. Per the SSE grammar a
 * `data:` field drops a single leading space and multiple `data:` lines join
 * with newlines; `id:`/`retry:`/comment (`:`) lines are ignored — we only
 * need the event name and its JSON-RPC data payload.
 */
function parseSseEvent(rawEvent) {
  let event = 'message'
  const dataLines = []
  for (const line of rawEvent.split('\n')) {
    if (line.length === 0 || line.startsWith(':')) continue
    if (line.startsWith('event:')) event = line.slice(6).replace(/^ /, '').trim()
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''))
  }
  return { event, data: dataLines.length > 0 ? dataLines.join('\n') : null }
}

/** Parse a POST body (single object or JSON-RPC batch array) for the response matching `id`. */
function extractJsonRpcResponse(text, id) {
  let parsed
  try { parsed = JSON.parse(text) } catch { return null }
  const list = Array.isArray(parsed) ? parsed : [parsed]
  return list.find((m) => m && m.id === id) || null
}

export class MCPRemoteClient extends EventEmitter {
  constructor(config, opts = {}) {
    super()
    this.name = config.name
    this._config = config
    this._log = opts.log || createLogger('byok-mcp')
    // Injectable HTTP client (defaults to the global fetch), mirroring the
    // fetchImpl seam in get-public-ip / discord-webhook-client so tests can
    // drive the transport against an in-process http server. fetch is a node
    // primitive — no new npm dependency, consistent with the hand-rolled
    // stdio client above.
    this._fetchImpl = opts.fetchImpl || globalThis.fetch
    // #4457 parity: optional async trust gate consulted before the first
    // connect. true → proceed; false / throw → permanent DEAD, no request
    // ever leaves the process.
    this._trustGate = opts.trustGate || null
    // #4454 parity: per-request handshake timeout. Same precedence + defensive
    // guard as the stdio client (opts > config > module default).
    this._handshakeTimeoutMs =
      (Number.isFinite(opts.handshakeTimeoutMs) && opts.handshakeTimeoutMs > 0 && opts.handshakeTimeoutMs) ||
      (Number.isFinite(config?.handshakeTimeoutMs) && config.handshakeTimeoutMs > 0 && config.handshakeTimeoutMs) ||
      DEFAULT_HANDSHAKE_TIMEOUT_MS
    this._url = config.url
    // 'sse' → legacy HTTP+SSE two-endpoint transport; anything else → modern
    // Streamable HTTP (single endpoint, POST + optional SSE-upgraded response).
    this._transportType = config.type === 'sse' ? 'sse' : 'http'
    this._headers = config.headers || {}
    this._state = MCP_STATES.IDLE
    this._tools = []
    // #6823: MCP prompts + resources — same capability-gated lifecycle as the
    // stdio client. Populated after tools/list, only when the server advertises
    // the capability on initialize; cleared on death.
    this._prompts = []
    this._resources = []
    this._serverCapabilities = null
    this._nextId = 1
    this._sessionId = null
    this._negotiatedProtocolVersion = null
    // 'oauth-required' after a 401/407 that the OAuth flow (#6822) could not
    // silently satisfy — the client surfaces `authorizationUrl` for the user to
    // open. null otherwise. Never carries any header/token value.
    this._statusReason = null
    // #6822 OAuth 2.1 + PKCE for a remote server that answers 401. Injectable
    // seams (default the real modules) keep the flow testable against an
    // in-process mock AS/RS with no real network + no real keychain.
    this._oauthEnabled = opts.oauthEnabled !== false
    this._oauthFlow = opts.oauthFlow || realOAuthFlow
    this._oauthStore = opts.oauthStore || realOAuthStore
    // The redirect_uri the daemon registers + surfaces. Defaults to the
    // configured daemon callback (loopback/tunnel); tests pass a fixed value.
    this._oauthRedirectUri = opts.oauthRedirectUri || null
    // Bearer access token (from a stored record or a completed authorization).
    // Merged into every request's headers via `_authHeader()` — OAuth wins over
    // any static Authorization header the config carried.
    this._accessToken = null
    // The browser authorization URL surfaced to clients while `oauth-required`.
    this._authorizationUrl = null
    // Server-side PKCE/state/token-endpoint bag from beginAuthorization, consumed
    // by completeAuthorization. Holds secret material — never logged/surfaced.
    this._authPending = null
    // Guards a single proactive/reactive refresh attempt per start() so a broken
    // refresh token can't spin the connect loop.
    this._refreshAttempted = false
    this._destroyed = false
    // In-flight AbortControllers, aborted on destroy() so a hung request or a
    // persistent SSE stream cannot keep the process alive after teardown.
    this._controllers = new Set()
    // Legacy-SSE only: resolved POST endpoint + pending-request registry
    // (streamable HTTP awaits each POST inline, so it leaves these empty).
    this._endpointUrl = null
    this._pending = new Map()
    this._endpointTimer = null
    this._endpointResolve = null
    this._endpointReject = null
  }

  get state() { return this._state }
  get tools() { return this._tools }
  get prompts() { return this._prompts }
  get resources() { return this._resources }
  get statusReason() { return this._statusReason }
  /** #6822: the browser authorization URL to open while `oauth-required`, else null. */
  get authorizationUrl() { return this._authorizationUrl }
  /** #6822: true when this server is waiting for the user to complete OAuth. */
  get needsAuthorization() { return this._statusReason === 'oauth-required' }

  async start() {
    if (this._destroyed) throw new Error('MCPRemoteClient destroyed')
    if (this._state === MCP_STATES.READY || this._state === MCP_STATES.DEAD) return
    // #6834 sharp edge, folded in pre-merge: unconditionally refuse
    // cloud-metadata / link-local targets at REQUEST time too (parse already
    // rejects them; this guards configs constructed programmatically). Checked
    // before the trust gate so the user is never prompted to trust a URL we
    // will refuse regardless.
    const refusal = await this._refuseMetadataTarget()
    // #7906: destroy() can land while the metadata-refusal check above (a
    // real DNS lookup for non-literal hostnames) was pending. Nothing is
    // open yet, so a concurrent destroy() already resolved cleanly and set
    // state=DESTROYED — bail before touching state again or consulting the
    // trust gate.
    if (this._destroyed) { this._setState(MCP_STATES.DESTROYED); return }
    if (refusal) {
      this._log.warn(`MCP server ${this.name}: ${refusal}`)
      this._toDead()
      return
    }
    // #4457 parity: trust gate fires BEFORE any network request. Deny/throw →
    // permanent DEAD, fail-closed.
    if (this._trustGate) {
      let allowed
      try {
        allowed = await this._trustGate()
      } catch (err) {
        this._log.warn(`MCP server ${this.name}: trust gate threw: ${err?.message || err}`)
        allowed = false
      }
      // #7906: same re-check — destroy() can land while the trust gate
      // itself was pending. No connection exists yet, so bail rather than
      // resurrect a destroyed client (and never overwrite state=DESTROYED
      // with DEAD via _toDead()).
      if (this._destroyed) { this._setState(MCP_STATES.DESTROYED); return }
      if (!allowed) {
        this._toDead()
        return
      }
    }
    // #6822: prime a stored access token (refreshing it up front if expired) so a
    // previously-authorized server reconnects with no user prompt.
    await this._prepareStoredToken()
    // #7906: destroy() can land while priming the stored token (a refresh
    // call to the token endpoint) — bail before opening the real connection
    // below.
    if (this._destroyed) { this._setState(MCP_STATES.DESTROYED); return }
    this._setState(MCP_STATES.STARTING)
    try {
      await this._attemptConnect()
      if (this._destroyed) { this._setState(MCP_STATES.DESTROYED); return }
      this._setState(MCP_STATES.READY)
      this.emit('ready', this._tools)
    } catch (err) {
      if (this._destroyed) { this._setState(MCP_STATES.DESTROYED); return }
      if (err && err._oauthRequired) {
        await this._onOAuthRequired(err)
        return
      }
      this._log.warn(`MCP server ${this.name}: connect failed: ${err?.message || err}`)
      this._toDead()
    }
  }

  /** Run the transport handshake once (fresh transport counters each attempt). */
  async _attemptConnect() {
    this._resetTransportState()
    if (this._transportType === 'sse') await this._connectLegacySse()
    else await this._handshakeStreamableHttp()
  }

  /** Reset per-connection transport state so a re-attempt starts clean (#6822). */
  _resetTransportState() {
    this._sessionId = null
    this._negotiatedProtocolVersion = null
    this._nextId = 1
    this._endpointUrl = null
    this._rejectAllPending(new Error('reconnecting'))
  }

  /**
   * #6822: a connect answered 401/407. Try, in order:
   *   1. a silent refresh (an existing-but-expired token whose refresh works) →
   *      reconnect authenticated;
   *   2. begin a browser authorization — discover the AS, register a client, and
   *      surface the authorization URL (status `oauth-required`).
   * Any failure falls through to a value-free `oauth-required` DEAD state.
   */
  async _onOAuthRequired(err) {
    // (1) silent refresh of an existing token.
    if (this._oauthEnabled && this._accessToken && !this._refreshAttempted) {
      this._refreshAttempted = true
      const refreshed = await this._tryRefresh()
      if (refreshed && !this._destroyed) {
        try {
          await this._attemptConnect()
          if (this._destroyed) { this._setState(MCP_STATES.DESTROYED); return }
          this._setState(MCP_STATES.READY)
          this.emit('ready', this._tools)
          return
        } catch (retryErr) {
          if (this._destroyed) { this._setState(MCP_STATES.DESTROYED); return }
          if (!(retryErr && retryErr._oauthRequired)) {
            this._log.warn(`MCP server ${this.name}: reconnect after refresh failed: ${retryErr?.message || retryErr}`)
            this._toDead()
            return
          }
          // Refresh succeeded but the server still rejects — fall through to a
          // fresh browser authorization below.
          err = retryErr
        }
      }
    }
    // (2) begin browser authorization.
    await this._beginBrowserAuthorization(err)
  }

  /**
   * Attempt to refresh the stored token in place. Returns true on success (with
   * `_accessToken` updated + the record persisted), false otherwise. The stored
   * record is left intact on failure so a subsequent full re-auth can replace it.
   */
  async _tryRefresh() {
    let record
    try { record = this._oauthStore.getStoredToken(this._url) } catch { record = null }
    if (!record || !record.refreshToken || !record.tokenEndpoint) return false
    try {
      const tokens = await this._oauthFlow.refreshAccessToken({
        tokenEndpoint: record.tokenEndpoint,
        clientId: record.clientId,
        clientSecret: record.clientSecret,
        refreshToken: record.refreshToken,
        scope: record.scope,
        resource: record.resource,
        fetchImpl: this._fetchImpl,
      })
      const next = { ...record, ...tokens }
      this._oauthStore.setStoredToken(this._url, next)
      this._accessToken = next.accessToken
      return true
    } catch (refreshErr) {
      this._log.debug(`MCP server ${this.name}: token refresh failed: ${refreshErr?.message || refreshErr}`)
      return false
    }
  }

  /**
   * Discover + register + build the authorization URL, surfacing it as
   * `oauth-required`. Registers a callback keyed by the flow's `state` so the
   * daemon's loopback/tunnel callback can auto-complete; the paste-code path
   * (completeAuthorization) is the universal fallback. Never throws.
   */
  async _beginBrowserAuthorization(err) {
    const redirectUri = this._oauthRedirectUri || this._oauthFlow.mcpOAuthRedirectUri?.()
    if (!this._oauthEnabled || !redirectUri) {
      this._statusReason = 'oauth-required'
      this._log.warn(`MCP server ${this.name}: requires OAuth but the flow is disabled or no redirect URI is configured`)
      // #7906: this method can be reached with _destroyed already true —
      // _onOAuthRequired()'s silent-refresh branch falls through to
      // `await this._beginBrowserAuthorization(err)` unconditionally once
      // its own `await this._tryRefresh()` settles, regardless of whether
      // destroy() landed during that await. No connection exists yet here
      // either, so bail rather than regress an already-destroyed client to
      // DEAD via _toDead() (and fire a stray 'dead' event nothing should
      // see) — same reasoning as the guard below this method's try/catch.
      if (this._destroyed) { this._setState(MCP_STATES.DESTROYED); return }
      this._toDead()
      return
    }
    try {
      const { authorizationUrl, pending } = await this._oauthFlow.beginAuthorization({
        serverUrl: this._url,
        wwwAuthenticate: err?._wwwAuthenticate || null,
        redirectUri,
        fetchImpl: this._fetchImpl,
        log: this._log,
      })
      if (this._destroyed) { this._setState(MCP_STATES.DESTROYED); return }
      this._authPending = pending
      this._authorizationUrl = authorizationUrl
      this._statusReason = 'oauth-required'
      // Register the loopback/tunnel auto-complete handler. The paste-code path
      // shares completeAuthorization, so both redemption routes are equivalent.
      try {
        this._oauthFlow.registerOAuthCallback?.(pending.state, (code) => this.completeAuthorization(code))
      } catch { /* registry is best-effort — paste-code still works */ }
      this._log.info(`MCP server ${this.name}: OAuth authorization required — surfaced an authorization URL`)
    } catch (authErr) {
      this._statusReason = 'oauth-required'
      this._log.warn(`MCP server ${this.name}: could not begin OAuth authorization: ${authErr?.message || authErr}`)
    }
    // #7906: destroy() can land while beginAuthorization() above (real AS
    // discovery + dynamic client registration network calls) was pending —
    // including via the catch branch immediately above, when destroy()'s
    // abort of an in-flight request (or an unrelated network failure) makes
    // that call reject rather than resolve. No connection exists yet, so
    // bail rather than regress an already-destroyed client to DEAD via
    // _toDead() (which would also fire a stray 'dead' event nothing should
    // see).
    if (this._destroyed) { this._setState(MCP_STATES.DESTROYED); return }
    // Not ready — DEAD until a code is submitted (contributes zero tools). The
    // oauth-required fields survive _toDead so the fleet can surface them.
    this._toDead()
  }

  /**
   * #6822: complete an authorization by redeeming `code` against the pending
   * PKCE/state bag, persisting the tokens, and reconnecting authenticated. Shared
   * by the loopback callback and the paste-code wire path. Throws (value-free) on
   * redemption failure; resolves once the reconnect settles.
   *
   * @param {string} code
   * @returns {Promise<{ ok: true }>}
   */
  async completeAuthorization(code) {
    if (this._destroyed) throw new Error('MCPRemoteClient destroyed')
    if (!this._authPending) throw new Error(`MCP server ${this.name}: no pending authorization`)
    if (typeof code !== 'string' || !code.trim()) throw new Error('an authorization code is required')
    const pending = this._authPending
    const record = await this._oauthFlow.completeAuthorization({
      pending,
      code: code.trim(),
      fetchImpl: this._fetchImpl,
    })
    this._oauthStore.setStoredToken(this._url, record)
    this._accessToken = record.accessToken
    // #7906: destroy() can land while redeeming the code above (a real
    // network round-trip). The token just persisted above is fully formed
    // and safe to keep for a future reconnect, but a destroyed client must
    // never be resurrected: the raw `_state = IDLE` write below bypasses
    // _setState entirely (no terminal-state protection), and the
    // reconnecting `start()` call would otherwise throw ("MCPRemoteClient
    // destroyed") only AFTER state was already clobbered to IDLE.
    if (this._destroyed) { this._setState(MCP_STATES.DESTROYED); return { ok: true } }
    // Clear the pending-auth surface and reconnect.
    try { this._oauthFlow.unregisterOAuthCallback?.(pending.state) } catch { /* best-effort */ }
    this._authPending = null
    this._authorizationUrl = null
    this._statusReason = null
    this._refreshAttempted = false
    this._state = MCP_STATES.IDLE
    await this.start()
    return { ok: true }
  }

  /**
   * Load a stored token for this server, refreshing it up front when expired.
   * Sets `_accessToken` when a usable token is available. Read/refresh failures
   * degrade to unauthenticated (the connect then 401s and re-authorizes).
   */
  async _prepareStoredToken() {
    this._refreshAttempted = false
    if (!this._oauthEnabled) return
    let record
    try { record = this._oauthStore.getStoredToken(this._url) } catch { record = null }
    if (!record) return
    if (this._oauthStore.isTokenExpired(record)) {
      this._refreshAttempted = true
      const refreshed = await this._tryRefresh()
      if (!refreshed) this._accessToken = null
      return
    }
    this._accessToken = record.accessToken
  }

  /**
   * Dispatch a single JSON-RPC request over whichever transport this client
   * negotiated (legacy SSE endpoint vs Streamable HTTP POST). Shared by
   * callTool / getPrompt / readResource so the transport branch lives in one
   * place (#6823).
   */
  _rpc(method, params, timeoutMs, abort) {
    return this._transportType === 'sse'
      ? this._rpcViaEndpoint(method, params, timeoutMs, abort)
      : this._rpcPost(method, params, timeoutMs, { abort })
  }

  /**
   * #9782: wire a call's abort signal to its request. `drop` stops the wait and
   * returns the request id's cleanup; the best-effort cancellation notice goes
   * out on its own request and never rejects. Returns a detach function.
   */
  _attachAbort(abort, id, drop) {
    const signal = abort?.signal
    if (!signal) return () => {}
    const onAbort = () => {
      drop()
      const params = { requestId: id, reason: MCP_CANCEL_REASON }
      const posted = this._transportType === 'sse'
        ? this._notifyViaEndpoint('notifications/cancelled', params)
        : this._notifyPost('notifications/cancelled', params)
      Promise.resolve(posted).catch(() => {})
    }
    if (signal.aborted) { drop(); return () => {} } // never sent: nothing to cancel
    signal.addEventListener('abort', onAbort, { once: true })
    return () => signal.removeEventListener('abort', onAbort)
  }

  /**
   * `abort` (#9782) is `{ signal, info }`. A remote call stops waiting at once
   * when the signal aborts (the HTTP request is dropped) and a best-effort
   * `notifications/cancelled` is posted, but delivery cannot be confirmed, so
   * `info.cancelSent` stays false: the caller treats it as "stopped waiting".
   */
  async callTool(toolName, args, timeoutMs = DEFAULT_TOOL_CALL_TIMEOUT_MS, abort) {
    if (this._state !== MCP_STATES.READY) {
      throw new Error(`MCP server ${this.name} not ready (state=${this._state})`)
    }
    return this._rpc('tools/call', { name: toolName, arguments: args || {} }, timeoutMs, abort)
  }

  /** #6823: MCP `prompts/get` — parity with the stdio client's getPrompt. */
  async getPrompt(name, args, timeoutMs = DEFAULT_TOOL_CALL_TIMEOUT_MS) {
    if (this._state !== MCP_STATES.READY) {
      throw new Error(`MCP server ${this.name} not ready (state=${this._state})`)
    }
    const params = { name }
    if (args && typeof args === 'object' && Object.keys(args).length > 0) {
      params.arguments = args
    }
    return this._rpc('prompts/get', params, timeoutMs)
  }

  /** #6823: MCP `resources/read` — parity with the stdio client's readResource. */
  async readResource(uri, timeoutMs = DEFAULT_TOOL_CALL_TIMEOUT_MS) {
    if (this._state !== MCP_STATES.READY) {
      throw new Error(`MCP server ${this.name} not ready (state=${this._state})`)
    }
    return this._rpc('resources/read', { uri }, timeoutMs)
  }

  /**
   * #6823: fetch a capability-gated list (prompts/list or resources/list) over
   * the negotiated transport. A per-call error degrades to an empty list, but
   * losing the shared transport must fail startup rather than resurrect READY.
   */
  async _loadListing(method, field) {
    try {
      const result = await this._rpc(method, {}, this._handshakeTimeoutMs)
      const list = Array.isArray(result?.[field]) ? result[field] : []
      return Object.freeze(list.map((item) => Object.freeze({ ...item })))
    } catch (err) {
      if (this._state === MCP_STATES.DEAD) throw err
      this._log.debug(`MCP server ${this.name}: ${method} failed: ${err?.message || err}`)
      return []
    }
  }

  async destroy() {
    if (this._destroyed) return
    this._destroyed = true
    if (this._endpointTimer) { clearTimeout(this._endpointTimer); this._endpointTimer = null }
    // #6822: drop any pending-auth callback so a torn-down client can't be
    // completed via the loopback registry after destroy.
    if (this._authPending?.state) {
      try { this._oauthFlow.unregisterOAuthCallback?.(this._authPending.state) } catch { /* best-effort */ }
    }
    this._rejectAllPending(new Error('MCP remote client destroyed'))
    for (const c of this._controllers) { try { c.abort() } catch { /* already settled */ } }
    this._controllers.clear()
    // Best-effort Streamable HTTP session teardown (spec: DELETE with the
    // session header). Bounded by KILL_GRACE_MS and fully error-swallowed —
    // it must never make destroy() hang or throw.
    if (this._transportType === 'http' && this._sessionId && typeof this._fetchImpl === 'function') {
      const controller = new AbortController()
      const timer = setTimeout(() => { try { controller.abort() } catch {} }, KILL_GRACE_MS)
      try {
        const res = await this._fetchImpl(this._url, {
          method: 'DELETE',
          headers: this._buildHeaders(),
          redirect: 'manual', // #6834: never follow a redirect off-origin
          signal: controller.signal,
        })
        await this._discardBody(res)
      } catch { /* teardown is best-effort */ } finally {
        clearTimeout(timer)
      }
    }
    this._setState(MCP_STATES.DESTROYED)
  }

  // --- Streamable HTTP -----------------------------------------------------

  async _handshakeStreamableHttp() {
    const initResult = await this._rpcPost('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'chroxy-byok', version: MCP_CLIENT_VERSION },
    }, this._handshakeTimeoutMs, { captureSession: true })
    this._applyInitResult(initResult)
    await this._notifyPost('notifications/initialized')
    const toolsResult = await this._rpcPost('tools/list', {}, this._handshakeTimeoutMs)
    this._setTools(toolsResult)
    await this._loadPromptsAndResources()
  }

  /** POST one JSON-RPC request; resolve its result from a JSON or SSE-upgraded response. */
  async _rpcPost(method, params, timeoutMs, { captureSession = false, abort } = {}) {
    const id = this._nextId++
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params })
    const controller = new AbortController()
    this._controllers.add(controller)
    let timedOut = false
    let aborted = false
    const timer = setTimeout(() => { timedOut = true; try { controller.abort() } catch {} }, timeoutMs)
    const detach = this._attachAbort(abort, id, () => { aborted = true; try { controller.abort() } catch {} })
    try {
      let res
      try {
        res = await this._fetchImpl(this._url, {
          method: 'POST',
          headers: this._buildHeaders({ json: true, acceptStream: true }),
          body: payload,
          // #6834: never auto-follow — a redirect must not carry our
          // credentialed headers to a different origin. 3xx → _checkStatus throws.
          redirect: 'manual',
          signal: controller.signal,
        })
      } catch (err) {
        if (aborted) throw new Error(`MCP ${method} aborted`)
        if (timedOut) throw new Error(`MCP ${method} timeout`)
        throw err
      }
      await this._checkStatus(res, method)
      if (captureSession) {
        const sid = res.headers.get('mcp-session-id')
        if (sid) this._sessionId = sid
      }
      const contentType = (res.headers.get('content-type') || '').toLowerCase()
      let message
      if (contentType.includes('text/event-stream')) {
        message = await this._readSseUntilId(res.body, id)
      } else {
        let text
        try { text = await readJsonBody(res.body) } catch (err) {
          if (aborted) throw new Error(`MCP ${method} aborted`)
          if (timedOut) throw new Error(`MCP ${method} timeout`)
          throw err
        }
        message = extractJsonRpcResponse(text, id)
      }
      if (message == null) {
        if (aborted) throw new Error(`MCP ${method} aborted`)
        if (timedOut) throw new Error(`MCP ${method} timeout`)
        throw new Error(`MCP ${method}: no matching JSON-RPC response`)
      }
      if (message.error) throw new Error(message.error?.message || `MCP ${method} RPC error`)
      return message.result
    } finally {
      detach()
      clearTimeout(timer)
      this._controllers.delete(controller)
    }
  }

  /** POST a JSON-RPC notification (no id, no response expected). Best-effort but honours a 401. */
  async _notifyPost(method, params) {
    const controller = new AbortController()
    this._controllers.add(controller)
    const timer = setTimeout(() => { try { controller.abort() } catch {} }, this._handshakeTimeoutMs)
    try {
      let res
      try {
        res = await this._fetchImpl(this._url, {
          method: 'POST',
          headers: this._buildHeaders({ json: true, acceptStream: true }),
          body: JSON.stringify({ jsonrpc: '2.0', method, params }),
          redirect: 'manual', // #6834: never follow a redirect off-origin
          signal: controller.signal,
        })
      } catch {
        return // initialize already succeeded; a lost `initialized` is non-fatal
      }
      if (res.status === 401 || res.status === 407) {
        throw this._oauthError(res, res.status)
      }
      await this._discardBody(res)
    } finally {
      clearTimeout(timer)
      this._controllers.delete(controller)
    }
  }

  /** Read an SSE stream until the JSON-RPC response with `id` arrives (or the stream ends). */
  async _readSseUntilId(body, id) {
    if (!body) return null
    for await (const event of readSseEvents(body)) {
      const { data } = parseSseEvent(event)
      if (data == null) continue
      let msg
      try { msg = JSON.parse(data) } catch { continue }
      if (msg && msg.id === id) return msg
      // Server-initiated notifications/requests before the response: ignore.
    }
    return null
  }

  // --- Legacy HTTP+SSE (type: 'sse') ---------------------------------------

  async _connectLegacySse() {
    const controller = new AbortController()
    this._controllers.add(controller)
    let res
    try {
      res = await this._fetchImpl(this._url, {
        method: 'GET',
        // #6822: include the OAuth bearer token (if any) on the SSE GET too, via
        // _applyOAuthHeader so a config-supplied `authorization` doesn't collide
        // with a fresh `Authorization` (two auth headers).
        headers: this._applyOAuthHeader({ ...this._headers, Accept: 'text/event-stream' }),
        redirect: 'manual', // #6834: never follow a redirect off-origin
        signal: controller.signal,
      })
    } catch (err) {
      this._controllers.delete(controller)
      throw err
    }
    if (res.status === 401 || res.status === 407) {
      throw this._oauthError(res, res.status)
    }
    if (res.status >= 300 && res.status < 400) {
      throw new Error(`MCP server ${this.name} HTTP ${res.status} redirect opening SSE stream — refused (redirects are not followed)`)
    }
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`MCP server ${this.name} HTTP ${res.status} opening SSE stream`)
    }
    const endpointReady = new Promise((resolve, reject) => {
      this._endpointResolve = resolve
      this._endpointReject = reject
      this._endpointTimer = setTimeout(
        () => reject(new Error(`MCP server ${this.name}: timeout waiting for SSE endpoint`)),
        this._handshakeTimeoutMs,
      )
    })
    // Background dispatch loop: resolves the endpoint, then routes responses.
    this._runSseDispatchLoop(res.body)
    await endpointReady
    await this._legacyHandshake()
  }

  async _legacyHandshake() {
    const initResult = await this._rpcViaEndpoint('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'chroxy-byok', version: MCP_CLIENT_VERSION },
    }, this._handshakeTimeoutMs)
    this._applyInitResult(initResult)
    await this._notifyViaEndpoint('notifications/initialized')
    const toolsResult = await this._rpcViaEndpoint('tools/list', {}, this._handshakeTimeoutMs)
    this._setTools(toolsResult)
    await this._loadPromptsAndResources()
  }

  async _runSseDispatchLoop(body) {
    try {
      for await (const event of readSseEvents(body)) {
        this._handleLegacyEvent(event)
      }
    } catch (err) {
      if (!this._destroyed) {
        this._log.warn(`MCP server ${this.name}: SSE stream closed: ${err?.message || err}`)
        this._endpointReject?.(err)
        if (this._endpointTimer) { clearTimeout(this._endpointTimer); this._endpointTimer = null }
        this._rejectAllPending(err)
        // A response can overflow before any POST receives HTTP headers.
        // Abort every transport operation with the same error so those callers
        // leave fetch promptly and retain the limit error, rather than AbortError.
        for (const c of this._controllers) { try { c.abort(err) } catch { /* already settled */ } }
        this._controllers.clear()
        this._toDead()
      }
    } finally {
      if (!this._destroyed) this._rejectAllPending(new Error('SSE stream closed'))
    }
  }

  _handleLegacyEvent(rawEvent) {
    const { event, data } = parseSseEvent(rawEvent)
    if (event === 'endpoint') {
      if (!this._endpointResolve) return
      let endpoint = null
      try { endpoint = new URL(data, this._url) } catch { endpoint = null }
      if (this._endpointTimer) { clearTimeout(this._endpointTimer); this._endpointTimer = null }
      // #6834 sharp edge: the endpoint event is SERVER-SUPPLIED — an absolute
      // url here could pivot our credentialed POSTs (headers carry auth)
      // anywhere. Enforce SAME-ORIGIN (scheme+host+port, via URL.origin)
      // against the configured url; a cross-origin endpoint warns + rejects,
      // which fails the connect → DEAD. Origins are creds/query-free, so
      // logging them leaks nothing.
      let configuredOrigin = null
      try { configuredOrigin = new URL(this._url).origin } catch { /* refused below */ }
      if (endpoint && configuredOrigin && endpoint.origin === configuredOrigin) {
        this._endpointUrl = endpoint.toString()
        this._endpointResolve()
      } else if (endpoint && configuredOrigin) {
        this._log.warn(`MCP server ${this.name}: SSE endpoint origin ${endpoint.origin} != configured origin ${configuredOrigin} — refusing cross-origin endpoint`)
        this._endpointReject?.(new Error(`MCP server ${this.name}: cross-origin SSE endpoint refused`))
      } else {
        this._endpointReject?.(new Error(`MCP server ${this.name}: invalid SSE endpoint event`))
      }
      this._endpointResolve = null
      this._endpointReject = null
      return
    }
    if (data == null) return
    let msg
    try { msg = JSON.parse(data) } catch { return }
    if (msg && msg.id != null && this._pending.has(msg.id)) {
      const settle = this._pending.get(msg.id)
      settle(msg)
    }
  }

  /** POST a JSON-RPC request to the legacy endpoint; await the response off the persistent SSE stream. */
  async _rpcViaEndpoint(method, params, timeoutMs, abort) {
    if (!this._endpointUrl) throw new Error(`MCP server ${this.name}: no SSE endpoint`)
    const id = this._nextId++
    let dropWait = () => {}
    const responsePromise = new Promise((resolve) => {
      const timer = setTimeout(() => {
        this._pending.delete(id)
        resolve({ id, error: { message: `MCP ${method} timeout` } })
      }, timeoutMs)
      this._pending.set(id, (msg) => { clearTimeout(timer); this._pending.delete(id); resolve(msg) })
      // #9782: a Stop ends the wait; a response that arrives later is an orphan.
      dropWait = () => {
        clearTimeout(timer)
        this._pending.delete(id)
        resolve({ id, error: { message: `MCP ${method} aborted` } })
      }
    })
    const controller = new AbortController()
    this._controllers.add(controller)
    const postTimer = setTimeout(() => { try { controller.abort() } catch {} }, timeoutMs)
    const detach = this._attachAbort(abort, id, () => { dropWait(); try { controller.abort() } catch {} })
    try {
      const res = await this._fetchImpl(this._endpointUrl, {
        method: 'POST',
        headers: this._buildHeaders({ json: true }),
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        redirect: 'manual', // #6834: never follow a redirect off-origin
        signal: controller.signal,
      })
      await this._checkStatus(res, method)
      await this._discardBody(res)
    } catch (err) {
      dropWait()
      detach()
      throw controller.signal.aborted ? controller.signal.reason : err
    } finally {
      clearTimeout(postTimer)
      this._controllers.delete(controller)
    }
    // The abort listener stays attached while the response is awaited off the SSE stream.
    let msg
    try { msg = await responsePromise } finally { detach() }
    if (msg.error) throw new Error(msg.error?.message || `MCP ${method} RPC error`)
    return msg.result
  }

  async _notifyViaEndpoint(method, params) {
    if (!this._endpointUrl) return
    const controller = new AbortController()
    this._controllers.add(controller)
    const timer = setTimeout(() => { try { controller.abort() } catch {} }, this._handshakeTimeoutMs)
    try {
      let res
      try {
        res = await this._fetchImpl(this._endpointUrl, {
          method: 'POST',
          headers: this._buildHeaders({ json: true }),
          body: JSON.stringify({ jsonrpc: '2.0', method, params }),
          redirect: 'manual', // #6834: never follow a redirect off-origin
          signal: controller.signal,
        })
      } catch {
        return // network-level failure is best-effort — initialize already succeeded
      }
      // Same status semantics as every other call site (_checkStatus): 401/407
      // → oauth-required (propagates → DEAD), redirect/other non-2xx → error →
      // DEAD. Pre-fix this swallowed ALL statuses, letting the handshake
      // proceed past `initialized` while the server was rejecting our requests.
      await this._checkStatus(res, method)
      await this._discardBody(res)
    } finally {
      clearTimeout(timer)
      this._controllers.delete(controller)
    }
  }

  // --- shared helpers ------------------------------------------------------

  /**
   * Return a refusal reason when the configured url targets the cloud
   * metadata service / link-local range (#6834 sharp edge), else null.
   * Literal hosts are checked directly (the URL parser already canonicalized
   * hex/decimal tricks); DNS names get a best-effort lookup so a name
   * resolving into the blocked range is refused too. Lookup ERRORS pass
   * through — fetch will surface them as ordinary connect failures. Full
   * resolution pinning / DNS-rebinding defence stays in #6834.
   */
  async _refuseMetadataTarget() {
    let hostname
    try {
      hostname = new URL(this._url).hostname
    } catch {
      return null // fetch will surface the malformed url as a connect failure
    }
    if (isBlockedMetadataHost(hostname)) {
      return 'refusing cloud-metadata / link-local endpoint (never a legitimate MCP server)'
    }
    const bare = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname
    const isLiteral = /^[\d.]+$/.test(bare) || bare.includes(':')
    if (!isLiteral) {
      try {
        const addrs = await lookup(bare, { all: true })
        if (addrs.some(({ address }) => isBlockedMetadataHost(address))) {
          return 'refusing DNS name resolving to a cloud-metadata / link-local address'
        }
      } catch { /* resolution failures surface via fetch */ }
    }
    return null
  }

  _applyInitResult(initResult) {
    if (!initResult || typeof initResult !== 'object') {
      throw new Error('initialize returned non-object result')
    }
    // #6823: capture advertised capabilities to gate prompts/resources fetches.
    this._serverCapabilities =
      initResult.capabilities && typeof initResult.capabilities === 'object'
        ? initResult.capabilities
        : {}
    const serverVersion = initResult.protocolVersion
    if (typeof serverVersion === 'string') {
      this._negotiatedProtocolVersion = serverVersion
      if (serverVersion !== MCP_PROTOCOL_VERSION) {
        this._log.warn(`MCP server ${this.name}: protocolVersion mismatch — requested=${MCP_PROTOCOL_VERSION} server=${serverVersion} (negotiating to server value)`)
      }
    }
  }

  _setTools(toolsResult) {
    const tools = Array.isArray(toolsResult?.tools) ? toolsResult.tools : []
    this._tools = Object.freeze(tools.map((t) => Object.freeze({ ...t })))
  }

  /**
   * #6823: capability-gated prompts/list + resources/list, run after tools/list
   * in both remote handshakes. Uses the shared `_serverCapabilities` gate and
   * the non-fatal `_loadListing` so a prompt/resource fetch failure never fails
   * the connect.
   */
  async _loadPromptsAndResources() {
    const caps = this._serverCapabilities || {}
    if (caps.prompts) this._prompts = await this._loadListing('prompts/list', 'prompts')
    if (caps.resources) this._resources = await this._loadListing('resources/list', 'resources')
  }

  _buildHeaders({ json = false, acceptStream = false } = {}) {
    const headers = { ...this._headers }
    if (acceptStream) headers.Accept = 'application/json, text/event-stream'
    if (json) headers['Content-Type'] = 'application/json'
    // #6821 Streamable HTTP: echo the session id + negotiated protocol version
    // on every post-initialize request per the 2025-03-26 / 2025-06-18 spec.
    if (this._sessionId) headers['Mcp-Session-Id'] = this._sessionId
    if (this._negotiatedProtocolVersion) headers['MCP-Protocol-Version'] = this._negotiatedProtocolVersion
    return this._applyOAuthHeader(headers)
  }

  /**
   * #6822: when an OAuth access token exists, replace ANY authorization header
   * the config carried (case-insensitively — a config `authorization` collides
   * with a fresh `Authorization`, sending TWO auth headers) with the OAuth
   * bearer, which is the fresher credential. Mutates + returns `headers`. When
   * there is no token, the config's own header (whatever its case) passes
   * through untouched.
   */
  _applyOAuthHeader(headers) {
    if (!this._accessToken) return headers
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === 'authorization') delete headers[key]
    }
    headers.Authorization = `Bearer ${this._accessToken}`
    return headers
  }

  /**
   * #6822: build the 401/407 error, capturing the `WWW-Authenticate` header so the
   * OAuth flow can discover the resource metadata. The header names only public
   * discovery URLs (never a token), so retaining it is safe.
   */
  _oauthError(res, status) {
    const err = new Error(`MCP server ${this.name} requires OAuth (HTTP ${status})`)
    err._oauthRequired = true
    try { err._wwwAuthenticate = res?.headers?.get?.('www-authenticate') || null } catch { err._wwwAuthenticate = null }
    return err
  }

  async _checkStatus(res, method) {
    const status = res.status
    if (status >= 200 && status < 300) return
    // Non-2xx: no throw path below ever reads the body, so cancel/drain it
    // first — an unread Streamable-HTTP response body keeps its stream/socket
    // dangling (a leaked handle, the #6835 hang class), and for the legacy SSE
    // call sites the caller's own `_discardBody(res)` never runs once we throw.
    // _discardBody wraps its own work in try/catch, so this drain can never
    // throw-and-mask the status error we raise below.
    await this._discardBody(res)
    if (status === 401 || status === 407) {
      throw this._oauthError(res, status)
    }
    // #6834: with redirect:'manual' a 3xx surfaces here as-is. Refuse it
    // explicitly — following would replay our credentialed headers against
    // whatever origin the Location header names.
    if (status >= 300 && status < 400) {
      throw new Error(`MCP server ${this.name} HTTP ${status} redirect on ${method} — refused (redirects are not followed)`)
    }
    if (status === 404) {
      // #6835: a 404 means our Streamable HTTP session id is no longer valid —
      // the server GC'd the session (a real long-lived-session scenario). Drop
      // the stale id and, if this happened mid-session (live READY client with a
      // held session), tear the client down to DEAD. See _expireSession.
      this._expireSession(method)
    }
    throw new Error(`MCP server ${this.name} HTTP ${status} on ${method}`)
  }

  /**
   * #6835: handle a 404 (Streamable HTTP session expiry). Always drops the stale
   * session id. When it fired on a LIVE session (state READY with a session id we
   * were echoing), the server has GC'd our session server-side — leaving the
   * client READY would keep the fleet advertising tools that now silently 404 on
   * every call (the zombie). The remote transport has no lazy re-handshake
   * (single-connect model, #6821), so tear the client down to DEAD: the fleet
   * drops its tools, matching the stdio restart-exhaustion contract; recovery is
   * a session restart or a server re-enable (which rebuilds a fresh client).
   *
   * A stateless server (never issued a session id) keeps the prior per-call
   * behaviour — a lone 404 there stays READY and the next call retries, mirroring
   * the transient-network-blip handling.
   */
  _expireSession(method) {
    const wasLive = this._state === MCP_STATES.READY && this._sessionId != null
    this._sessionId = null
    if (!wasLive) return
    this._log.warn(`MCP server ${this.name}: Streamable HTTP session expired (HTTP 404 on ${method}) — marking the server dead`)
    // Abort any other in-flight requests against the now-dead session so no
    // reader/stream lingers past the transition (the request that observed the
    // 404 has already resolved; aborting its controller is a no-op). Clear the
    // set after aborting — mirroring destroy() — so the DEAD transition retains
    // no now-aborted controllers and a later destroy() repeats no abort work.
    for (const c of this._controllers) { try { c.abort() } catch { /* already settled */ } }
    this._controllers.clear()
    this._toDead()
  }

  async _discardBody(res) {
    try {
      if (res?.body && typeof res.body.cancel === 'function') await res.body.cancel()
      else if (res && typeof res.arrayBuffer === 'function') await res.arrayBuffer()
    } catch { /* nothing to drain */ }
  }

  _rejectAllPending(err) {
    for (const settle of this._pending.values()) {
      try { settle({ id: null, error: { message: err.message } }) } catch { /* already settled */ }
    }
    this._pending.clear()
  }

  _toDead() {
    if (this._state === MCP_STATES.DEAD) return
    this._tools = []
    // #6823: parity with the stdio client — a dead remote server contributes
    // zero prompts/resources.
    this._prompts = []
    this._resources = []
    this._rejectAllPending(new Error('MCP remote client dead'))
    this._setState(MCP_STATES.DEAD)
    this.emit('dead')
  }

  _setState(next) {
    if (this._state === next) return
    const prev = this._state
    this._state = next
    this.emit('state', { prev, next })
  }
}

/**
 * Pick the transport for a parsed MCP server config (#6821). A `url` selects
 * the remote (Streamable HTTP / SSE) client; otherwise the stdio child-process
 * client. Keeps byok-mcp-fleet.js transport-agnostic — it just calls this.
 */
export function createMcpClient(config, opts = {}) {
  const isRemote = typeof config?.url === 'string' && config.url.length > 0
  return isRemote ? new MCPRemoteClient(config, opts) : new MCPClient(config, opts)
}
