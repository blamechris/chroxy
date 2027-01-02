import { it, beforeEach, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Command } from 'commander'
import { registerDeployCommand } from '../../src/cli/deploy-cmd.js'

let dir, cwd, savedDir, savedExit, signals, errors
const git = (args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
beforeEach(() => {
  cwd = process.cwd()
  savedDir = process.env.CHROXY_CONFIG_DIR
  savedExit = process.exitCode
  dir = mkdtempSync(join(tmpdir(), 'chroxy-deploy-floor-'))
  process.env.CHROXY_CONFIG_DIR = join(dir, 'config')
  mkdirSync(process.env.CHROXY_CONFIG_DIR)
  mkdirSync(join(dir, 'repo'))
  process.chdir(join(dir, 'repo'))
  git(['init', '-q', '-b', 'main'])
  git(['config', 'user.name', 'test'])
  git(['config', 'user.email', 'test@example.com'])
  git(['config', 'gc.auto', '0'])
  mkdirSync('packages/server', { recursive: true })
  writeFileSync('packages/server/state-lock-protocol', '1\n')
  git(['add', '--', 'packages/server/state-lock-protocol'])
  git(['commit', '-qm', 'protocol'])
  writeFileSync(join(process.env.CHROXY_CONFIG_DIR, 'supervisor.pid'), '123456')
  signals = []
  errors = []
  mock.method(process, 'kill', (pid, signal) => { signals.push({ pid, signal }) })
  mock.method(console, 'log', () => {})
  mock.method(console, 'error', message => errors.push(message))
})
afterEach(() => {
  mock.restoreAll()
  process.exitCode = savedExit
  process.chdir(cwd)
  if (savedDir === undefined) delete process.env.CHROXY_CONFIG_DIR
  else process.env.CHROXY_CONFIG_DIR = savedDir
  rmSync(dir, { recursive: true, force: true })
})
async function deploy() {
  const program = new Command()
  registerDeployCommand(program)
  await program.parseAsync(['deploy', '--skip-tests'], { from: 'user' })
}
for (const record of [null, {}, { pid: 123456 }, { supervisorRollbackFloor: 1, pid: 654321 }, { supervisorRollbackFloor: 0, pid: 123456 }]) {
  it(`refuses incompatible discovery ${JSON.stringify(record)} before tagging or signalling`, async () => {
    if (record) writeFileSync(join(process.env.CHROXY_CONFIG_DIR, 'connection.json'), JSON.stringify(record))
    await deploy()
    assert.equal(process.exitCode, 1)
    assert.equal(git(['tag', '--list', 'known-good-*']), '')
    assert.equal(existsSync(join(process.env.CHROXY_CONFIG_DIR, 'known-good-ref')), false)
    assert.deepEqual(signals, [])
    assert.ok(errors.includes('This update needs a full restart. Stop Chroxy and start it again instead of using `chroxy deploy`.'))
  })
}
it('refuses from a subfolder of the repository too', async () => {
  process.chdir('packages')
  await deploy()
  assert.equal(process.exitCode, 1)
  assert.ok(errors.includes('This update needs a full restart. Stop Chroxy and start it again instead of using `chroxy deploy`.'))
  assert.deepEqual(signals, [])
})
it('permits a capable supervisor with the matching pid', { skip: process.platform === 'win32' }, async () => {
  writeFileSync(join(process.env.CHROXY_CONFIG_DIR, 'connection.json'), JSON.stringify({ supervisorRollbackFloor: 1, pid: 123456 }))
  await deploy()
  assert.ok(git(['tag', '--list', 'known-good-*']))
  assert.equal(readFileSync(join(process.env.CHROXY_CONFIG_DIR, 'known-good-ref'), 'utf8'), git(['rev-parse', 'HEAD']))
  assert.deepEqual(signals, [{ pid: 123456, signal: 0 }, { pid: 123456, signal: 'SIGUSR2' }])
})
it('legacy trees keep the existing deploy path', { skip: process.platform === 'win32' }, async () => {
  git(['rm', '--', 'packages/server/state-lock-protocol'])
  git(['commit', '-qm', 'legacy tree'])
  await deploy()
  assert.ok(git(['tag', '--list', 'known-good-*']))
  assert.equal(signals.at(-1).signal, 'SIGUSR2')
})
