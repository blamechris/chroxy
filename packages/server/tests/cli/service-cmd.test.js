/**
 * E2E coverage for `chroxy service`.
 *
 * Covers src/cli/service-cmd.js. We never actually install or start a
 * launchd/systemd service — that would mutate the user's machine. The
 * tests focus on the help output and the "not installed" path of the
 * status / start / stop subcommands.
 */
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, after, mock } from 'node:test'
import { Command } from 'commander'
import assert from 'node:assert/strict'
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
          ? `Running: Waiting (PID ${process.pid}). Another Chroxy server is using this data folder. Chroxy starts by itself when that server stops.`
          : `Running: No, but it keeps trying (PID ${process.pid}). It can't lock its data folder; the server log has the reason.`
        assert.ok(status.stdout.includes(text), status.stdout)
        assert.equal(status.stdout.includes('Running:    Yes'), false)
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

it('start leaves an unpublished waiter alone without calling the service manager', async t => {
  let starts = 0
  const handle = mock.module('../../src/service.js', { namedExports: {
    getServiceStatus: () => ({ installed: true, running: false, pid: null, waiting: { pid: 123, kind: 'contended' } }),
    startService: () => { starts++ },
  } })
  t.after(() => handle.restore())
  const output = [], exits = []
  t.mock.method(console, 'log', message => output.push(message))
  t.mock.method(process, 'exit', code => exits.push(code))
  const { registerServiceCommand } = await import('../../src/cli/service-cmd.js')
  const program = new Command()
  registerServiceCommand(program)
  await program.parseAsync(['service', 'start'], { from: 'user' })
  assert.equal(starts, 0)
  assert.deepEqual(exits, [])
  assert.deepEqual(output, ['Chroxy is already started and waiting for its data folder. See: chroxy service status'])
})
