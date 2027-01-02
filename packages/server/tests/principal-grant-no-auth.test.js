/** Real CLI startup with isolated state, a free port and no model requests. */
import { it } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runAgentCheck, runAgentGrant } from '../src/cli/agent-cmd.js'

it('no-auth startup publishes no discovery record; check and grant explain limits without a port', { skip: process.platform === 'win32', timeout: 30_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'principal-no-auth-'))
  const home = join(root, 'home'), config = join(root, 'config')
  mkdirSync(home); mkdirSync(config)
  const listener = createServer()
  listener.listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const port = listener.address().port
  await new Promise(resolve => listener.close(resolve))
  writeFileSync(join(config, 'config.json'), JSON.stringify({ port, provider: 'ollama', cwd: home, tunnel: 'none', orphanReap: { enabled: false }, sessionCi: { watch: false } }))
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/cli.js', import.meta.url)), 'start', '--no-auth', '--no-encrypt', '--no-supervisor', '--skip-checks'], {
    env: { HOME: home, CHROXY_CONFIG_DIR: config, CHROXY_NO_FILE_LOGGING: '1', CHROXY_OLLAMA_BASE_URL: 'http://127.0.0.1:1', PATH: process.env.PATH },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let log = ''
  child.stdout.on('data', data => { log = (log + data).slice(-16_384) })
  child.stderr.on('data', data => { log = (log + data).slice(-16_384) })
  const oldConfig = process.env.CHROXY_CONFIG_DIR
  try {
    const deadline = Date.now() + 15_000
    while (!log.includes('Server ready!')) {
      assert.equal(child.exitCode, null, `server exited: ${log}`)
      assert.ok(Date.now() < deadline, `server did not become ready: ${log}`)
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    assert.equal(existsSync(join(config, 'connection.json')), false)
    process.env.CHROXY_CONFIG_DIR = config
    const tokenFile = join(config, 'watch.token')
    writeFileSync(tokenFile, `chroxy_principal_${'A'.repeat(43)}\n`, { mode: 0o600 })
    const errors = []
    const deps = { out() {}, err: value => errors.push(value), configDir: config, homeDir: home, stdin: { isTTY: true }, stdout: { isTTY: true }, confirmLabel: async () => 'codex' }
    const fallback = 'No Chroxy server with sign-in was found. If one runs without sign-in, agent limits do not apply there.'
    assert.equal((await runAgentCheck({ tokenFile }, deps)).ok, false)
    assert.equal(errors.pop(), fallback)
    assert.equal((await runAgentGrant({ label: 'codex', scope: 'observe', session: ['s'] }, deps)).ok, false)
    assert.equal(errors.pop(), fallback)
    assert.equal((await runAgentCheck({ tokenFile, port }, deps)).ok, false)
    assert.equal(errors.pop(), 'This server runs without sign-in. Agent limits do not apply here.')
    assert.equal(existsSync(join(config, 'agents', 'codex.token')), false)
  } finally {
    if (oldConfig === undefined) delete process.env.CHROXY_CONFIG_DIR
    else process.env.CHROXY_CONFIG_DIR = oldConfig
    const exited = once(child, 'exit')
    child.kill('SIGTERM')
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000)
    try { if (child.exitCode === null) await exited } finally { clearTimeout(timer) }
    rmSync(root, { recursive: true, force: true })
  }
})
