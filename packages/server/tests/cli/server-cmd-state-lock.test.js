import assert from 'node:assert/strict'
import { test, mock, after } from 'node:test'
import { Command } from 'commander'
import { StateLockRefusal } from '../../src/state-owner.js'
import { configDir } from '../../src/config-dir.js'

let failure
const mocks = [
  mock.module('../../src/cli/shared.js', { namedExports: {
    addServerOptions: c => c,
    parseExtraOverrides: () => ({}),
    loadAndMergeConfig: () => ({ tunnel: 'quick' }),
  } }),
  mock.module('../../src/doctor.js', { namedExports: { runDoctorChecks: async () => ({ checks: [] }) } }),
  mock.module('../../src/server-cli.js', { namedExports: { startCliServer: async () => { throw failure } } }),
  mock.module('../../src/supervisor.js', { namedExports: { startSupervisor: async () => { throw failure } } }),
]
after(() => mocks.forEach(m => m.restore()))
const { registerServerCommands } = await import('../../src/cli/server-cmd.js')
const wording = {
  contended: dir => `Another Chroxy server is already using this data folder (${dir}). Stop it, then start Chroxy again.`,
  unsupported: dir => `Chroxy can't lock its data folder (${dir}) on this system, so it did not start. The server log has the reason.`,
  error: dir => `Chroxy couldn't open the lock file in ${dir}. Check the folder's permissions and free space.`,
}

for (const command of ['start', 'dev']) for (const supervised of [false, true]) {
  for (const [kind, code] of [['contended', 75], ['unsupported', 78], ['error', 74], ['ordinary', 1]]) {
    test(`${command} ${supervised ? 'supervisor' : 'direct'} preserves ${kind} error behavior`, async t => {
      const old = process.env.CHROXY_SUPERVISED
      process.env.CHROXY_SUPERVISED = supervised ? '0' : '1'
      t.after(() => { if (old === undefined) delete process.env.CHROXY_SUPERVISED; else process.env.CHROXY_SUPERVISED = old })
      const messages = []
      const exits = []
      t.mock.method(console, 'error', message => messages.push(message))
      t.mock.method(process, 'exit', value => exits.push(value))
      failure = kind === 'ordinary' ? new Error('original error') : new StateLockRefusal(kind, 'private detail')
      const program = new Command()
      registerServerCommands(program)
      if (kind === 'ordinary') await assert.rejects(program.parseAsync([command], { from: 'user' }), e => e === failure)
      else await program.parseAsync([command], { from: 'user' })
      assert.deepEqual(exits, kind === 'ordinary' ? [] : [code])
      assert.deepEqual(messages, kind === 'ordinary' ? [] : [wording[kind](configDir())])
    })
  }
}
