import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, realpathSync, symlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'

import { PermissionManager } from '../src/permission-manager.js'
import { createPermissionHandler, evaluateHookFloorRequest } from '../src/ws-permissions.js'
import { isInsideSessionScope } from '../src/permission-floor.js'
import { SYMLINK_SUPPORTED, SKIP_NO_SYMLINK } from './helpers/symlink-support.js'

/**
 * acceptEdits approves a file tool without a prompt only when every target
 * resolves inside the session's working directory; a target outside it prompts.
 * Both pipelines: the in-process PermissionManager, and the hook, which asks
 * the daemon through POST /permission-floor. auto is unchanged.
 */

const __dirname = dirname(fileURLToPath(import.meta.url))
const hookPath = join(__dirname, '../hooks/permission-hook.sh')
const silentLog = { info() {}, warn() {}, debug() {}, error() {} }
const HOOK_SECRET = 'scope-test-hook-secret'

let sandbox
let project
let outside

before(() => {
  sandbox = realpathSync.native(mkdtempSync(join(tmpdir(), 'accept-edits-scope-')))
  project = join(sandbox, 'project')
  outside = join(sandbox, 'elsewhere')
  mkdirSync(join(project, 'src'), { recursive: true })
  mkdirSync(outside, { recursive: true })
  if (SYMLINK_SUPPORTED) {
    symlinkSync(outside, join(project, 'link-out'))
    // A leaf symlink whose target does not exist yet, outside the project.
    symlinkSync(join(outside, 'missing.txt'), join(project, 'dangling'))
    // link-ab/.. is the project as written, and project/a on disk, where `out`
    // leads out of the project.
    mkdirSync(join(project, 'a', 'b'), { recursive: true })
    symlinkSync(join(project, 'a', 'b'), join(project, 'link-ab'))
    symlinkSync(outside, join(project, 'a', 'out'))
  }
})
after(() => rmSync(sandbox, { recursive: true, force: true }))

async function inProcessPrompts(tool, input, mode, rules) {
  const pm = new PermissionManager({ log: silentLog, cwd: project })
  if (rules) pm.setRules(rules)
  const events = []
  pm.on('permission_request', (d) => events.push(d))
  const p = pm.handlePermission(tool, input, null, mode)
  const prompted = events.length === 1
  if (prompted) pm.respondToPermission(events[0].requestId, 'deny')
  const result = await p
  pm.destroy()
  if (!prompted) assert.equal(result.behavior, 'allow')
  return prompted
}

const OUTSIDE_ROWS = () => [
  ['Write', { file_path: join(outside, 'a.txt'), content: 'x' }],
  ['Edit', { file_path: join(outside, 'a.txt'), old_string: 'a', new_string: 'b' }],
  ['Read', { file_path: join(outside, 'a.txt') }],
  ['NotebookEdit', { notebook_path: join(outside, 'n.ipynb'), new_source: 'x' }],
  ['Write', { file_path: '../elsewhere/a.txt', content: 'x' }],
  ['Glob', { pattern: '**/*', path: outside }],
  ['Glob', { pattern: `${outside}/**` }],
  ['Glob', { pattern: '../**/*' }],
  ['Grep', { pattern: 'x', path: outside }],
  ['Grep', { pattern: 'x', glob: '../**' }],
  ['apply_patch', { file_path: project, changes: [{ path: join(outside, 'a.txt'), kind: 'add' }] }],
  ['apply_patch', { file_path: project, changes: [{ path: join(project, 'a.txt'), kind: { type: 'update', move_path: join(outside, 'a.txt') } }] }],
  // The tool, not this check, expands these, so they are never judged inside.
  ['Write', { file_path: '~/a.txt', content: 'x' }],
  ['Read', { file_path: '~' }],
  ['Write', { file_path: '$HOME/a.txt', content: 'x' }],
  ['Write', { file_path: '${HOME}/a.txt', content: 'x' }],
  ['Edit', { file_path: 'src/%USERPROFILE%/a.txt', old_string: 'a', new_string: 'b' }],
  ['Grep', { pattern: 'x', path: '~/src' }],
  ['Glob', { pattern: '~/**' }],
  ['Glob', { pattern: '{src,../elsewhere}/*' }],
  ['Glob', { pattern: 'src/$HOME/*' }],
  // A present path field that is not a string.
  ['Read', { file_path: 5 }],
  ['Write', { file_path: ['src/a.js'], content: 'x' }],
  ['Write', { file_path: 'src/a.js', path: { x: 1 }, content: 'x' }],
  ['Grep', { pattern: 'x', path: 7 }],
]

const INSIDE_ROWS = () => [
  ['Write', { file_path: join(project, 'src', 'a.js'), content: 'x' }],
  ['Edit', { file_path: 'src/a.js', old_string: 'a', new_string: 'b' }],
  ['Read', { file_path: 'src/a.js' }],
  ['NotebookEdit', { notebook_path: 'n.ipynb', new_source: 'x' }],
  ['Glob', { pattern: '**/*.js' }],
  ['Grep', { pattern: 'x', path: 'src', glob: '*.js' }],
  ['apply_patch', { file_path: project, changes: [{ path: join(project, 'a.txt'), kind: { type: 'update', move_path: join(project, 'b.txt') } }] }],
  // Selectors are judged by resolved path segments.
  ['Glob', { pattern: `${project}/src/**/*.js` }],
  ['Glob', { pattern: 'release..notes.txt' }],
  ['Grep', { pattern: 'x', glob: 'docs/release..notes.md' }],
  ['Write', { file_path: 'release..notes.txt', content: 'x' }],
  ['Write', { file_path: 'price-$5.txt', content: 'x' }],
]

describe('acceptEdits, in process: targets outside the session directory prompt', () => {
  for (const [tool, input] of OUTSIDE_ROWS()) {
    it(`${tool} ${JSON.stringify(input).replaceAll(sandbox, '<sandbox>')} → prompt`, async () => {
      assert.equal(isInsideSessionScope(tool, input, project), false)
      assert.equal(await inProcessPrompts(tool, input, 'acceptEdits'), true)
    })
  }
  it('a path through a symlink inside the project that points outside → prompt', { skip: SYMLINK_SUPPORTED ? false : SKIP_NO_SYMLINK }, async () => {
    const input = { file_path: 'link-out/a.txt', content: 'x' }
    assert.equal(isInsideSessionScope('Write', input, project), false)
    assert.equal(await inProcessPrompts('Write', input, 'acceptEdits'), true)
  })
  it('a path that climbs back out through a symlink (link-out/../x) → prompt', { skip: SYMLINK_SUPPORTED ? false : SKIP_NO_SYMLINK }, async () => {
    const input = { file_path: 'link-out/../x.txt', content: 'x' }
    assert.equal(isInsideSessionScope('Write', input, project), false)
    assert.equal(await inProcessPrompts('Write', input, 'acceptEdits'), true)
  })
  it('a relative selector whose fixed part runs through a symlink out of the project → prompt', { skip: SYMLINK_SUPPORTED ? false : SKIP_NO_SYMLINK }, async () => {
    for (const [tool, input] of [['Glob', { pattern: 'link-out/*.txt' }], ['Grep', { pattern: 'x', glob: 'link-out/**/*.md' }], ['Glob', { pattern: '{src,link-out}/*' }]]) {
      assert.equal(isInsideSessionScope(tool, input, project), false, JSON.stringify(input))
      assert.equal(await inProcessPrompts(tool, input, 'acceptEdits'), true, JSON.stringify(input))
    }
  })
  it('a selector prefix is judged from the directory the search root names on disk', { skip: SYMLINK_SUPPORTED ? false : SKIP_NO_SYMLINK }, async () => {
    for (const [tool, input] of [['Glob', { path: 'link-ab/..', pattern: 'out/*' }], ['Grep', { pattern: 'x', path: 'link-ab/..', glob: 'out/**/*.md' }]]) {
      assert.equal(isInsideSessionScope(tool, input, project), false, JSON.stringify(input))
      assert.equal(await inProcessPrompts(tool, input, 'acceptEdits'), true, `acceptEdits ${JSON.stringify(input)}`)
      // auto is unchanged: an ordinary directory outside the project is allowed.
      assert.equal(await inProcessPrompts(tool, input, 'auto'), false, `auto ${JSON.stringify(input)}`)
    }
  })
  it('a dangling leaf symlink whose target is outside → prompt', { skip: SYMLINK_SUPPORTED ? false : SKIP_NO_SYMLINK }, async () => {
    const input = { file_path: 'dangling', content: 'x' }
    assert.equal(isInsideSessionScope('Write', input, project), false)
    assert.equal(await inProcessPrompts('Write', input, 'acceptEdits'), true)
  })
  it('a file tool with no target, or a malformed change list → prompt', async () => {
    assert.equal(await inProcessPrompts('Write', { content: 'x' }, 'acceptEdits'), true)
    assert.equal(await inProcessPrompts('apply_patch', { file_path: project, changes: [{ path: 'a.txt', kind: 'rename' }] }, 'acceptEdits'), true)
  })
})

describe('acceptEdits, in process: targets inside the session directory stay un-prompted', () => {
  for (const [tool, input] of INSIDE_ROWS()) {
    it(`${tool} ${JSON.stringify(input).replaceAll(sandbox, '<sandbox>')} → allowed`, async () => {
      assert.equal(isInsideSessionScope(tool, input, project), true)
      assert.equal(await inProcessPrompts(tool, input, 'acceptEdits'), false)
    })
  }
})

describe('an explicit allow rule is the user\'s grant and still answers for an outside target', () => {
  it('acceptEdits with a Write allow rule: Write outside → allowed', async () => {
    assert.equal(await inProcessPrompts('Write', { file_path: join(outside, 'a.txt'), content: 'x' }, 'acceptEdits', [{ tool: 'Write', decision: 'allow' }]), false)
  })
  it('control: without the rule it prompts', async () => {
    assert.equal(await inProcessPrompts('Write', { file_path: join(outside, 'a.txt'), content: 'x' }, 'acceptEdits'), true)
  })
})

describe('auto is unchanged: an ordinary file outside the session directory is allowed', () => {
  it('Write outside → allowed in auto', async () => {
    assert.equal(await inProcessPrompts('Write', { file_path: join(outside, 'a.txt'), content: 'x' }, 'auto'), false)
  })
})

describe('the hook floor probe applies the rule only when the hook asks for it', () => {
  const probe = (input, sessionScope) => evaluateHookFloorRequest({ tool_name: 'Write', tool_input: input }, project, { sessionScope }).floor
  it('outside: floored with the session scope, clear without', () => {
    assert.equal(probe({ file_path: join(outside, 'a.txt') }, true), true)
    assert.equal(probe({ file_path: join(outside, 'a.txt') }, false), false)
  })
  it('inside: clear either way', () => {
    assert.equal(probe({ file_path: join(project, 'a.txt') }, true), false)
  })
})

// ---------------------------------------------------------------------------
// The real hook script against the real handler over HTTP.
// ---------------------------------------------------------------------------

function runHook({ payload, port, mode }) {
  return new Promise((resolve, reject) => {
    const child = spawn('/bin/bash', [hookPath], {
      env: { PATH: process.env.PATH, CHROXY_PORT: String(port), CHROXY_HOOK_SECRET: HOOK_SECRET, CHROXY_PERMISSION_MODE: mode },
    })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => child.kill('SIGKILL'), 15000)
    child.stdout.on('data', (c) => { stdout += c.toString() })
    child.stderr.on('data', (c) => { stderr += c.toString() })
    child.on('error', reject)
    child.on('close', (status, signal) => {
      clearTimeout(timer)
      if (signal || status !== 0) reject(new Error(`hook exited uncleanly (status=${status}, signal=${signal})\nstderr: ${stderr}`))
      else resolve(JSON.parse(stdout.trim()).hookSpecificOutput)
    })
    child.stdin.end(JSON.stringify(payload))
  })
}

async function startDaemon({ floorResponse } = {}) {
  const stats = { floorRequests: 0, scopedFloorRequests: 0, prompts: 0 }
  let handler
  handler = createPermissionHandler({
    sendFn: () => {},
    broadcastFn: (msg) => {
      if (msg?.type !== 'permission_request') return
      stats.prompts++
      setTimeout(() => handler.resolvePermission(msg.requestId, 'deny'), 0)
    },
    validateBearerAuth: () => true,
    validateHookAuth: () => true,
    pushManager: null,
    pendingPermissions: new Map(),
    permissionSessionMap: new Map(),
    getSessionManager: () => null,
    pairingManager: null,
    findSessionByHookSecret: (secret) => (secret === HOOK_SECRET ? { session: { cwd: project }, sessionId: 'sess-1' } : null),
  })
  const server = createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/permission-floor') {
      stats.floorRequests++
      if (req.headers['x-chroxy-floor-scope'] === 'session') stats.scopedFloorRequests++
      if (floorResponse) {
        req.resume()
        req.on('end', () => floorResponse(res))
        return
      }
      handler.handlePermissionFloorCheck(req, res)
      return
    }
    if (req.method === 'POST' && req.url === '/permission') {
      handler.handlePermissionRequest(req, res)
      return
    }
    res.writeHead(404)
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

// The hook is a bash script; the other cases above run on every platform.
describe('permission-hook.sh in acceptEdits: the session-directory rule holds on the hook path', { skip: process.platform === 'win32' && 'spawns hooks/permission-hook.sh via /bin/bash' }, () => {
  let daemon
  before(async () => { daemon = await startDaemon() })
  after(async () => { await daemon.close() })

  const payload = (tool, input) => ({ tool_name: tool, tool_input: input, cwd: project })

  it('Write outside the session directory → routed to a prompt', async () => {
    const before = daemon.stats.prompts
    const out = await runHook({ payload: payload('Write', { file_path: join(outside, 'a.txt'), content: 'x' }), port: daemon.port, mode: 'acceptEdits' })
    assert.equal(daemon.stats.prompts, before + 1)
    assert.equal(out.permissionDecision, 'deny')
  })

  it('Read outside the session directory → routed to a prompt', async () => {
    const before = daemon.stats.prompts
    await runHook({ payload: payload('Read', { file_path: join(outside, 'a.txt') }), port: daemon.port, mode: 'acceptEdits' })
    assert.equal(daemon.stats.prompts, before + 1)
  })

  it('Write inside the session directory → allowed with no prompt, after a scoped probe', async () => {
    const before = { prompts: daemon.stats.prompts, scoped: daemon.stats.scopedFloorRequests }
    const out = await runHook({ payload: payload('Write', { file_path: join(project, 'src', 'a.js'), content: 'x' }), port: daemon.port, mode: 'acceptEdits' })
    assert.equal(out.permissionDecision, 'allow')
    assert.equal(daemon.stats.prompts, before.prompts)
    assert.equal(daemon.stats.scopedFloorRequests, before.scoped + 1)
  })

  it('auto: Write outside the session directory is still allowed', async () => {
    const before = daemon.stats.prompts
    const out = await runHook({ payload: payload('Write', { file_path: join(outside, 'a.txt'), content: 'x' }), port: daemon.port, mode: 'auto' })
    assert.equal(out.permissionDecision, 'allow')
    assert.equal(daemon.stats.prompts, before)
  })
})

describe('permission-hook.sh in acceptEdits: a floor probe that fails routes to a prompt', { skip: process.platform === 'win32' && 'spawns hooks/permission-hook.sh via /bin/bash' }, () => {
  const insideWrite = () => ({ tool_name: 'Write', tool_input: { file_path: join(project, 'src', 'a.js'), content: 'x' }, cwd: project })
  const cases = [
    ['429', (res) => { res.writeHead(429, { 'Content-Type': 'application/json' }); res.end('{"error":"rate limited"}') }],
    ['a body that is not JSON', (res) => { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('floor false') }],
    ['an empty body', (res) => { res.writeHead(200); res.end() }],
  ]
  for (const [label, floorResponse] of cases) {
    it(`${label} → prompt, not allowed`, async () => {
      const daemon = await startDaemon({ floorResponse })
      try {
        const out = await runHook({ payload: insideWrite(), port: daemon.port, mode: 'acceptEdits' })
        assert.equal(daemon.stats.floorRequests, 1)
        assert.equal(daemon.stats.prompts, 1)
        assert.notEqual(out.permissionDecision, 'allow')
      } finally {
        await daemon.close()
      }
    })
  }
  it('the daemon is not reachable → not allowed', async () => {
    const probe = createServer()
    await new Promise((r) => probe.listen(0, r))
    const port = probe.address().port
    await new Promise((r) => probe.close(r))
    const out = await runHook({ payload: insideWrite(), port, mode: 'acceptEdits' })
    assert.notEqual(out.permissionDecision, 'allow')
  })
})
