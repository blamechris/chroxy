/**
 * E2E coverage for `chroxy service`.
 *
 * Covers src/cli/service-cmd.js. We never actually install or start a
 * launchd/systemd service — that would mutate the user's machine. The
 * tests focus on the help output and the "not installed" path of the
 * status / start / stop subcommands.
 */
import { mkdirSync, writeFileSync, readFileSync, existsSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, after, mock } from 'node:test'
import { Command } from 'commander'
import assert from 'node:assert/strict'
import { getServiceStatus, getFullServiceStatus } from '../../src/service.js'
import { createStateLockReceipt } from '../../src/state-lock-receipt.js'
import { runCli, makeTempHome } from './__helpers/spawn-cli.js'

describe('chroxy service', () => {
  const { home, cleanup } = makeTempHome()
  after(cleanup)

  it('--help lists the install / uninstall / start / stop / status subcommands', async () => {
    const r = await runCli(['service', '--help'], { home })
    assert.equal(r.code, 0, `stderr: ${r.stderr}`)
    for (const sub of ['install', 'uninstall', 'start', 'stop', 'status']) {
      assert.match(r.stdout, new RegExp(`\\b${sub}\\b`), `missing subcommand: ${sub}`)
    }
  })

  it('service install --help documents --force (#7161)', async () => {
    const r = await runCli(['service', 'install', '--help'], { home })
    assert.equal(r.code, 0, `stderr: ${r.stderr}`)
    assert.ok(/--force/.test(r.stdout), 'install --help must list --force')
  })

  it('service status reports "Installed: No" on a fresh HOME', async () => {
    const r = await runCli(['service', 'status'], { home })
    // Status prints the banner and exits 0 even when not installed.
    assert.equal(r.code, 0, `stderr: ${r.stderr}`)
    assert.match(r.stdout, /Chroxy Service Status/)
    assert.match(r.stdout, /Installed:\s+No/)
  })

  it('service start fails with a helpful message when not installed', async () => {
    const r = await runCli(['service', 'start'], { home })
    assert.equal(r.code, 1)
    assert.match(r.stderr, /not installed/)
  })

  it('service stop fails with a helpful message when not installed', async () => {
    const r = await runCli(['service', 'stop'], { home })
    assert.equal(r.code, 1)
    assert.match(r.stderr, /not installed/)
  })

  it('service uninstall fails when nothing is installed', async () => {
    const r = await runCli(['service', 'uninstall'], { home })
    assert.equal(r.code, 1)
    assert.match(r.stderr, /not installed/)
  })

  it('stops an installed unpublished service through its manager', { skip: process.platform === 'win32' }, async () => {
    const isolated = makeTempHome()
    try {
      const configDir = join(isolated.home, '.chroxy')
      const bin = join(isolated.home, 'bin')
      const calls = join(isolated.home, 'manager-call.json')
      mkdirSync(configDir)
      mkdirSync(bin)
      writeFileSync(join(configDir, 'service.json'), JSON.stringify({ installed: true }))
      const manager = process.platform === 'darwin' ? 'launchctl' : process.platform === 'win32' ? 'schtasks' : 'systemctl'
      writeFileSync(join(bin, manager), `#!${process.execPath}
import { writeFileSync } from 'node:fs'
writeFileSync(process.env.TEST_MANAGER_CALLS, JSON.stringify(process.argv.slice(2)))
`, { mode: 0o755 })
      const r = await runCli(['service', 'stop'], {
        home: isolated.home,
        env: { PATH: `${bin}:${process.env.PATH}`, TEST_MANAGER_CALLS: calls },
      })
      assert.equal(r.code, 0, r.stderr)
      assert.ok(/service stopped/.test(r.stdout))
      const args = JSON.parse(readFileSync(calls, 'utf8'))
      assert.ok(args.includes(process.platform === 'darwin' ? 'bootout' : process.platform === 'win32' ? '/End' : 'stop'))
      assert.equal(existsSync(join(configDir, 'supervisor.pid')), false)
      assert.equal(existsSync(join(configDir, 'connection.json')), false)
    } finally {
      isolated.cleanup()
    }
  })

  for (const kind of ['contended', 'unsupported', 'error']) {
    it(`status and start explain a ${kind} waiter without restarting it`, async () => {
      const isolated = makeTempHome()
      const configDir = join(isolated.home, '.chroxy')
      mkdirSync(configDir)
      writeFileSync(join(configDir, 'service.json'), JSON.stringify({ installed: true }))
      // A live supervisor PID must not hide its waiting child.
      writeFileSync(join(configDir, 'supervisor.pid'), String(process.pid))
      const receipt = createStateLockReceipt({ dir: configDir, kind: 'error', commit: null })
      receipt.update(kind)
      try {
        const status = await runCli(['service', 'status'], { home: isolated.home })
        assert.equal(status.code, 0, status.stderr)
        const text = kind === 'contended'
          ? `Running:    Waiting (PID ${process.pid}). Another Chroxy server is using this data folder. Chroxy starts by itself when that server stops.`
          : `Running:    No, but it keeps trying (PID ${process.pid}). It can't lock its data folder; the server log has the reason.`
        assert.ok(status.stdout.includes(text), status.stdout)
        assert.equal(status.stdout.includes('Running:    Yes'), false)
        assert.ok(status.stdout.endsWith('\n\n'), JSON.stringify(status.stdout))
        const start = await runCli(['service', 'start'], { home: isolated.home })
        assert.equal(start.code, 0, start.stderr)
        assert.equal(start.stdout.trim(), 'Chroxy is already started and waiting for its data folder. See: chroxy service status')
        assert.equal(readFileSync(join(configDir, 'supervisor.pid'), 'utf8'), String(process.pid))
      } finally { receipt.remove(); isolated.cleanup() }
    })
  }

  // Skipped: actually installing a system service mutates ~/Library or
  // /etc/systemd. Re-enable manually when triaging install-cmd regressions.
  it.skip('service install registers a launchd plist', async () => {
    const r = await runCli(['service', 'install'], { home })
    assert.equal(r.code, 0)
  })
})

it('service commands distinguish a serving supervisor, its waiting child and unrelated live waiters', async t => {
  const isolated = makeTempHome()
  t.after(isolated.cleanup)
  const configDir = join(isolated.home, '.chroxy')
  mkdirSync(configDir)
  writeFileSync(join(configDir, 'service.json'), JSON.stringify({ installed: true }))
  let starts = 0
  const handle = mock.module('../../src/service.js', { namedExports: {
    getServiceStatus: () => getServiceStatus({ configDir }),
    getFullServiceStatus: () => getFullServiceStatus({ configDir }),
    inspectInstalledService: () => ({}),
    getWindowsTaskStatus: () => ({ registered: true }),
    startService: () => { starts++ },
  } })
  t.after(() => handle.restore())
  t.mock.method(globalThis, 'fetch', async () => ({ json: async () => ({ status: 'ok' }) }))
  const output = [], errors = [], exits = []
  t.mock.method(console, 'log', message => output.push(message))
  t.mock.method(console, 'error', message => errors.push(message))
  const exited = new Error('command exited')
  t.mock.method(process, 'exit', code => { exits.push(code); throw exited })
  const { registerServiceCommand } = await import('../../src/cli/service-cmd.js')
  async function run(command) {
    output.length = errors.length = exits.length = 0
    const program = new Command()
    registerServiceCommand(program)
    try { await program.parseAsync(['service', command], { from: 'user' }) } catch (err) { if (err !== exited) throw err }
  }
  await run('status')
  assert.ok(output.includes('  Running:    No'))
  assert.equal(output.at(-1), '  Run: chroxy service start\n')
  await run('start')
  assert.equal(starts, 1)
  assert.deepEqual(output, ['Chroxy service started', 'Check status: chroxy service status'])
  starts = 0
  const receipt = createStateLockReceipt({ dir: configDir, kind: 'error', commit: null })
  t.after(receipt.remove)
  receipt.update('contended')
  const waiting = `  Running:    Waiting (PID ${process.pid}). Another Chroxy server is using this data folder. Chroxy starts by itself when that server stops.`
  // A first start has a waiter but no published supervisor PID.
  await run('status')
  assert.ok(output.includes(waiting))
  assert.equal(output.at(-1), '')
  await run('start')
  assert.equal(starts, 1)
  assert.deepEqual(output, ['Chroxy service started', 'Check status: chroxy service status'])
  assert.deepEqual(exits, [])

  // A stale supervisor PID also cannot turn a foreign waiter into a running service.
  const realKill = process.kill
  t.mock.method(process, 'kill', (pid, signal) => {
    if (pid === 2147483647) throw Object.assign(new Error('gone'), { code: 'ESRCH' })
    if ([3, 20, 100].includes(pid)) return
    return realKill(pid, signal)
  })
  writeFileSync(join(configDir, 'supervisor.pid'), '2147483647')
  await run('start')
  assert.equal(starts, 2)
  assert.deepEqual(output, ['Chroxy service started', 'Check status: chroxy service status'])

  writeFileSync(join(configDir, 'supervisor.pid'), String(process.pid))
  await run('status')
  assert.ok(output.includes(waiting))
  await run('start')
  assert.equal(starts, 2)
  assert.deepEqual(output, ['Chroxy is already started and waiting for its data folder. See: chroxy service status'])

  const record = JSON.parse(readFileSync(join(configDir, `state-lock-waiting.${process.pid}.json`), 'utf8'))
  for (const [pid, kind] of [[3, 'error'], [100, 'contended'], [20, 'contended']]) {
    writeFileSync(join(configDir, `state-lock-waiting.${pid}.json`), JSON.stringify({ ...record, pid, kind }))
  }
  await run('status')
  assert.ok(output.some(line => line.startsWith('  Running:    Waiting (PID 20).')))
  await run('start')
  assert.equal(starts, 2)
  assert.deepEqual(output, ['Chroxy is already started and waiting for its data folder. See: chroxy service status'])

  // Matching ready publication wins over any receipt.
  writeFileSync(join(configDir, 'connection.json'), JSON.stringify({ pid: process.pid, wsUrl: 'ws://localhost:12345', apiToken: 'fixture-token' }))
  await run('status')
  assert.ok(output.includes(`  Running:    Yes (PID ${process.pid})`))
  assert.ok(output.includes('  Status:     ok'))
  assert.ok(output.includes('  URL:        ws://localhost:12345'))
  assert.equal(output.some(line => line.includes('Waiting')), false)
  const servingOutput = [...output]
  receipt.remove()
  for (const pid of [3, 20, 100]) unlinkSync(join(configDir, `state-lock-waiting.${pid}.json`))
  await run('status')
  assert.deepEqual(output, servingOutput)
  await run('start')
  assert.ok(errors.includes(`Chroxy service is already running (PID ${process.pid})`))
  assert.deepEqual(exits, [1])
  assert.equal(starts, 2)
})
