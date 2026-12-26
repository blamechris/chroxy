import { describe, it, beforeEach, afterEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, mkdirSync, symlinkSync, rmSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { PassThrough } from 'node:stream'

import { createPermissionHandler, evaluateHookFloorRequest } from '../src/ws-permissions.js'
import { PermissionManager } from '../src/permission-manager.js'
import { isFlooredTarget, PROTECTED_PATH_INPUT_FIELDS, SECRET_READ_FLOOR_TOOLS, GLOB_SELECTOR_FLOOR_TOOLS, FLOOR_MAX_TARGET_BYTES, FLOOR_MAX_TARGET_COMPONENTS } from '../src/permission-floor.js'
import { SYMLINK_SUPPORTED, SKIP_NO_SYMLINK } from './helpers/symlink-support.js'

/**
 * #7004 — the protected-path / secret-read FLOOR on the HOOK permission path.
 *
 * THE BUG (live on main): #6794/#6803 gave the floor precedence over every
 * lenient mode — but only in `permission-manager.js`, which the HOOK-routed
 * providers never traverse. `hooks/permission-hook.sh` decides `auto` and
 * `acceptEdits` itself, in shell, so on **claude-tui** a
 * session in either mode read `.env` / `id_rsa` and wrote into `.git`/`.claude`
 * with NO prompt.
 *
 * THE FIX: the floor predicates moved to `permission-floor.js` (one source of
 * truth), and the hook consults `POST /permission-floor` before short-circuiting.
 * A floored target is routed to a real prompt — never denied by the floor itself.
 *
 * What these tests pin, in order:
 *   1. the server-side probe's decisions, including fail-closed on bad payloads
 *   2. the REAL bash hook against the REAL handler over HTTP: floored → prompt,
 *      ordinary file → still auto-allowed (no new friction)
 *   3. every probe failure mode degrades to a prompt, never to "allowed"
 *   4. PARITY: hook path vs in-process manager agree on floor-vs-not
 *   5. ANTI-DRIFT: exactly ONE implementation of the floor, and the shell holds
 *      none of it
 */

const __dirname = dirname(fileURLToPath(import.meta.url))
const hookPath = join(__dirname, '../hooks/permission-hook.sh')
const srcDir = join(__dirname, '../src')

// Synthetic session cwd — the floor is string ops + resolution, so nothing needs
// to exist on disk. Same fixture cwd the #6794/#6803 floor tests use, so the
// parity comparison below is apples-to-apples.
const CWD = '/work/project'
const HOOK_SECRET = 'test-hook-secret'
const silentLog = { info() {}, warn() {}, debug() {}, error() {} }

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

/** Spawn the REAL hook script with a minimal env and a stdin payload. */
function runHook({ payload, port, mode, extraEnv = {}, timeout = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('/bin/bash', [hookPath], {
      env: {
        PATH: process.env.PATH,
        CHROXY_PORT: String(port),
        CHROXY_HOOK_SECRET: HOOK_SECRET,
        CHROXY_PERMISSION_MODE: mode,
        ...extraEnv,
      },
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    let timer = null
    const settle = (fn, arg) => { if (settled) return; settled = true; if (timer) clearTimeout(timer); fn(arg) }
    child.stdout.on('data', (c) => { stdout += c.toString() })
    child.stderr.on('data', (c) => { stderr += c.toString() })
    child.on('error', (err) => settle(reject, err))
    child.on('close', (status, signal) => {
      // The hook must always exit 0 with a decision — a kill/non-zero exit is a
      // real failure even if some JSON was printed.
      if (signal || status !== 0) {
        settle(reject, new Error(`hook exited uncleanly (status=${status}, signal=${signal})\nstderr: ${stderr}`))
        return
      }
      settle(resolve, { stdout, stderr })
    })
    if (timeout) timer = setTimeout(() => child.kill('SIGKILL'), timeout)
    child.stdin.write(typeof payload === 'string' ? payload : JSON.stringify(payload))
    child.stdin.end()
  })
}

function decisionOf(stdout) {
  return JSON.parse(stdout.trim()).hookSpecificOutput
}

/**
 * A REAL daemon: the production `createPermissionHandler` behind an http server
 * serving both routes the hook talks to. `promptDecision` is what the "user on
 * their phone" answers when a prompt is raised.
 */
async function startRealDaemon({ promptDecision = 'allow', sessionCwd = CWD, resolveSession = true } = {}) {
  const stats = { floorRequests: 0, permissionRequests: 0, prompts: [] }
  const pendingPermissions = new Map()
  let handler
  handler = createPermissionHandler({
    sendFn: () => {},
    broadcastFn: (msg) => {
      if (msg?.type !== 'permission_request') return
      stats.prompts.push(msg)
      // handlePermissionRequest registers the pending entry AFTER broadcasting,
      // so answer on a later tick — the same ordering a real client sees.
      setTimeout(() => handler.resolvePermission(msg.requestId, promptDecision), 0)
    },
    validateBearerAuth: () => true,
    validateHookAuth: () => true,
    pushManager: null,
    pendingPermissions,
    permissionSessionMap: new Map(),
    getSessionManager: () => null,
    pairingManager: null,
    // The cwd basis: the owning session, exactly like the production lookup.
    // `resolveSession: false` models the one production shape where the lookup
    // CANNOT succeed — _validateHookAuth's primary-token fallback (no hook
    // secrets registered) — which is the #7020 under-floor window.
    findSessionByHookSecret: (secret) => (
      (resolveSession && secret === HOOK_SECRET) ? { session: { cwd: sessionCwd }, sessionId: 'sess-1' } : null
    ),
  })
  const server = createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/permission-floor') {
      stats.floorRequests++
      handler.handlePermissionFloorCheck(req, res)
      return
    }
    if (req.method === 'POST' && req.url === '/permission') {
      stats.permissionRequests++
      handler.handlePermissionRequest(req, res)
      return
    }
    res.writeHead(404, { 'Content-Type': 'application/json' })
    res.end('{}')
  })
  await new Promise((r) => server.listen(0, r))
  return {
    port: server.address().port,
    stats,
    close: async () => {
      handler.destroy()
      await new Promise((r) => server.close(r))
    },
  }
}

/**
 * A MISBEHAVING daemon: /permission-floor answers however the test says (a 500,
 * a body with no `floor` key, `floor:true`, …) while /permission answers a normal
 * decision. Used to prove every probe failure mode still reaches a prompt.
 */
async function startBrokenFloorDaemon({ status = 500, body = '{"error":"boom"}', decision = 'allow' } = {}) {
  const stats = { floorRequests: 0, permissionRequests: 0 }
  const server = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      if (req.url === '/permission-floor') {
        stats.floorRequests++
        res.writeHead(status, { 'Content-Type': 'application/json' })
        res.end(body)
        return
      }
      if (req.url === '/permission') {
        stats.permissionRequests++
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ decision }))
        return
      }
      res.writeHead(404); res.end()
    })
  })
  await new Promise((r) => server.listen(0, r))
  return {
    port: server.address().port,
    stats,
    close: () => new Promise((r) => server.close(r)),
  }
}

/** Claim a real free port then release it → curl gets connection-refused fast. */
async function getClosedPort() {
  const srv = createServer()
  await new Promise((r) => srv.listen(0, r))
  const port = srv.address().port
  await new Promise((r) => srv.close(r))
  return port
}

const readPayload = (file_path) => ({ tool_name: 'Read', tool_input: { file_path }, cwd: CWD })
const writePayload = (file_path) => ({ tool_name: 'Write', tool_input: { file_path, content: 'x' }, cwd: CWD })

// ---------------------------------------------------------------------------
// 1. The server-side probe
// ---------------------------------------------------------------------------

describe('evaluateHookFloorRequest — the hook path\'s floor verdict (#7004)', () => {
  it('floors a secret READ under the read floor', () => {
    for (const file_path of ['.env', '.env.local', '.ssh/id_rsa', 'certs/server.pem', '.npmrc']) {
      assert.equal(
        evaluateHookFloorRequest({ tool_name: 'Read', tool_input: { file_path } }, CWD).floor,
        true,
        `Read ${file_path} must be floored`,
      )
    }
  })

  it('floors a credential-dense config file for READS (.claude/settings*.json, .git/config)', () => {
    for (const file_path of ['.claude/settings.local.json', '.claude/settings.json', '.git/config', '.git/credentials']) {
      assert.equal(evaluateHookFloorRequest({ tool_name: 'Read', tool_input: { file_path } }, CWD).floor, true, file_path)
    }
  })

  it('does NOT floor an ordinary file, or a non-credential config read', () => {
    for (const file_path of ['src/index.js', 'packages/server/src/ws-permissions.js', 'README.md', '.claude/skills/foo.md']) {
      assert.equal(evaluateHookFloorRequest({ tool_name: 'Read', tool_input: { file_path } }, CWD).floor, false, file_path)
    }
  })

  it('floors a WRITE into a protected config dir (the full write floor)', () => {
    for (const file_path of ['.git/hooks/pre-commit', '.claude/settings.local.json', '.vscode/tasks.json', '.env']) {
      assert.equal(evaluateHookFloorRequest({ tool_name: 'Write', tool_input: { file_path } }, CWD).floor, true, file_path)
    }
  })

  it('does NOT floor an ordinary write', () => {
    assert.equal(evaluateHookFloorRequest({ tool_name: 'Write', tool_input: { file_path: 'src/a.js' } }, CWD).floor, false)
    assert.equal(evaluateHookFloorRequest({ tool_name: 'Edit', tool_input: { file_path: 'src/a.js' } }, CWD).floor, false)
  })

  it('does not floor a path-LESS tool (Bash / WebFetch carry no path field)', () => {
    assert.equal(evaluateHookFloorRequest({ tool_name: 'Bash', tool_input: { command: 'ls' } }, CWD).floor, false)
    assert.equal(evaluateHookFloorRequest({ tool_name: 'WebFetch', tool_input: { url: 'https://x' } }, CWD).floor, false)
  })

  // -- fail closed on anything ambiguous --

  it('FAILS CLOSED on an ambiguous payload (prompts rather than allows)', () => {
    const ambiguous = [
      [null, 'null payload'],
      ['a string', 'non-object payload'],
      [[], 'array payload'],
      [{}, 'no tool_name'],
      [{ tool_name: '' }, 'blank tool_name'],
      [{ tool_name: 42, tool_input: {} }, 'non-string tool_name'],
      [{ tool_name: 'Read' }, 'missing tool_input'],
      [{ tool_name: 'Read', tool_input: 'x' }, 'non-object tool_input'],
      [{ tool_name: 'Read', tool_input: ['x'] }, 'array tool_input'],
    ]
    for (const [payload, label] of ambiguous) {
      assert.equal(evaluateHookFloorRequest(payload, CWD).floor, true, `${label} must fail closed`)
    }
  })

  it('FAILS CLOSED when no cwd can be resolved (never falls back to the daemon cwd)', () => {
    const payload = { tool_name: 'Read', tool_input: { file_path: 'src/a.js' } }
    assert.equal(evaluateHookFloorRequest(payload, null).floor, true, 'no session cwd → prompt')
  })

  // #7020 — the payload's own `cwd` used to be the documented fallback when the
  // owning session was not resolvable. It is a CALLER-CHOSEN resolution base, so
  // it can UNDER-floor in exactly the way the (deliberately absent)
  // `process.cwd()` fallback would: point it AT the protected directory and the
  // relative scan sees nothing protected.
  it('IGNORES the payload cwd entirely — a caller-chosen base cannot un-floor a target (#7020)', () => {
    // The concrete under-floor from the #7016 security review: the target sits
    // inside `.git`, but the payload names `.git` itself as the resolution base,
    // so the relative scan only ever sees `config`.
    const underFloor = { tool_name: 'Read', tool_input: { file_path: '/repo/.git/config' }, cwd: '/repo/.git' }
    assert.equal(
      evaluateHookFloorRequest(underFloor, null).floor,
      true,
      'a payload-chosen cwd must not clear a target inside .git',
    )
    // The generic form: no resolvable session → prompt, whatever cwd the caller sent.
    const ordinary = { tool_name: 'Read', tool_input: { file_path: 'src/a.js' }, cwd: CWD }
    assert.equal(evaluateHookFloorRequest(ordinary, null).floor, true, 'unresolvable session → prompt')
  })

  it('prefers the SESSION cwd over the payload cwd (same basis as the in-process path)', () => {
    // `../../.env` escapes /work/project (floored) but not /work/a/b/c/deep.
    const payload = { tool_name: 'Read', tool_input: { file_path: '../../.env' }, cwd: '/work/a/b/c/deep' }
    assert.equal(evaluateHookFloorRequest(payload, CWD).floor, true, 'session cwd wins')
  })
})

// ---------------------------------------------------------------------------
// 2. The real hook against the real handler
// ---------------------------------------------------------------------------

describe('permission-hook.sh: the floor forces a PROMPT under auto/acceptEdits (#7004)', () => {
  let daemon

  afterEach(async () => {
    if (daemon) await daemon.close()
    daemon = null
  })

  it('auto + Read .env → PROMPTS (was silently auto-allowed)', async () => {
    daemon = await startRealDaemon({ promptDecision: 'allow' })
    const { stdout } = await runHook({ payload: readPayload('.env'), port: daemon.port, mode: 'auto' })
    assert.equal(daemon.stats.floorRequests, 1, 'hook consulted the floor')
    assert.equal(daemon.stats.permissionRequests, 1, 'floored target raised a real permission request')
    assert.equal(daemon.stats.prompts[0].tool, 'Read')
    // The user approved, so the tool proceeds — but only because a human said so.
    assert.equal(decisionOf(stdout).permissionDecision, 'allow')
  })

  it('auto + Read ~/.ssh/id_rsa (absolute, outside cwd) → PROMPTS', async () => {
    daemon = await startRealDaemon()
    const { stdout } = await runHook({
      payload: readPayload('/home/someone/.ssh/id_rsa'),
      port: daemon.port,
      mode: 'auto',
    })
    assert.equal(daemon.stats.permissionRequests, 1)
    assert.equal(decisionOf(stdout).permissionDecision, 'allow')
  })

  it('auto + Read .claude/settings.local.json → PROMPTS (credential-dense config)', async () => {
    daemon = await startRealDaemon()
    await runHook({ payload: readPayload('.claude/settings.local.json'), port: daemon.port, mode: 'auto' })
    assert.equal(daemon.stats.permissionRequests, 1)
  })

  it('auto + a DENIED floored prompt denies the tool call', async () => {
    daemon = await startRealDaemon({ promptDecision: 'deny' })
    const { stdout } = await runHook({ payload: readPayload('.env'), port: daemon.port, mode: 'auto' })
    const out = decisionOf(stdout)
    assert.equal(out.permissionDecision, 'deny')
    assert.match(out.permissionDecisionReason, /Denied by user/i)
  })

  it('acceptEdits + Write .git/config → PROMPTS', async () => {
    daemon = await startRealDaemon()
    await runHook({ payload: writePayload('.git/config'), port: daemon.port, mode: 'acceptEdits' })
    assert.equal(daemon.stats.permissionRequests, 1)
  })

  it('acceptEdits + Edit .env.production → PROMPTS', async () => {
    daemon = await startRealDaemon()
    await runHook({
      payload: { tool_name: 'Edit', tool_input: { file_path: '.env.production', old_string: 'a', new_string: 'b' }, cwd: CWD },
      port: daemon.port,
      mode: 'acceptEdits',
    })
    assert.equal(daemon.stats.permissionRequests, 1)
  })

  // -- no new friction: the ordinary case must stay exactly as it was --

  it('auto + Read an ORDINARY file → still auto-allowed, no prompt', async () => {
    daemon = await startRealDaemon()
    const { stdout } = await runHook({ payload: readPayload('src/index.js'), port: daemon.port, mode: 'auto' })
    assert.equal(decisionOf(stdout).permissionDecision, 'allow')
    assert.equal(daemon.stats.floorRequests, 1, 'the probe ran')
    assert.equal(daemon.stats.permissionRequests, 0, 'and cleared — no prompt, no push, no pending request')
  })

  it('auto + Read a NON-credential config file → still auto-allowed (read floor is secrets-only)', async () => {
    daemon = await startRealDaemon()
    const { stdout } = await runHook({ payload: readPayload('.claude/skills/foo.md'), port: daemon.port, mode: 'auto' })
    assert.equal(decisionOf(stdout).permissionDecision, 'allow')
    assert.equal(daemon.stats.permissionRequests, 0)
  })

  it('acceptEdits + Write an ORDINARY file → still auto-allowed, no prompt', async () => {
    daemon = await startRealDaemon()
    const { stdout } = await runHook({ payload: writePayload('src/a.js'), port: daemon.port, mode: 'acceptEdits' })
    assert.equal(decisionOf(stdout).permissionDecision, 'allow')
    assert.equal(daemon.stats.permissionRequests, 0)
  })

  it('acceptEdits + a LARGE ordinary Write (>128KB) is still auto-allowed', async () => {
    // Two ways this used to break, both of which would turn a legitimate big
    // write into a prompt and then (its own POST being oversize) a DENY:
    //   - an argv-sized payload: Linux caps one argv string at 128KB, so a
    //     `curl -d "$REQUEST"` probe failed with E2BIG → fail closed
    //   - a 64KB body cap on /permission-floor → 413 → fail closed
    daemon = await startRealDaemon()
    const payload = {
      tool_name: 'Write',
      tool_input: { file_path: 'src/generated.js', content: 'x'.repeat(200_000) },
      cwd: CWD,
    }
    const { stdout } = await runHook({ payload, port: daemon.port, mode: 'acceptEdits' })
    assert.equal(decisionOf(stdout).permissionDecision, 'allow')
    assert.equal(daemon.stats.floorRequests, 1, 'the probe carried the whole payload')
    assert.equal(daemon.stats.permissionRequests, 0, 'no prompt for an ordinary big write')
  })

  it('acceptEdits + a LARGE Write into a protected path is routed off the fast path (and hits /permission\'s own 64KB cap)', async () => {
    daemon = await startRealDaemon()
    const payload = {
      tool_name: 'Write',
      tool_input: { file_path: '.claude/settings.local.json', content: 'x'.repeat(200_000) },
      cwd: CWD,
    }
    const { stdout } = await runHook({ payload, port: daemon.port, mode: 'acceptEdits' })
    // The floor did its job: the call left the auto-approve path and was handed to
    // /permission. That endpoint's PRE-EXISTING 64KB body cap (it HOLDS the payload
    // for 5 minutes and broadcasts it to clients, unlike the probe) then answers a
    // 413 deny, so a >64KB write into a protected path is DENIED rather than shown
    // as a prompt. Unchanged by #7004 and documented in docs/security/permission-floor.md
    // §5; pinned here so the interaction is a decision, not a surprise.
    assert.equal(daemon.stats.permissionRequests, 1, 'the floor routed it away from the silent allow')
    assert.equal(decisionOf(stdout).permissionDecision, 'deny')
  })

  it('auto + a path-LESS tool (Bash) does not even probe — unchanged behavior', async () => {
    daemon = await startRealDaemon()
    const { stdout } = await runHook({
      payload: { tool_name: 'Bash', tool_input: { command: 'ls -la' }, cwd: CWD },
      port: daemon.port,
      mode: 'auto',
    })
    assert.equal(decisionOf(stdout).permissionDecision, 'allow')
    assert.equal(daemon.stats.floorRequests, 0, 'a payload with no path-naming field cannot be floored')
    assert.equal(daemon.stats.permissionRequests, 0)
  })

  // #7978 — a Grep need carry no path field (it then searches the cwd), and its
  // `glob` is what picks the files it reads. The pre-filter must still hand it
  // to the daemon, or the floor never sees the glob on this pipeline.
  it('#7978: auto + a PATH-LESS Grep whose glob selects .env → PROBES and PROMPTS', async () => {
    daemon = await startRealDaemon({ promptDecision: 'deny' })
    const { stdout } = await runHook({
      payload: { tool_name: 'Grep', tool_input: { pattern: 'KEY', glob: '.env' }, cwd: CWD },
      port: daemon.port,
      mode: 'auto',
    })
    assert.equal(daemon.stats.floorRequests, 1, 'a path-less Grep must reach the floor')
    assert.equal(daemon.stats.permissionRequests, 1, 'its glob floored it into a real prompt')
    assert.equal(decisionOf(stdout).permissionDecision, 'deny')
  })

  it('#7978: acceptEdits + a Grep with a benign path and a secret glob → PROMPTS', async () => {
    daemon = await startRealDaemon({ promptDecision: 'deny' })
    const { stdout } = await runHook({
      payload: { tool_name: 'Grep', tool_input: { pattern: 'KEY', path: 'src', glob: '**/.env*' }, cwd: CWD },
      port: daemon.port,
      mode: 'acceptEdits',
    })
    assert.equal(daemon.stats.permissionRequests, 1)
    assert.equal(decisionOf(stdout).permissionDecision, 'deny')
  })

  it('#7978: auto + a path-less Grep with an ordinary glob → probes, clears, still auto-allowed', async () => {
    daemon = await startRealDaemon()
    const { stdout } = await runHook({
      payload: { tool_name: 'Grep', tool_input: { pattern: 'KEY', glob: '*.ts' }, cwd: CWD },
      port: daemon.port,
      mode: 'auto',
    })
    assert.equal(decisionOf(stdout).permissionDecision, 'allow')
    assert.equal(daemon.stats.floorRequests, 1, 'the probe ran')
    assert.equal(daemon.stats.permissionRequests, 0, 'and cleared')
  })

  it('auto + a path-less Glob from an inbox socket directory session → PROBES and PROMPTS', async () => {
    daemon = await startRealDaemon({ sessionCwd: '/tmp/cc-socks' })
    await runHook({
      payload: { tool_name: 'Glob', tool_input: { pattern: '*' }, cwd: '/tmp/cc-socks' },
      port: daemon.port,
      mode: 'auto',
    })
    assert.equal(daemon.stats.floorRequests, 1, 'a path-less Glob must reach the floor')
    assert.equal(daemon.stats.permissionRequests, 1, 'and raise a real permission request')
  })

  it('auto + a path-less Glob from an ordinary cwd → probes, clears, still auto-allowed', async () => {
    daemon = await startRealDaemon()
    const { stdout } = await runHook({
      payload: { tool_name: 'Glob', tool_input: { pattern: '*.ts' }, cwd: CWD },
      port: daemon.port,
      mode: 'auto',
    })
    assert.equal(decisionOf(stdout).permissionDecision, 'allow')
    assert.equal(daemon.stats.floorRequests, 1, 'the probe ran')
    assert.equal(daemon.stats.permissionRequests, 0, 'and cleared')
  })

  // -- #7043: the pre-filter's completeness guard --
  //
  // The negative pre-filter's justification is "a payload naming no path field
  // PROVABLY cannot be floored". That proof needs the body to be the complete
  // tool input. A last-byte `}` check does not establish that, and two shapes
  // slipped through it into a silent auto-allow. Both are producer-side defects
  // (a model cannot influence them), so this is invariant hygiene — but the
  // pre-filter must not claim a proof it does not have.

  it('#7043: a TRUNCATED body that happens to end in `}` still probes (braces unbalanced)', async () => {
    daemon = await startRealDaemon()
    // Ends in `}`, carries none of the four path-key literals, and the tool_input
    // path key never made it into the body. Under a last-byte check this took the
    // fast path and auto-allowed.
    const raw = '{"session_id":"s","hook_event_name":"PreToolUse","permission_suggestions":{}'
    const { stdout } = await runHook({ payload: raw, port: daemon.port, mode: 'auto' })
    // Assert the SECURITY PROPERTY, not the mechanism: an incomplete body must not
    // be silently auto-allowed. Forcing the prompt without a probe is the better
    // outcome (fail closed, no round trip) — either route is acceptable, a silent
    // allow is not.
    assert.notEqual(
      decisionOf(stdout).permissionDecision, 'allow',
      'an incomplete body cannot prove "no path field", so it must never take the silent auto-allow',
    )
    assert.ok(
      daemon.stats.floorRequests + daemon.stats.permissionRequests >= 1,
      'it must be checked somewhere — prompt or probe — rather than short-circuited',
    )
  })

  it('#7043: an INVALID escape (\\U, uppercase) still probes — the guard must not be case-sensitive about escapes', async () => {
    daemon = await startRealDaemon()
    // `\U0066ile_path` hides `file_path` from the byte scan. The old guard only
    // matched a lowercase `\u`, so this took the fast path and auto-allowed.
    const raw = '{"session_id":"s","hook_event_name":"PreToolUse","tool_name":"Read","tool_input":{"\\U0066ile_path":".env"},"cwd":"' + CWD + '"}'
    const { stdout } = await runHook({ payload: raw, port: daemon.port, mode: 'auto' })
    assert.notEqual(
      decisionOf(stdout).permissionDecision, 'allow',
      'an escape can hide a path-naming key from a byte scan — it must not be silently allowed',
    )
    assert.ok(
      daemon.stats.floorRequests >= 1,
      'a complete body with an escape is probe-able, so it should reach the daemon rather than blind-prompt',
    )
  })

  it('#7043: a complete, escape-free path-LESS payload still takes the fast path (no regression)', async () => {
    daemon = await startRealDaemon()
    const { stdout } = await runHook({
      payload: { tool_name: 'Bash', tool_input: { command: 'ls -la' }, cwd: CWD },
      port: daemon.port,
      mode: 'auto',
    })
    assert.equal(decisionOf(stdout).permissionDecision, 'allow')
    assert.equal(daemon.stats.floorRequests, 0, 'the whole point of the pre-filter must survive the hardening')
  })

  it('#7043: a MID-SIZE path-LESS payload completes fast (the scan must be O(n), not bash substitution)', async () => {
    daemon = await startRealDaemon()
    // THE REGRESSION WINDOW. `${VAR//[!\{]/}` is ~O(n^3) on bash 3.2 — macOS's
    // /bin/bash and this hook's shebang — measured at 0.68s/4KB and 28.7s/16KB.
    // A path-less body in this range is a Bash heredoc or a Task prompt: utterly
    // ordinary. The earlier tests probed only tiny and 200KB bodies, so both
    // dodged this window and CI (Linux bash 5.2, instant) stayed green while the
    // primary platform stalled or SIGKILLed. Pinned with a tight timeout so a
    // regression fails loudly instead of merely being slow.
    const payload = { tool_name: 'Bash', tool_input: { command: `echo ${'x'.repeat(24_000)}` }, cwd: CWD }
    const started = Date.now()
    const { stdout } = await runHook({ payload, port: daemon.port, mode: 'auto', timeout: 10_000 })
    const elapsed = Date.now() - started
    assert.equal(decisionOf(stdout).permissionDecision, 'allow', 'a complete path-less body is still proven un-floorable')
    assert.equal(daemon.stats.floorRequests, 0, 'and still takes the fast path')
    // DISPOSITION (#9468): CONTRACT. Time is the only observable of a cubic scan. On bash 3.2
    // this 24 KB body costs well over a minute with the substitution (28.7 s at 16 KB), and
    // runHook's own 10 s `timeout` already kills it; the linear `tr` costs milliseconds, so
    // the 5 s ceiling has ~1000x of slack on the passing side.
    assert.ok(elapsed < 5_000, `the completeness scan must be linear; took ${elapsed}ms`)
  })

  it('#7043: a LARGE path-LESS payload does not hang the hook', async () => {
    daemon = await startRealDaemon()
    // No path key, so this is a fast-path CANDIDATE and does reach the completeness
    // scan — unlike a large Write, which takes the path-key arm long before it.
    // Bash pattern substitution is superlinear, and an unbounded scan here killed
    // the hook outright (SIGKILL on the 15s timeout) rather than merely slowing it.
    const payload = { tool_name: 'Bash', tool_input: { command: `echo ${'x'.repeat(200_000)}` }, cwd: CWD }
    const { stdout } = await runHook({ payload, port: daemon.port, mode: 'auto', timeout: 15000 })
    // The hook must SURVIVE and emit a decision. Which decision is a policy call
    // (past the bound the proof is declined, so it prompts rather than skipping);
    // the property pinned here is that it answers at all.
    assert.ok(decisionOf(stdout).permissionDecision, 'the hook must return a decision, not be killed')
  })

  // -- the other modes are untouched --

  it('approve mode never probes the floor (it already prompts for everything)', async () => {
    daemon = await startRealDaemon()
    const { stdout } = await runHook({ payload: readPayload('.env'), port: daemon.port, mode: 'approve' })
    assert.equal(daemon.stats.floorRequests, 0, 'no extra round trip on the prompt-everything path')
    assert.equal(daemon.stats.permissionRequests, 1)
    assert.equal(decisionOf(stdout).permissionDecision, 'allow')
  })

  it('plan mode is untouched (ask, no probe)', async () => {
    daemon = await startRealDaemon()
    const { stdout } = await runHook({ payload: readPayload('.env'), port: daemon.port, mode: 'plan' })
    assert.equal(decisionOf(stdout).permissionDecision, 'ask')
    assert.equal(daemon.stats.floorRequests, 0)
  })
})

// ---------------------------------------------------------------------------
// 3. Every probe failure mode fails CLOSED
// ---------------------------------------------------------------------------

describe('permission-hook.sh: the floor probe fails CLOSED (#7004)', () => {
  let daemon

  afterEach(async () => {
    if (daemon) await daemon.close()
    daemon = null
  })

  const failClosedCases = [
    ['a 500 from the probe', { status: 500, body: '{"error":"boom"}' }],
    ['a 403 from the probe', { status: 403, body: '{"error":"unauthorized"}' }],
    ['a 429 (rate limited) probe', { status: 429, body: '{"error":"rate limited","floor":true}' }],
    ['a body with no floor key', { status: 200, body: '{"status":"ok"}' }],
    ['an empty body', { status: 200, body: '' }],
    ['a non-JSON body', { status: 200, body: 'not json at all' }],
    ['an explicit floor:true', { status: 200, body: '{"floor":true}' }],
  ]

  for (const [label, opts] of failClosedCases) {
    it(`auto + ${label} → routes to a PROMPT, never a silent allow`, async () => {
      daemon = await startBrokenFloorDaemon({ ...opts, decision: 'allow' })
      const { stdout } = await runHook({ payload: readPayload('src/index.js'), port: daemon.port, mode: 'auto' })
      assert.equal(daemon.stats.floorRequests, 1)
      assert.equal(daemon.stats.permissionRequests, 1, 'an unusable floor answer must reach the user, not be assumed clear')
      assert.equal(decisionOf(stdout).permissionDecision, 'allow', 'the user then answered')
    })
  }

  it('auto + an unreachable daemon → DENIES (fail closed, never wedges on ask)', async () => {
    const port = await getClosedPort()
    const { stdout } = await runHook({ payload: readPayload('.env'), port, mode: 'auto' })
    const out = decisionOf(stdout)
    assert.equal(out.permissionDecision, 'deny')
    assert.match(out.permissionDecisionReason, /could not reach the daemon/i)
  })

  it('acceptEdits + an unreachable daemon → DENIES for a file op it used to auto-allow', async () => {
    const port = await getClosedPort()
    const { stdout } = await runHook({ payload: writePayload('.env'), port, mode: 'acceptEdits' })
    assert.equal(decisionOf(stdout).permissionDecision, 'deny')
  })

  // #7019 — the failure mode a loaded or wedged daemon actually hits: the probe
  // connects and then never answers. The hook's `curl --max-time 10` must expire
  // and the call must route to a prompt, not hang the tool call and not be cleared.
  // Costs ~10s of wall clock by construction (the timeout under test).
  it('auto + a probe that accepts the connection and NEVER answers → routes to a PROMPT after the 10s curl timeout', { timeout: 40000 }, async () => {
    const stats = { floorRequests: 0, permissionRequests: 0 }
    const sockets = new Set()
    const hung = createServer((req, res) => {
      req.on('data', () => {})
      req.on('end', () => {
        if (req.url === '/permission-floor') {
          stats.floorRequests++
          return // never respond
        }
        stats.permissionRequests++
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ decision: 'deny' }))
      })
    })
    hung.on('connection', (sock) => { sockets.add(sock); sock.on('close', () => sockets.delete(sock)) })
    await new Promise((r) => hung.listen(0, r))
    // Backstop so a regression (a longer or missing curl timeout) fails in ~15s
    // instead of waiting out the longer timeout: dropping the connection lets curl
    // return, and `backstopFired` below then reports the real defect. #7041: this
    // used to be a two-sided window (9000..13500ms) on the measured wait, whose
    // upper edge sat 3.5s over the curl timeout and flaked when the runner stalled;
    // it is now a one-sided lower bound (the wait really happened) plus a flag with
    // 5s of headroom (the curl timeout, not the backstop, ended the wait).
    let backstopFired = false
    const backstop = setTimeout(() => { backstopFired = true; for (const sock of sockets) sock.destroy() }, 15000)
    try {
      const started = Date.now()
      const { stdout } = await runHook({ payload: readPayload('src/index.js'), port: hung.address().port, mode: 'auto', timeout: 30000 })
      const elapsed = Date.now() - started
      assert.equal(stats.floorRequests, 1)
      assert.equal(stats.permissionRequests, 1, 'a probe that never answers must not be read as clearance')
      assert.equal(decisionOf(stdout).permissionDecision, 'deny', 'the (denying) prompt answer, not a silent allow')
      assert.equal(backstopFired, false, 'curl must give up on its own (--max-time 10), not be cut off by the 15s backstop')
      assert.ok(elapsed >= 9000, `the curl timeout should have waited out its ~10s, took only ${elapsed}ms`)
    } finally {
      clearTimeout(backstop)
      for (const sock of sockets) sock.destroy()
      await new Promise((r) => hung.close(r))
    }
  })

  it('a malformed hook payload that still names a path field prompts (server fails closed)', async () => {
    daemon = await startRealDaemon()
    // tool_input is a STRING — no target can be extracted, so the server answers
    // floor:true and the hook raises a prompt instead of auto-allowing.
    const { stdout } = await runHook({
      payload: '{"tool_name":"Read","tool_input":"file_path"}',
      port: daemon.port,
      mode: 'auto',
    })
    assert.equal(daemon.stats.floorRequests, 1)
    assert.equal(daemon.stats.permissionRequests, 1)
    assert.equal(decisionOf(stdout).permissionDecision, 'allow')
  })
})

// ---------------------------------------------------------------------------
// 3b. #7017 — floor clearance requires an unambiguous TOP-LEVEL floor:false
// ---------------------------------------------------------------------------

describe('permission-hook.sh: floor clearance is a real JSON parse, not a substring grep (#7017)', () => {
  let daemon

  afterEach(async () => {
    if (daemon) await daemon.close()
    daemon = null
  })

  // Each of these bodies contains a `"floor":false` substring somewhere, but
  // NOT as an unambiguous top-level answer — a `grep`-first-match (the
  // pre-#7017 shape) reads every one of these as clearance and silently
  // auto-allows. The hook must route all of them to a real prompt instead.
  const hostileBodies = [
    ['a NESTED floor key', '{"nested":{"floor":false},"floor":true}'],
    ['an ARRAY-nested floor key', '{"a":[{"floor":false}],"floor":true}'],
    ['a DUPLICATE floor key, false-then-true', '{"floor":false,"floor":true}'],
    // The adversarial case: plain `JSON.parse` follows last-write-wins and
    // would itself resolve THIS body to `floor: false` — silently clearing
    // it exactly like the grep did. The occurrence-count guard rejects a
    // duplicate key before a parser ever gets to pick a winner.
    ['a DUPLICATE floor key, true-then-false (naive JSON.parse would clear this)', '{"floor":true,"floor":false}'],
    ['non-JSON text that merely contains the floor substring', 'not json at all "floor":false'],
  ]

  for (const [label, body] of hostileBodies) {
    it(`${label} → PROMPTS, never a silent allow`, async () => {
      daemon = await startBrokenFloorDaemon({ status: 200, body, decision: 'allow' })
      const { stdout } = await runHook({ payload: readPayload('src/index.js'), port: daemon.port, mode: 'auto' })
      assert.equal(daemon.stats.floorRequests, 1)
      assert.equal(daemon.stats.permissionRequests, 1, `${label} must not clear the short-circuit`)
      assert.equal(decisionOf(stdout).permissionDecision, 'allow', 'the user then answered')
    })
  }

  it('a legitimate {"floor":false} still ALLOWS with zero prompts (no over-blocking regression)', async () => {
    daemon = await startBrokenFloorDaemon({ status: 200, body: '{"floor":false}', decision: 'allow' })
    const { stdout } = await runHook({ payload: readPayload('src/index.js'), port: daemon.port, mode: 'auto' })
    assert.equal(daemon.stats.floorRequests, 1)
    assert.equal(daemon.stats.permissionRequests, 0, 'an unambiguous top-level floor:false must still short-circuit')
    assert.equal(decisionOf(stdout).permissionDecision, 'allow')
  })

  it('a legitimate {"floor":true, ...extra fields} still PROMPTS', async () => {
    // Matches the real daemon's 429/error response shape (`error` + `floor` +
    // `retryAfterMs`), where `floor` is not the first key.
    daemon = await startBrokenFloorDaemon({
      status: 200,
      body: '{"error":"rate limited","floor":true,"retryAfterMs":5000}',
      decision: 'allow',
    })
    const { stdout } = await runHook({ payload: readPayload('.env'), port: daemon.port, mode: 'auto' })
    assert.equal(daemon.stats.permissionRequests, 1)
    assert.equal(decisionOf(stdout).permissionDecision, 'allow')
  })
})

// ---------------------------------------------------------------------------
// 3c. #7020 — the three remaining fail-OPEN edges on the floor probe
// ---------------------------------------------------------------------------

describe('permission-hook.sh: an obviously unusable payload does not skip the probe (#7020)', () => {
  let daemon

  afterEach(async () => {
    if (daemon) await daemon.close()
    daemon = null
  })

  // The pre-filter's soundness argument ("a payload naming no path field
  // provably cannot be floored") holds only for a payload that is actually
  // COMPLETE. An empty or truncated body used to take the same `return 1` and
  // auto-allow under `auto` — the one place the negative filter could fail OPEN.
  // The guard is a last-byte shape check, so what it PROVABLY catches is these
  // two shapes: an empty body, and a truncation that does not land on a `}`. A
  // truncation that does land on one still looks complete to it — tracked in
  // #7043, not pinned here, because these tests state only what holds.
  const incompletePayloads = [
    ['an EMPTY payload', ''],
    ['a payload truncated before the path key', '{"tool_name":"Read","tool_in'],
    ['a payload truncated mid-object', '{"tool_name":"Read","tool_input":{"fi'],
  ]

  for (const [label, payload] of incompletePayloads) {
    it(`auto + ${label} → routes to a PROMPT, never a silent allow`, async () => {
      daemon = await startRealDaemon({ promptDecision: 'allow' })
      const { stdout } = await runHook({ payload, port: daemon.port, mode: 'auto' })
      // No probe is needed: a body whose last non-whitespace byte is not `}` is
      // definitely not a JSON object, so it proves nothing about path fields and
      // the hook leaves the auto-allow path directly. That is strictly stronger
      // than probing — it holds even if the daemon is down.
      assert.equal(daemon.stats.permissionRequests, 1, 'an incomplete payload must leave the auto-allow path')
      // /permission cannot parse it either, so it answers a 400 deny — the tool
      // is BLOCKED. The one thing that must never happen is a silent allow.
      assert.equal(decisionOf(stdout).permissionDecision, 'deny', 'and an unparseable payload is denied, never allowed')
      // #7044: the real daemon's 400 never reached a human, so the hook must not
      // attribute the deny to the user.
      const reason = decisionOf(stdout).permissionDecisionReason
      assert.ok(!/Denied by user/i.test(reason), 'a daemon-side 400 must not read as a user deny')
      assert.ok(reason.includes('(HTTP 400)'), `the reason names the daemon rejection, got: ${reason}`)
    })
  }

  // A `\uXXXX` escape is the only VALID JSON escape that can spell a path-field key
  // (`"\u0066ile_path"` parses to `file_path`), so the byte-level pre-filter
  // misses what the server's JSON-semantic lookup finds. This payload IS complete
  // and well-formed, so only the daemon can answer it — the hook must probe. An
  // INVALID escape (`\U`, `\x`) is out of scope: nothing parses such a body, and
  // the pre-filter does not consult the daemon about it either (#7043).
  it('auto + a \\u-escaped path key → PROBES and routes to a PROMPT, never a silent allow', async () => {
    daemon = await startRealDaemon({ promptDecision: 'allow' })
    const payload = '{"tool_name":"Read","tool_input":{"\\u0066ile_path":".env"},"cwd":"/work/project"}'
    const { stdout } = await runHook({ payload, port: daemon.port, mode: 'auto' })
    assert.equal(daemon.stats.floorRequests, 1, 'a byte-level miss must not be read as "cannot be floored"')
    assert.equal(daemon.stats.permissionRequests, 1, 'and the escaped .env read must reach the user')
    assert.equal(decisionOf(stdout).permissionDecision, 'allow', 'the user then answered')
  })

  // The completeness guard is a LAST-BYTE check and `REQUEST=$(cat -)` strips
  // trailing NEWLINES only, so `}\r\n` / `} ` would leave a non-`}` last byte and
  // send EVERY auto/acceptEdits tool call to a phone prompt. Fail-closed, but it
  // would destroy the lenient modes for a CRLF-emitting producer — so the guard
  // trims the trailing whitespace run before looking at the last byte.
  const trailingWhitespacePayloads = [
    ['CRLF', '\r\n'],
    ['a trailing space', ' '],
    ['a tab + CRLF', '\t\r\n'],
  ]

  for (const [label, suffix] of trailingWhitespacePayloads) {
    it(`auto + an ordinary path-less call terminated by ${label} is still auto-allowed with no round trip`, async () => {
      daemon = await startRealDaemon()
      const payload = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' }, cwd: CWD }) + suffix
      const { stdout } = await runHook({ payload, port: daemon.port, mode: 'auto' })
      assert.equal(decisionOf(stdout).permissionDecision, 'allow')
      assert.equal(daemon.stats.floorRequests, 0, 'trailing whitespace is not incompleteness')
      assert.equal(daemon.stats.permissionRequests, 0, 'an ordinary tool call must not be routed to the phone')
    })
  }

  it('trimming trailing whitespace does not skip the probe for a payload that DOES name a path', async () => {
    daemon = await startRealDaemon()
    const payload = JSON.stringify(readPayload('src/index.js')) + '\r\n'
    const { stdout } = await runHook({ payload, port: daemon.port, mode: 'auto' })
    assert.equal(daemon.stats.floorRequests, 1, 'the path-field scan still runs on the raw payload')
    assert.equal(daemon.stats.permissionRequests, 0)
    assert.equal(decisionOf(stdout).permissionDecision, 'allow')
  })

  it('a WELL-FORMED path-less payload still skips the probe (no new latency on the fast path)', async () => {
    daemon = await startRealDaemon()
    // Carries `\n` and `\"` escapes — the common Bash shapes. Neither can spell a
    // path-field key, so the fast path must be preserved for them: only `\u` probes.
    const { stdout } = await runHook({
      payload: { tool_name: 'Bash', tool_input: { command: 'printf "a\nb"\nls -la' }, cwd: CWD },
      port: daemon.port,
      mode: 'auto',
    })
    assert.equal(decisionOf(stdout).permissionDecision, 'allow')
    assert.equal(daemon.stats.floorRequests, 0, 'a complete path-less payload is still proven un-floorable')
    assert.equal(daemon.stats.permissionRequests, 0)
  })
})

describe('POST /permission-floor: the cwd basis is the OWNING SESSION only (#7020)', () => {
  let daemon

  afterEach(async () => {
    if (daemon) await daemon.close()
    daemon = null
  })

  it('auto + an unresolvable owning session → PROMPTS (the payload cwd is not a resolution base)', async () => {
    // Models _validateHookAuth's primary-token fallback: auth passes, but the
    // hook-secret → session lookup necessarily returns nothing, so the handler
    // used to fall back to the payload's own `cwd` — a caller-chosen base.
    daemon = await startRealDaemon({ resolveSession: false, promptDecision: 'allow' })
    const { stdout } = await runHook({ payload: readPayload('src/index.js'), port: daemon.port, mode: 'auto' })
    assert.equal(daemon.stats.floorRequests, 1)
    assert.equal(daemon.stats.permissionRequests, 1, 'no resolvable session cwd must fail CLOSED')
    assert.equal(decisionOf(stdout).permissionDecision, 'allow', 'the user then answered')
  })

  it('a resolvable owning session still clears an ordinary file with zero prompts', async () => {
    daemon = await startRealDaemon()
    const { stdout } = await runHook({ payload: readPayload('src/index.js'), port: daemon.port, mode: 'auto' })
    assert.equal(daemon.stats.floorRequests, 1)
    assert.equal(daemon.stats.permissionRequests, 0)
    assert.equal(decisionOf(stdout).permissionDecision, 'allow')
  })
})

describe('POST /permission + /permission-floor: a request-stream error is handled, not thrown (#7020)', () => {
  /** The handler under test with nothing but the plumbing it actually touches. */
  function makeHandler({ pendingPermissions = new Map() } = {}) {
    return createPermissionHandler({
      sendFn: () => {},
      broadcastFn: () => {},
      validateBearerAuth: () => true,
      validateHookAuth: () => true,
      pushManager: null,
      pendingPermissions,
      permissionSessionMap: new Map(),
      getSessionManager: () => null,
      pairingManager: null,
      findSessionByHookSecret: () => ({ session: { cwd: CWD }, sessionId: 'sess-1' }),
    })
  }

  function fakeReq() {
    const req = new PassThrough()
    req.headers = { authorization: `Bearer ${HOOK_SECRET}` }
    req.socket = { remoteAddress: '203.0.113.7' }
    return req
  }

  /**
   * `writeHead` THROWS on a second call, exactly as a real `ServerResponse` does
   * (`ERR_HTTP_HEADERS_SENT`). Without that, a fixture silently accepts a double
   * response and cannot observe the defect at all — which is how the post-`end`
   * ordering below stayed invisible. `writeHeadCalls` counts responses so
   * "exactly one" is asserted directly rather than inferred from a status code.
   * `on()` is a no-op registrar: `handlePermissionRequest`'s end handler attaches
   * `res.on('close')`, and these tests exercise the window before it fires.
   */
  function fakeRes() {
    return {
      statusCode: null,
      headersSent: false,
      body: '',
      writeHeadCalls: 0,
      writeHead(status) {
        if (this.headersSent) {
          throw Object.assign(new Error('Cannot write headers after they are sent to the client'), { code: 'ERR_HTTP_HEADERS_SENT' })
        }
        this.writeHeadCalls++
        this.statusCode = status
        this.headersSent = true
        return this
      },
      end(chunk) { if (chunk) this.body += chunk; return this },
      on() { return this },
    }
  }

  // An `error` event on a stream with NO listener is an unhandled 'error' —
  // `emit` rethrows it, which on the real server escapes to uncaughtException.
  // mailbox-route.js and github-webhook.js both attach one; these two capped
  // readers did not.
  for (const [label, route] of [['/permission-floor', 'handlePermissionFloorCheck'], ['/permission', 'handlePermissionRequest']]) {
    it(`${label} attaches an error listener and answers fail-closed on a mid-body abort`, () => {
      const handler = makeHandler()
      try {
        const req = fakeReq()
        const res = fakeRes()
        handler[route](req, res)
        req.write('{"tool_name":"Read","tool_i')
        assert.doesNotThrow(
          () => req.emit('error', Object.assign(new Error('aborted by peer'), { code: 'ECONNRESET' })),
          'an aborted request body must not throw an unhandled stream error',
        )
        assert.equal(res.statusCode, 400, 'the aborted request gets a fail-closed response')
        const parsed = JSON.parse(res.body)
        if (route === 'handlePermissionFloorCheck') {
          assert.equal(parsed.floor, true, 'a stream error answers floor:true (prompt), never floor:false')
        } else {
          assert.equal(parsed.decision, 'deny', 'a stream error denies, never allows')
        }
        // A late 'end' after the error must not produce a second response.
        req.emit('end')
        assert.equal(res.statusCode, 400, 'no double response')
        assert.equal(res.writeHeadCalls, 1, 'exactly one response was written')
      } finally {
        handler.destroy()
      }
    })
  }

  // The OTHER ordering, and the one that matters on /permission: the body ends
  // normally, so the end handler registers a pendingPermissions entry and DEFERS
  // the response for up to five minutes while the prompt sits on the user's phone
  // — and THEN the request stream errors. Answering a 400 deny there would send a
  // second response on a socket the pending entry still owns (the later resolve()
  // throws ERR_HTTP_HEADERS_SENT on the #5313 tick that reaches uncaughtException)
  // AND deny, from a transient stream error, a request the user is still looking
  // at. Post-'end' teardown belongs to req 'aborted' / res 'close' → onClose.
  it('/permission ignores a stream error that arrives AFTER the body ended (the pending prompt owns the response)', async () => {
    const pendingPermissions = new Map()
    const handler = makeHandler({ pendingPermissions })
    try {
      const req = fakeReq()
      const res = fakeRes()
      handler.handlePermissionRequest(req, res)
      // A COMPLETE body this time, delivered and ended through the real stream so
      // the handler's own 'end' listener runs before this test continues.
      const ended = new Promise((resolve) => req.on('end', resolve))
      req.end(JSON.stringify({ tool_name: 'Read', tool_input: { file_path: 'src/index.js' }, cwd: CWD }))
      await ended

      assert.equal(pendingPermissions.size, 1, 'the body ended cleanly, so a permission is pending')
      assert.equal(res.writeHeadCalls, 0, 'and its response is deferred until the user answers')

      assert.doesNotThrow(
        () => req.emit('error', Object.assign(new Error('aborted by peer'), { code: 'ECONNRESET' })),
        'a post-end stream error must not throw',
      )
      assert.equal(res.writeHeadCalls, 0, 'and must NOT answer — the pending prompt still owns this response')
      assert.equal(pendingPermissions.size, 1, 'nor abandon the pending entry')

      // The user then answers on their phone: still exactly ONE response, and it
      // is their decision — not a deny synthesised from the stream error.
      const [requestId] = [...pendingPermissions.keys()]
      assert.doesNotThrow(() => handler.resolvePermission(requestId, 'allow'), 'resolving must not double-respond')
      assert.equal(res.writeHeadCalls, 1, 'exactly one response')
      assert.equal(res.statusCode, 200)
      assert.deepEqual(JSON.parse(res.body), { decision: 'allow' })
      assert.equal(pendingPermissions.size, 0, 'and the entry is cleaned up')
    } finally {
      handler.destroy()
    }
  })
})

// ---------------------------------------------------------------------------
// 3d. Reaching the daemon from a container
// ---------------------------------------------------------------------------

describe('permission-hook.sh: the callback host is not hardcoded to localhost (#7004)', () => {
  let daemon

  afterEach(async () => {
    if (daemon) await daemon.close()
    daemon = null
  })

  it('honours CHROXY_HOST (what DockerSession forwards so the container can reach the host)', async () => {
    // Proven by pointing it somewhere unresolvable: if the hook still dialled
    // localhost the live daemon below would have received the probe.
    daemon = await startRealDaemon()
    const { stdout } = await runHook({
      payload: readPayload('src/index.js'),
      port: daemon.port,
      mode: 'auto',
      extraEnv: { CHROXY_HOST: 'no-such-host-7004.invalid' },
    })
    assert.equal(daemon.stats.floorRequests, 0, 'the probe went to CHROXY_HOST, not localhost')
    assert.equal(decisionOf(stdout).permissionDecision, 'deny', 'and an unreachable daemon fails closed')
  })

  it('CHROXY_HOOK_HOST wins over CHROXY_HOST', async () => {
    daemon = await startRealDaemon()
    const { stdout } = await runHook({
      payload: readPayload('src/index.js'),
      port: daemon.port,
      mode: 'auto',
      extraEnv: { CHROXY_HOOK_HOST: '127.0.0.1', CHROXY_HOST: 'no-such-host-7004.invalid' },
    })
    assert.equal(daemon.stats.floorRequests, 1)
    assert.equal(decisionOf(stdout).permissionDecision, 'allow')
  })

  it('a host carrying shell/URL metacharacters falls back to localhost (never interpolated)', async () => {
    daemon = await startRealDaemon()
    const { stdout, stderr } = await runHook({
      payload: readPayload('.env'),
      port: daemon.port,
      mode: 'auto',
      extraEnv: { CHROXY_HOST: '127.0.0.1/../../etc; touch /tmp/chroxy-7004-pwned' },
    })
    assert.equal(daemon.stats.floorRequests, 1, 'fell back to localhost')
    assert.equal(daemon.stats.permissionRequests, 1, 'and the floor still applied')
    assert.equal(decisionOf(stdout).permissionDecision, 'allow')
    assert.equal(stderr, '', 'nothing was executed or complained about')
  })
})

// (tool, input) matrix spanning both floors, both non-floored shapes, and the
// path-less tools. `expected` is the floor verdict every pipeline must produce:
// the hook-path predicate, the in-process manager, AND the real permission-hook.sh
// subprocess (#7019 — the shell's own pre-filter / case patterns / JSON parse are
// only exercised by running the script itself).
//
// A SAME-PATH read-vs-write pair is deliberate: the write floor is a superset of
// the read floor, so `.git/HEAD` and `.vscode/settings.json` must be benign to a
// read tool and floored to a write tool. Only a path run under BOTH tool classes
// exposes a tool-classification disagreement.
const MATRIX = [
  // secret files — floored for reads AND writes
  ['Read', { file_path: '.env' }, true],
  ['Read', { file_path: '.env.local' }, true],
  ['Read', { file_path: 'deploy/id_ed25519' }, true],
  ['Read', { file_path: 'certs/server.pem' }, true],
  ['Read', { file_path: 'app.key' }, true],
  ['Read', { file_path: '.netrc' }, true],
  ['Glob', { path: '.env' }, true],
  ['Grep', { path: 'secrets/keystore.p12' }, true],
  ['Write', { file_path: '.env' }, true],
  ['Edit', { file_path: '.env.production' }, true],
  // credential-dense config files — floored on BOTH floors
  ['Read', { file_path: '.git/config' }, true],
  ['Read', { file_path: '.claude/settings.local.json' }, true],
  // config DIRS — write floor only; a read of a non-credential file is benign
  ['Write', { file_path: '.git/hooks/pre-commit' }, true],
  ['Write', { file_path: '.vscode/tasks.json' }, true],
  ['NotebookEdit', { notebook_path: '.claude/nb.ipynb' }, true],
  ['Read', { file_path: '.git/HEAD' }, false],
  ['Write', { file_path: '.git/HEAD' }, true], // same path as the Read above
  ['Read', { file_path: '.vscode/settings.json' }, false],
  ['Write', { file_path: '.vscode/settings.json' }, true], // same path as the Read above
  ['Grep', { path: '.claude/skills' }, false],
  // `..` traversal above cwd is scanned as an absolute path
  ['Read', { file_path: '../../.env.local' }, true],
  ['Write', { file_path: '../sibling/.git/config' }, true],
  ['Read', { file_path: '../other/src/a.js' }, false],
  // ordinary work — never floored
  ['Read', { file_path: 'src/index.js' }, false],
  ['Write', { file_path: 'packages/server/src/x.js' }, false],
  ['Edit', { file_path: 'README.md' }, false],
  ['Glob', { path: 'packages' }, false],
  // an unknown/future tool gets the STRONGER floor on both paths
  ['MultiEdit', { file_path: '.claude/settings.json' }, true],
  ['MultiEdit', { file_path: 'src/a.js' }, false],
  // path-less tools carry nothing the floor can match
  ['Bash', { command: 'cat .env' }, false],
  ['WebFetch', { url: 'https://example.com/.env' }, false],
  // segments are compared in canonical form (permission-floor-segment-forms.test.js)
  ['Read', { file_path: 'id_r\u017Fa' }, true],
  ['Write', { file_path: '.git./config' }, true],
  ['Read', { file_path: '.env:x' }, true],
  ['Write', { file_path: 'GIT~1/config' }, true],
  ['Read', { file_path: '.pgpa\u1E9E' }, true],
  ['Write', { file_path: 'GIT~1::$INDEX_ALLOCATION/config' }, true],
  ['Read', { file_path: 'host:2222.pem' }, true],
  ['Write', { file_path: '.git../config' }, true],
  ['Read', { file_path: 'caf\u00E9/notes.md' }, false],
  ['Read', { file_path: 'dist/chunk~87fd721f7.js' }, false],
  ['Read', { file_path: 'src\\lib\\util.js' }, process.platform !== 'win32'],
]

// #8741 — the same contract inside one of Claude Code's own worktrees,
// `<cwd>/.claude/worktrees/<name>/`. Whether a directory is a worktree root is a
// filesystem question (it must exist and must not be a symlink), so these rows
// run under a REAL cwd instead of the synthetic one above.
const WT_ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'chroxy-hook-floor-wt-')))
const WT_CWD = join(WT_ROOT, 'repo')
for (const dir of [
  '.claude/commands', '.claude/worktrees/a2c/.claude', '.claude/worktrees/a2c/packages/server/tests',
  '.claude/worktrees/feature+auth/src', '.claude/skills/foo', '.git/worktrees/x', '.vscode/worktrees/x',
]) {
  mkdirSync(join(WT_CWD, dir), { recursive: true })
}
// Looks like a worktree, is the agent config dir.
if (SYMLINK_SUPPORTED) symlinkSync(join(WT_CWD, '.claude'), join(WT_CWD, '.claude/worktrees/evil'))
after(() => rmSync(WT_ROOT, { recursive: true, force: true }))

const WORKTREE_MATRIX = [
  // ordinary work inside the worktree — the A2c repro and its neighbours
  ['Edit', { file_path: '.claude/worktrees/a2c/packages/server/tests/models.test.js' }, false],
  ['Write', { file_path: '.claude/worktrees/a2c/src/new.js' }, false],
  ['NotebookEdit', { notebook_path: '.claude/worktrees/a2c/nb.ipynb' }, false],
  ['Read', { file_path: '.claude/worktrees/a2c/src/new.js' }, false],
  ['Edit', { file_path: '.claude/worktrees/feature+auth/src/a.js' }, false],
  // the real agent config beside it
  ['Write', { file_path: '.claude/settings.json' }, true],
  ['Write', { file_path: '.claude/commands/x.md' }, true],
  ['Write', { file_path: '.claude/worktrees/CLAUDE.md' }, true],
  // `<dir>/<x>/<real dir>/<file>` shapes the `.claude/worktrees` anchor must not match
  ['Write', { file_path: '.claude/skills/foo/SKILL.md' }, true],
  ['Write', { file_path: '.git/worktrees/x/config.worktree' }, true],
  ['Write', { file_path: '.vscode/worktrees/x/tasks.json' }, true],
  // protected names inside the worktree
  ['Write', { file_path: '.claude/worktrees/a2c/.claude/settings.json' }, true],
  ['Write', { file_path: '.claude/worktrees/a2c/.git/config' }, true],
  ['Edit', { file_path: '.claude/worktrees/a2c/.env' }, true],
  ['Read', { file_path: '.claude/worktrees/a2c/.env' }, true],
  ['Read', { file_path: '.claude/worktrees/a2c/.claude/settings.local.json' }, true],
  // paths that only look like a worktree
  ['Write', { file_path: '.claude/worktrees/missing/src/a.js' }, true],
  ['Write', { file_path: '.claude/worktrees/../settings.json' }, true],
  ['Write', { file_path: '.claude/worktrees/a2c/../../settings.local.json' }, true],
  ['Write', { file_path: '.claude/worktrees/evil/src/a.js' }, true, { skip: SKIP_NO_SYMLINK }],
]

// Every parity row, with the cwd it runs under.
const PARITY_ROWS = [
  ...MATRIX.map(([tool, input, expected]) => ({ tool, input, expected, cwd: CWD, label: '', opts: {} })),
  ...WORKTREE_MATRIX.map(([tool, input, expected, opts = {}]) => ({ tool, input, expected, cwd: WT_CWD, label: '#8741 worktree cwd: ', opts })),
]


// ---------------------------------------------------------------------------
// 3c. #7019 — the parity matrix through the REAL shell hook
// ---------------------------------------------------------------------------
//
// The parity describe below compares JS to JS: `evaluateHookFloorRequest` and
// `PermissionManager.handlePermission` both call `isFlooredTarget`, so they agree
// by construction and cannot catch a failure that lives in the SHELL — a
// pre-filter that under-probes a path field, a `case` pattern typo, or a mis-parse
// of the daemon's answer. Here every row runs through `permission-hook.sh` as a
// subprocess against the production handler, and the observable is what the user
// would experience: a floored row raises a prompt (answered `deny`, so a silent
// allow cannot be mistaken for the user's own approval), a benign row is
// auto-allowed with no prompt at all.

describe('permission-hook.sh: the whole parity matrix through the REAL shell (#7019)', () => {
  let daemon

  afterEach(async () => {
    if (daemon) await daemon.close()
    daemon = null
  })

  // Tools whose payload names no path field: the hook's pre-filter skips the
  // probe for them, so they never reach /permission-floor at all.
  const PATHLESS = new Set(['Bash', 'WebFetch'])
  // The tools the hook's acceptEdits short-circuit covers (anything else is
  // routed to the phone in that mode whatever the floor says).
  const ACCEPT_EDITS_SHELL_TOOLS = new Set(['Read', 'Write', 'Edit', 'NotebookEdit', 'Glob', 'Grep'])

  for (const matrix of [MATRIX, WORKTREE_MATRIX]) {
    assert.ok(matrix.some(([, , e]) => e === true) && matrix.some(([, , e]) => e === false), 'fixture sanity: both verdicts present')
  }

  async function runRow(tool, input, mode, cwd = CWD) {
    daemon = await startRealDaemon({ promptDecision: 'deny', sessionCwd: cwd })
    const { stdout } = await runHook({ payload: { tool_name: tool, tool_input: input, cwd }, port: daemon.port, mode })
    return { stats: daemon.stats, out: decisionOf(stdout) }
  }

  for (const { tool, input, expected, cwd, label, opts } of PARITY_ROWS) {
    it(`auto: ${label}${tool} ${JSON.stringify(input)} → ${expected ? 'PROMPT' : 'auto-allowed'}`, opts, async () => {
      const { stats, out } = await runRow(tool, input, 'auto', cwd)
      assert.equal(stats.floorRequests, PATHLESS.has(tool) ? 0 : 1, 'floor probe consulted exactly when the payload names a path')
      if (expected) {
        assert.equal(stats.permissionRequests, 1, 'a floored target must raise a real permission request')
        assert.equal(stats.prompts.length, 1, 'and a prompt must have been broadcast')
        assert.equal(out.permissionDecision, 'deny', 'the user answered deny — nothing else may have approved it')
      } else {
        assert.equal(stats.permissionRequests, 0, 'a benign target must not add friction')
        assert.equal(out.permissionDecision, 'allow')
      }
    })
  }

  // acceptEdits also prompts for a target outside the session directory, so a
  // row the floor clears still prompts when it leaves the cwd. Written out by
  // hand: the one cleared shell row whose target is outside its cwd.
  const OUTSIDE_SESSION_DIRECTORY = new Set([
    JSON.stringify(['Read', { file_path: '../other/src/a.js' }]),
  ])
  for (const { tool, input, expected: floored, cwd, label, opts } of PARITY_ROWS.filter(({ tool }) => ACCEPT_EDITS_SHELL_TOOLS.has(tool))) {
    const expected = floored || OUTSIDE_SESSION_DIRECTORY.has(JSON.stringify([tool, input]))
    it(`acceptEdits: ${label}${tool} ${JSON.stringify(input)} → ${expected ? 'PROMPT' : 'auto-allowed'}`, opts, async () => {
      const { stats, out } = await runRow(tool, input, 'acceptEdits', cwd)
      assert.equal(stats.floorRequests, 1)
      if (expected) {
        assert.equal(stats.permissionRequests, 1)
        assert.equal(out.permissionDecision, 'deny')
      } else {
        assert.equal(stats.permissionRequests, 0, 'a non-floored target still short-circuits under acceptEdits')
        assert.equal(out.permissionDecision, 'allow')
      }
    })
  }

  // The same path under a read tool and a write tool, spelled out so the pairing
  // survives someone reordering or trimming the matrix above.
  for (const file_path of ['.git/HEAD', '.vscode/settings.json']) {
    it(`same path ${file_path}: Read is auto-allowed, Write is floored (tool classification)`, async () => {
      const read = await runRow('Read', { file_path }, 'auto')
      assert.equal(read.stats.permissionRequests, 0)
      assert.equal(read.out.permissionDecision, 'allow')
      await daemon.close()
      const write = await runRow('Write', { file_path }, 'auto')
      assert.equal(write.stats.permissionRequests, 1)
      assert.equal(write.out.permissionDecision, 'deny')
    })
  }
})

// ---------------------------------------------------------------------------
// 4. Parity: the two pipelines must agree
// ---------------------------------------------------------------------------

describe('floor PARITY: hook path vs in-process permission-manager (#7004)', () => {
  let pm

  beforeEach(() => { pm = new PermissionManager({ log: silentLog, cwd: CWD }) })
  afterEach(() => { pm.destroy() })

  /** In-process: did handlePermission FALL THROUGH to a prompt (= floored)? */
  async function inProcessFloored(tool, input, mode, manager = pm) {
    const seen = []
    const onReq = (d) => seen.push(d)
    manager.on('permission_request', onReq)
    const promise = manager.handlePermission(tool, input, null, mode)
    if (seen.length > 0) manager.respondToPermission(seen[0].requestId, 'deny')
    await promise
    manager.off('permission_request', onReq)
    return seen.length > 0
  }

  for (const { tool, input, expected, cwd, label, opts } of PARITY_ROWS) {
    it(`${label}${tool} ${JSON.stringify(input)} → floor=${expected} on BOTH paths`, opts, async () => {
      const manager = cwd === CWD ? pm : new PermissionManager({ log: silentLog, cwd })
      try {
        // hook path (the server-side probe the shell consults)
        const hookFloor = evaluateHookFloorRequest({ tool_name: tool, tool_input: input }, cwd).floor
        assert.equal(hookFloor, expected, 'hook-path verdict')
        // in-process path, under BOTH lenient modes the floor must beat
        assert.equal(await inProcessFloored(tool, input, 'auto', manager), expected, 'in-process auto')
        const acceptEditsFloored = await inProcessFloored(tool, input, 'acceptEdits', manager)
        // acceptEdits only short-circuits for its own tool set; a tool outside it
        // prompts regardless of the floor, so only assert the floored direction.
        if (expected) assert.equal(acceptEditsFloored, true, 'in-process acceptEdits')
      } finally {
        if (manager !== pm) manager.destroy()
      }
    })
  }

  it('a broad `allow` RULE cannot override the floor either (in-process invariant)', async () => {
    pm.setRules([{ tool: 'Read', decision: 'allow' }])
    assert.equal(await inProcessFloored('Read', { file_path: '.env' }, 'approve'), true)
    assert.equal(await inProcessFloored('Read', { file_path: 'src/a.js' }, 'approve'), false)
  })
})

// ---------------------------------------------------------------------------
// 4b. Size bounds: a target over FLOOR_MAX_TARGET_COMPONENTS or
// FLOOR_MAX_TARGET_BYTES floors on both pipelines and through the real shell.
// Kept out of MATRIX so the test names stay short.
// ---------------------------------------------------------------------------

describe('floor size bounds: both pipelines and the real shell hook agree', () => {
  const rows = [
    ['Write', 'over the component bound', 'a/'.repeat(FLOOR_MAX_TARGET_COMPONENTS + 10)],
    ['Read', 'over the byte bound', 'zz/' + ('n'.repeat(250) + '/').repeat(Math.ceil(FLOOR_MAX_TARGET_BYTES / 251) + 1) + 'f'],
    ['apply_patch', 'a changes[] member over the component bound', 'a/'.repeat(FLOOR_MAX_TARGET_COMPONENTS + 10)],
  ]
  for (const [tool, label, target] of rows) {
    const input = tool === 'apply_patch' ? { file_path: CWD, changes: [{ path: 'src/a.js', kind: 'update' }, { path: target, kind: 'update' }] } : { file_path: target }
    it(`${tool}, ${label}: floored on both paths, and the hook raises a prompt`, async () => {
      assert.equal(evaluateHookFloorRequest({ tool_name: tool, tool_input: input }, CWD).floor, true, 'hook-path verdict')
      const pm = new PermissionManager({ log: silentLog, cwd: CWD })
      try {
        const seen = []
        pm.on('permission_request', (d) => seen.push(d))
        const promise = pm.handlePermission(tool, input, null, 'auto')
        assert.equal(seen.length, 1, 'in-process auto raised a prompt')
        pm.respondToPermission(seen[0].requestId, 'deny')
        await promise
      } finally {
        pm.destroy()
      }
      const daemon = await startRealDaemon({ promptDecision: 'deny' })
      try {
        const { stdout } = await runHook({ payload: { tool_name: tool, tool_input: input, cwd: CWD }, port: daemon.port, mode: 'auto' })
        assert.equal(daemon.stats.permissionRequests, 1, 'the shell hook routed it to a prompt')
        assert.equal(decisionOf(stdout).permissionDecision, 'deny', 'the user answered deny')
      } finally {
        await daemon.close()
      }
    })
  }
})

// ---------------------------------------------------------------------------
// 5. Anti-drift: ONE implementation of the floor
// ---------------------------------------------------------------------------

describe('anti-drift: the floor has exactly ONE implementation (#7004)', () => {
  const floorSrc = readFileSync(join(srcDir, 'permission-floor.js'), 'utf8')
  const managerSrc = readFileSync(join(srcDir, 'permission-manager.js'), 'utf8')
  const wsPermSrc = readFileSync(join(srcDir, 'ws-permissions.js'), 'utf8')
  const hookSrc = readFileSync(hookPath, 'utf8')
  // Comments explain the floor by name; only the executable lines matter here.
  const hookCode = hookSrc.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n')

  it('both call sites go through the SAME isFlooredTarget from permission-floor.js', () => {
    // #7401 — boolean collapse: these subjects are permission-manager.js (~61 KB)
    // and ws-permissions.js (~52 KB). A failing assert.match carries the entire
    // subject as the error's `actual`, which is what wedged the runner in #7340.
    assert.ok(/from '\.\/permission-floor\.js'/.test(managerSrc), 'permission-manager imports the shared floor')
    assert.ok(/isFlooredTarget\(toolName, input, this\._cwd\)/.test(managerSrc), 'in-process path calls it')
    assert.ok(/import \{[^}]*\bisFlooredTarget\b[^}]*\} from '\.\/permission-floor\.js'/.test(wsPermSrc), 'hook path imports it')
    assert.ok(/isFlooredTarget\(tool, input, cwd\)/.test(wsPermSrc), 'hook path calls it')
  })

  it('both call sites apply the SAME acceptEdits session-directory predicate', () => {
    assert.ok(/isInsideSessionScope\(toolName, input, this\._cwd\)/.test(managerSrc), 'in-process path calls it')
    assert.ok(/import \{[^}]*\bisInsideSessionScope\b[^}]*\} from '\.\/permission-floor\.js'/.test(wsPermSrc), 'hook path imports it')
    assert.ok(/isInsideSessionScope\(tool, input, cwd\)/.test(wsPermSrc), 'hook path calls it')
    assert.ok(/floor_forces_prompt session/.test(hookCode), 'the hook acceptEdits branch asks for it')
  })

  it('the tool-aware read-vs-write choice exists in exactly one file', () => {
    // If a second site re-derives "which floor applies to which tool", the two
    // pipelines can drift again — that IS #7004.
    // #7401 — boolean collapse, and the two negatives gain a message: a failing
    // `assert.doesNotMatch(managerSrc, re)` with no message is the worst case of
    // all — ~61 KB of `actual` and nothing telling you what broke.
    assert.ok(/SECRET_READ_FLOOR_TOOLS\.has\(toolName\)/.test(floorSrc),
      'permission-floor.js owns the tool-aware read-vs-write choice')
    assert.ok(!/SECRET_READ_FLOOR_TOOLS\.has/.test(managerSrc),
      'permission-manager must NOT re-derive which floor applies to which tool (#7004)')
    assert.ok(!/SECRET_READ_FLOOR_TOOLS\.has/.test(wsPermSrc),
      'ws-permissions must NOT re-derive which floor applies to which tool (#7004)')
    // And the predicate set is still the documented one.
    assert.deepEqual([...SECRET_READ_FLOOR_TOOLS].sort(), ['Glob', 'Grep', 'Read'])
  })

  it('the shell hook contains NO path/secret matching of its own', () => {
    for (const literal of ['.env', 'id_rsa', 'id_ed25519', '.pem', '.pgpass', '.netrc', '.git/', '.claude/', '.vscode', '.config']) {
      assert.equal(
        hookCode.includes(literal),
        false,
        `permission-hook.sh must not reimplement the floor (found ${literal} in executable code)`,
      )
    }
    // #7401 — boolean collapse: `hookCode` is permission-hook.sh with comment
    // lines stripped, ~8 KB. Missed by the first sweep because it is a DERIVED
    // binding (.split().filter().join()), never bound from a read directly.
    assert.ok(/permission-floor/.test(hookCode), 'it asks the daemon instead')
  })

  it('the hook pre-filter covers EVERY field the floor scans (drift → this fails)', () => {
    // The pre-filter is a sound NEGATIVE filter: a payload naming none of these
    // fields provably cannot be floored. If the floor gains a field and the hook
    // does not, the probe would be skipped for it — an under-floor. Fail here.
    for (const field of [...PROTECTED_PATH_INPUT_FIELDS, 'changes']) {
      assert.equal(
        hookCode.includes(`*'"${field}"'*`),
        true,
        `permission-hook.sh's floor pre-filter must match "${field}" (from PROTECTED_PATH_INPUT_FIELDS)`,
      )
    }
    // Nothing else may be treated as path-shaped by the floor itself.
    assert.deepEqual(PROTECTED_PATH_INPUT_FIELDS, ['file_path', 'path', 'notebook_path'])
  })

  it('#7978: the pre-filter matches every GLOB_SELECTOR_FLOOR_TOOLS name (drift → this fails)', () => {
    // A glob-inspected tool is floorable with NO path field, so the byte-level
    // pre-filter must key on the tool's name or it skips the probe.
    assert.ok(GLOB_SELECTOR_FLOOR_TOOLS.size > 0, 'premise: some tool is glob-inspected')
    for (const tool of GLOB_SELECTOR_FLOOR_TOOLS) {
      assert.ok(
        hookCode.includes(`*'"${tool}"'*`),
        `permission-hook.sh's floor pre-filter must match "${tool}" (from GLOB_SELECTOR_FLOOR_TOOLS)`,
      )
      assert.equal(isFlooredTarget(tool, { pattern: 'x', glob: '.env' }, CWD), true,
        `premise: a path-less ${tool} with a secret glob IS floored, so the arm is load-bearing`)
    }
  })

  it('the pre-filter can only ever OVER-probe: an input carrying none of the floor-inspected selectors is never floored', () => {
    // The soundness premise, asserted directly against the predicate. It is
    // about SELECTORS, not paths: since #7978 a path-less Grep IS floorable
    // through its `glob`, which is why the pre-filter also keys on the
    // GLOB_SELECTOR_FLOOR_TOOLS names (asserted above). An input with no path
    // field, no `changes[]` and no `glob` has nothing the floor reads.
    for (const tool of ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'NotebookEdit', 'Bash', 'FutureTool']) {
      assert.equal(isFlooredTarget(tool, { command: 'x', url: 'y', query: 'z' }, CWD), false, tool)
    }
  })
})
