// #9529: Codex target + worktree flag pins.
//
//   - Codex install/uninstall: shape, trust-free, async/timeout, idempotent
//   - install -> uninstall is BYTE-identical for BOTH targets (Claude
//     settings.json and Codex hooks.json), including files that already hold
//     other hooks on the same events; absent stays absent
//   - emit --source selects the envelope source (allow-list only)
//   - PermissionRequest / Interrupt mapping; privacy (no tool_input, prompt,
//     last_assistant_message or transcript_path ever in the POST body)
//   - the bin never writes to stdout for any event
//
// Everything runs on temp paths + env-injected files; nothing real is touched.

import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildEnvelope, resolveSource, runEmit } from '../src/emit.js'
import {
  CLAUDE_TARGET,
  CODEX_HOOK_EVENTS,
  CODEX_TARGET,
  HOOK_EVENTS,
  addOwnHooks,
  defaultCodexHooksPath,
  installHooks,
  uninstallHooks,
} from '../src/installer.js'
import { EMITTERS } from '../src/emitters.js'

const BIN_PATH = fileURLToPath(new URL('../bin/chroxy-hooks.js', import.meta.url))
const BIN = '/opt/somewhere/chroxy/packages/claude-hooks/bin/chroxy-hooks.js'
const NODE = '/usr/local/bin/node'
const NOW = 1_700_000_000_000
// Fixtures live under os.tmpdir(), which is /tmp on Linux and would classify as
// a temp cwd and be suppressed. Point the temp-prefix list at a path no fixture
// is under so the suite behaves the same on every OS.
const NO_TMP = { CHROXY_HOOKS_TMP_PREFIXES: '/chroxy-nonexistent-tmp' }

const tempDir = (p) => mkdtempSync(join(tmpdir(), p))
const pretty = (x) => JSON.stringify(x, null, 2) + '\n'

const FOREIGN = {
  SessionStart: [{ hooks: [{ type: 'command', command: '/Users/x/skill-check.sh' }] }],
  Stop: [{ matcher: 'x', hooks: [{ type: 'command', command: '/Users/x/stop.sh', timeout: 3 }] }],
  PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: '/Users/x/guard.sh' }] }],
}

describe('Codex target registration', () => {
  it('registers exactly the Codex events with the codex-hooks source flag', () => {
    const out = addOwnHooks({}, { nodePath: NODE, binPath: BIN, target: CODEX_TARGET })
    assert.deepEqual(Object.keys(out.hooks), CODEX_HOOK_EVENTS)
    for (const event of CODEX_HOOK_EVENTS) {
      assert.equal(out.hooks[event].length, 1)
      assert.equal('matcher' in out.hooks[event][0], false, `${event} has no matcher`)
      const [entry] = out.hooks[event][0].hooks
      assert.equal(entry.type, 'command')
      assert.ok(entry.command.endsWith(' --source codex-hooks'), `${event} carries the source flag`)
    }
  })

  it('runs everything async with a timeout except SessionEnd (sync, timeout 2)', () => {
    const out = addOwnHooks({}, { nodePath: NODE, binPath: BIN, target: CODEX_TARGET })
    for (const event of CODEX_HOOK_EVENTS) {
      const [entry] = out.hooks[event][0].hooks
      if (event === 'SessionEnd') {
        assert.equal(entry.timeout, 2)
        assert.equal('async' in entry, false)
      } else {
        assert.equal(entry.async, true, `${event} is async`)
        assert.equal(typeof entry.timeout, 'number')
      }
    }
  })

  it('leaves the Claude registration exactly as before (no new events, no source flag)', () => {
    const out = addOwnHooks({}, { nodePath: NODE, binPath: BIN })
    assert.deepEqual(Object.keys(out.hooks), HOOK_EVENTS)
    assert.equal('PermissionRequest' in out.hooks, false)
    assert.equal('Interrupt' in out.hooks, false)
    assert.equal(JSON.stringify(out).includes('--source'), false)
    assert.equal(JSON.stringify(out).includes('async'), false)
  })

  it('is idempotent and writes no trust state', () => {
    const dir = tempDir('codex-idem-')
    const path = join(dir, 'hooks.json')
    installHooks({ settingsPath: path, nodePath: NODE, binPath: BIN, target: CODEX_TARGET })
    const first = readFileSync(path, 'utf-8')
    installHooks({ settingsPath: path, nodePath: NODE, binPath: BIN, target: CODEX_TARGET })
    assert.equal(readFileSync(path, 'utf-8'), first)
    assert.deepEqual(Object.keys(JSON.parse(first)), ['hooks'])
    assert.equal(existsSync(join(dir, 'config.toml')), false)
  })
})

describe('Codex handler timeouts', () => {
  it('pins Interrupt at 3 s async and SessionEnd at 2 s sync (the Codex maxima)', () => {
    const out = addOwnHooks({}, { nodePath: NODE, binPath: BIN, target: CODEX_TARGET })
    const [interrupt] = out.hooks.Interrupt[0].hooks
    assert.equal(interrupt.timeout, 3)
    assert.equal(interrupt.async, true)
    const [end] = out.hooks.SessionEnd[0].hooks
    assert.equal(end.timeout, 2)
    assert.equal('async' in end, false)
    for (const event of CODEX_HOOK_EVENTS) {
      const [entry] = out.hooks[event][0].hooks
      assert.ok(entry.timeout <= (event === 'Interrupt' || event === 'SessionEnd' ? 3 : 5), event)
    }
  })
})

describe('pre-existing empty files', () => {
  for (const [label, target, file] of [['Claude', CLAUDE_TARGET, 'settings.json'], ['Codex', CODEX_TARGET, 'hooks.json']]) {
    for (const original of ['{}\n', '{"hooks":{}}\n']) {
      it(`${label}: ${original.trim()} is deleted after install then uninstall (not restored)`, () => {
        const path = join(tempDir('empty-'), file)
        writeFileSync(path, original)
        installHooks({ settingsPath: path, nodePath: NODE, binPath: BIN, target })
        uninstallHooks({ settingsPath: path })
        assert.equal(existsSync(path), false)
      })
    }
  }
})

describe('defaultCodexHooksPath', () => {
  it('prefers CHROXY_HOOKS_CODEX_PATH, then $CODEX_HOME, then ~/.codex', () => {
    assert.equal(defaultCodexHooksPath({ CHROXY_HOOKS_CODEX_PATH: '/a/h.json', CODEX_HOME: '/b' }), '/a/h.json')
    assert.equal(defaultCodexHooksPath({ CODEX_HOME: '/b' }), join('/b', 'hooks.json'))
    assert.ok(defaultCodexHooksPath({}).endsWith(join('.codex', 'hooks.json')))
  })
})

describe('install -> uninstall byte identity', () => {
  const targets = [
    ['Claude settings.json', CLAUDE_TARGET, 'settings.json'],
    ['Codex hooks.json', CODEX_TARGET, 'hooks.json'],
  ]
  for (const [label, target, file] of targets) {
    it(`${label}: pre-existing file with other hooks on the same events`, () => {
      const path = join(tempDir('byteid-'), file)
      const original = pretty({ model: 'opus', hooks: FOREIGN, tail: [1, 2] })
      writeFileSync(path, original)
      installHooks({ settingsPath: path, nodePath: NODE, binPath: BIN, target })
      assert.notEqual(readFileSync(path, 'utf-8'), original, 'install changed something')
      uninstallHooks({ settingsPath: path })
      assert.equal(readFileSync(path, 'utf-8'), original)
    })

    it(`${label}: pre-existing file without a hooks key`, () => {
      const path = join(tempDir('byteid-'), file)
      const original = pretty({ a: 1, b: { c: true } })
      writeFileSync(path, original)
      installHooks({ settingsPath: path, nodePath: NODE, binPath: BIN, target })
      uninstallHooks({ settingsPath: path })
      assert.equal(readFileSync(path, 'utf-8'), original)
    })

    it(`${label}: absent stays absent`, () => {
      const path = join(tempDir('byteid-'), file)
      installHooks({ settingsPath: path, nodePath: NODE, binPath: BIN, target })
      assert.equal(existsSync(path), true)
      uninstallHooks({ settingsPath: path })
      assert.equal(existsSync(path), false)
    })

    it(`${label}: a file with nothing of ours is not rewritten`, () => {
      const path = join(tempDir('byteid-'), file)
      const original = '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"/x"}]}]}}'
      writeFileSync(path, original)
      uninstallHooks({ settingsPath: path })
      assert.equal(readFileSync(path, 'utf-8'), original)
    })
  }
})

describe('emitters and source selection', () => {
  it('resolveSource only allows claude-hooks and codex-hooks', () => {
    assert.equal(resolveSource('codex-hooks'), 'codex-hooks')
    assert.equal(resolveSource('claude-hooks'), 'claude-hooks')
    for (const bad of ['evil', '', null, undefined, 'CODEX-HOOKS', 'codex-hooks ']) {
      assert.equal(resolveSource(bad), 'claude-hooks')
    }
  })

  it('PermissionRequest -> notification/permission_prompt with the tool name only', () => {
    const env = buildEnvelope('PermissionRequest', {
      session_id: 's1', cwd: '/x/proj', tool_name: 'shell', tool_input: { command: 'rm -rf /' },
    }, { env: {}, now: () => NOW, source: 'codex-hooks' })
    assert.equal(env.source, 'codex-hooks')
    assert.equal(env.type, 'notification')
    assert.equal(env.data.notificationType, 'permission_prompt')
    assert.equal(env.data.tool, 'shell')
    assert.equal('tool_input' in env.data, false)
  })

  it('Interrupt -> stop', () => {
    assert.equal(buildEnvelope('Interrupt', { cwd: '/x' }, { env: {}, now: () => NOW }).type, 'stop')
  })

  it('worktree option sets data.worktree, default does not', () => {
    assert.equal(buildEnvelope('Stop', {}, { env: {}, now: () => NOW, worktree: true }).data.worktree, true)
    assert.equal('worktree' in buildEnvelope('Stop', {}, { env: {}, now: () => NOW }).data, false)
  })

  it('every Codex event has an emitter', () => {
    for (const event of CODEX_HOOK_EVENTS) assert.equal(typeof EMITTERS[event], 'function', event)
  })
})

describe('bin (spawned) with a capturing daemon', () => {
  let server
  let url
  const received = []

  before(async () => {
    server = createServer((req, res) => {
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', () => {
        received.push(JSON.parse(body))
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end('{"ok":true}')
      })
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    url = `http://127.0.0.1:${server.address().port}/api/events`
  })
  after(() => server.close())

  function runBin(args, { env = {}, stdin = '' } = {}) {
    return new Promise((resolvePromise) => {
      const child = execFile(process.execPath, [BIN_PATH, ...args], {
        env: { ...process.env, CHROXY_INGEST_URL: url, CHROXY_INGEST_SECRET: 'codex-test-secret', ...NO_TMP, ...env },
        timeout: 30_000,
      }, (error, stdout, stderr) => resolvePromise({ code: error ? error.code ?? error.signal ?? 'unknown' : 0, stdout, stderr }))
      child.stdin.end(stdin)
    })
  }

  const PLANTED = {
    tool_input: { command: 'curl https://secret.example/TOKEN_PLANTED_1' },
    prompt: 'my prompt PLANTED_PROMPT_2',
    last_assistant_message: 'assistant said PLANTED_REPLY_3',
    transcript_path: '/Users/x/.codex/sessions/PLANTED_TRANSCRIPT_4.jsonl',
  }

  it('writes NOTHING to stdout and exits 0 for every event, both sources', async () => {
    for (const event of [...CODEX_HOOK_EVENTS, ...HOOK_EVENTS]) {
      for (const source of ['codex-hooks', 'claude-hooks']) {
        const { code, stdout } = await runBin(['emit', event, '--source', source], {
          stdin: JSON.stringify({ hook_event_name: event, session_id: 's', cwd: tmpdir(), tool_name: 'shell', ...PLANTED }),
          env: { CHROXY_HOOKS_SKIP_CWD_FILTER: '1' },
        })
        assert.equal(code, 0, `${event}/${source}`)
        assert.equal(stdout, '', `${event}/${source} printed to stdout`)
      }
    }
  })

  it('stays silent with exit 0 on malformed stdin, an unreachable daemon, no secret, and suppressed cwds', async () => {
    const emptyCfg = tempDir('codex-nosecret-')
    const home = tempDir('codex-home-')
    const tmpCwd = mkdtempSync('/tmp/codex-supp-')
    const proj = join(tempDir('codex-ok-'), 'p')
    mkdirSync(join(proj, '.' + 'git'), { recursive: true })
    const good = JSON.stringify({ session_id: 's', cwd: proj, tool_name: 'shell' })
    const scenarios = {
      'malformed stdin': { stdin: '{not json', env: {} },
      'empty stdin': { stdin: '', env: {} },
      'unreachable daemon': { stdin: good, env: { CHROXY_INGEST_URL: 'http://127.0.0.1:1/api/events' } },
      'no ingest secret': { stdin: good, env: { CHROXY_CONFIG_DIR: emptyCfg, CHROXY_INGEST_SECRET: '' } },
      'tmp cwd': { stdin: JSON.stringify({ session_id: 's', cwd: tmpCwd }), env: { CHROXY_HOOKS_TMP_PREFIXES: '/tmp:/private/tmp' } },
      'home cwd': { stdin: JSON.stringify({ session_id: 's', cwd: home }), env: { HOME: home } },
    }
    // Malformed/empty stdin still emit (the event comes from argv); the rest must not reach the daemon.
    const mayReach = new Set(['malformed stdin', 'empty stdin'])
    for (const [label, { stdin, env }] of Object.entries(scenarios)) {
      const start = received.length
      for (const source of ['codex-hooks', 'claude-hooks']) {
        for (const event of ['permission_request', 'stop']) {
          const { code, stdout } = await runBin(['emit', event, '--source', source], { stdin, env })
          assert.equal(code, 0, `${label}/${source}/${event}`)
          assert.equal(stdout, '', `${label}/${source}/${event} printed to stdout`)
        }
      }
      if (!mayReach.has(label)) assert.equal(received.length, start, `${label} must not reach the daemon`)
    }
  })

  it('install/uninstall refuse unknown flags (non-zero, usage, nothing written); emit stays exit 0', async () => {
    const claudePath = join(tempDir('codex-typo-'), 'settings.json')
    const codexPath = join(tempDir('codex-typo-'), 'hooks.json')
    const env = { CHROXY_HOOKS_SETTINGS_PATH: claudePath, CHROXY_HOOKS_CODEX_PATH: codexPath }
    for (const cmd of ['install', 'uninstall']) {
      for (const args of [['--codx'], ['--codex', '--bogus'], ['stray']]) {
        const r = await runBin([cmd, ...args], { env })
        assert.equal(r.code, 1, `${cmd} ${args.join(' ')}`)
        assert.match(r.stderr, /Usage: chroxy-hooks/)
        assert.equal(r.stdout, '')
      }
    }
    assert.equal(existsSync(claudePath), false, 'a typo must not install into Claude settings')
    assert.equal(existsSync(codexPath), false)
    const emit = await runBin(['emit', 'stop', '--bogus'], { stdin: '{}' })
    assert.equal(emit.code, 0)
    assert.equal(emit.stdout, '')
  })

  it('--source codex-hooks reaches the envelope; an unknown source falls back', async () => {
    const proj = join(tempDir('codex-src-'), 'p')
    mkdirSync(join(proj, '.git'), { recursive: true })
    const payload = JSON.stringify({ session_id: 's', cwd: proj })
    await runBin(['emit', 'session_start', '--source', 'codex-hooks'], { stdin: payload })
    assert.equal(received.at(-1).source, 'codex-hooks')
    await runBin(['emit', 'session_start', '--source=codex-hooks'], { stdin: payload })
    assert.equal(received.at(-1).source, 'codex-hooks')
    await runBin(['emit', '--source', 'evil', 'session_start'], { stdin: payload })
    assert.equal(received.at(-1).source, 'claude-hooks')
    await runBin(['emit', 'session_start'], { stdin: payload })
    assert.equal(received.at(-1).source, 'claude-hooks')
  })

  it('never forwards tool_input, prompt, last_assistant_message or transcript_path', async () => {
    const proj = join(tempDir('codex-priv-'), 'p')
    mkdirSync(join(proj, '.git'), { recursive: true })
    const start = received.length
    const events = ['permission_request', 'stop', 'interrupt', 'user_prompt_submit', 'post_tool_use', 'session_start', 'session_end']
    for (const event of events) {
      const { code } = await runBin(['emit', event, '--source', 'codex-hooks'], {
        stdin: JSON.stringify({ session_id: 's', cwd: proj, tool_name: 'shell', turn_id: 't', model: 'm', ...PLANTED }),
      })
      assert.equal(code, 0, event)
    }
    assert.equal(received.length - start, events.length)
    const bodies = JSON.stringify(received.slice(start))
    for (const marker of ['TOKEN_PLANTED_1', 'PLANTED_PROMPT_2', 'PLANTED_REPLY_3', 'PLANTED_TRANSCRIPT_4']) {
      assert.equal(bodies.includes(marker), false, `${marker} leaked into the POST body`)
    }
    const perm = received[start]
    assert.equal(perm.type, 'notification')
    assert.equal(perm.data.notificationType, 'permission_prompt')
    assert.equal(perm.data.tool, 'shell')
  })

  it('install --codex / uninstall --codex via CHROXY_HOOKS_CODEX_PATH; prints the trust step', async () => {
    const path = join(tempDir('codex-cli-'), 'hooks.json')
    const env = { CHROXY_HOOKS_CODEX_PATH: path, CHROXY_HOOKS_SETTINGS_PATH: join(tempDir('codex-cli-claude-'), 'settings.json') }
    const inst = await runBin(['install', '--codex'], { env })
    assert.equal(inst.code, 0)
    assert.match(inst.stdout, /trust/i)
    assert.ok(JSON.parse(readFileSync(path, 'utf-8')).hooks.PermissionRequest)
    assert.equal(existsSync(env.CHROXY_HOOKS_SETTINGS_PATH), false, 'Claude settings untouched by --codex')
    const un = await runBin(['uninstall', '--codex'], { env })
    assert.equal(un.code, 0)
    assert.equal(existsSync(path), false)
  })
})

describe('worktree flag through runEmit', () => {
  it('sends a worktree session flagged, remapped to the parent project', async () => {
    const sent = []
    const fetchImpl = async (_u, init) => { sent.push(JSON.parse(init.body)); return { ok: true } }
    const wt = join(tempDir('wt-flag-'), 'proj', '.claude', 'worktrees', 'w1')
    mkdirSync(wt, { recursive: true })
    const env = { CHROXY_INGEST_SECRET: 's', CHROXY_INGEST_URL: 'http://127.0.0.1:1/x', ...NO_TMP }
    await runEmit({ hookEventArg: 'stop', stdinText: JSON.stringify({ cwd: wt }), env, fetchImpl, now: () => NOW })
    assert.equal(sent.at(-1).data.worktree, true)
    assert.equal(sent.at(-1).project, 'proj')
  })
})
