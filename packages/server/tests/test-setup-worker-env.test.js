import { it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SHARE_ENV, Worker } from 'node:worker_threads'

import { PROVIDER_CONFIG_DIR_VARS } from '../../../scripts/lib/test-spawn-home-sandbox.mjs'

const ENV_KEYS = [
  'HOME', 'USERPROFILE',
  ...PROVIDER_CONFIG_DIR_VARS,
  'CHROXY_CLAUDE_CONFIG', 'CHROXY_CLAUDE_HOME', 'CHROXY_CODEX_HOME', 'CHROXY_GEMINI_HOME',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME',
  'CHROXY_CONFIG_DIR', 'CHROXY_TEST_REAL_HOME', 'CHROXY_CLAUDE_KEYCHAIN',
  'CHROXY_CRED_DISABLE_KEYCHAIN', 'CHROXY_DISABLE_KEYCHAIN',
  'CHROXY_DISABLE_UPDATE_CHECK', 'CHROXY_DISABLE_MODEL_REFRESH',
  'CHROXY_DISCORD_WEBHOOK_URL',
]

// The entry module runs only AFTER the inherited --import preload finishes.
// No sleeps or racing assertions: wait for both its report and a clean exit.
const WORKER_MODULE = new URL(`data:text/javascript,${encodeURIComponent(`
  import { parentPort, workerData } from 'node:worker_threads'
  import { userInfo } from 'node:os'
  import { join } from 'node:path'
  import {
    SANDBOX_INSTALLED, SANDBOX_IS_PROTECTED, TEST_HOME,
  } from ${JSON.stringify(new URL('./_setup.mjs', import.meta.url).href)}

  parentPort.postMessage({
    execArgv: process.execArgv,
    env: Object.fromEntries(workerData.keys.map((key) => [key, process.env[key]])),
    sandboxInstalled: SANDBOX_INSTALLED.includes('writeFileSync'),
    inheritedHomeProtected: SANDBOX_IS_PROTECTED(join(workerData.realHome, '.claude', 'probe')),
    accountHomePatched: userInfo().homedir === TEST_HOME,
  })
`)}`)

async function runWorker(options) {
  // Deliberately omit execArgv so this exercises the production inheritance.
  const worker = new Worker(WORKER_MODULE, options)
  let timer
  try {
    return await new Promise((resolve, reject) => {
      let report
      timer = setTimeout(() => reject(new Error('worker setup did not finish within 10 seconds')), 10_000)
      worker.on('message', (message) => { report = message })
      worker.on('error', reject)
      worker.on('exit', (code) => {
        if (code !== 0) reject(new Error(`worker exited with code ${code}`))
        else if (!report) reject(new Error('worker exited without a setup report'))
        else resolve(report)
      })
    })
  } finally {
    clearTimeout(timer)
    await worker.terminate()
  }
}

function snapshotEnv() {
  return Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]))
}

function applyEnv(env) {
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

for (const shared of [true, false]) {
  for (const configured of [true, false]) {
    it(`worker preload preserves ${shared ? 'shared' : 'copied'} env with config ${configured ? 'set' : 'unset'} (#10167)`, async () => {
      const original = snapshotEnv()
      const root = mkdtempSync(join(tmpdir(), 'chroxy-setup-worker-env-'))
      const realHome = join(root, 'recorded-real-home')
      try {
        const chosen = Object.fromEntries(ENV_KEYS.map((key) => [key, join(root, key)]))
        // Distinct HOME/USERPROFILE catches even a rewrite to an adopted HOME.
        // A trailing separator catches normalising/re-exporting the real home.
        chosen.CHROXY_TEST_REAL_HOME = configured ? `${realHome}/` : undefined
        chosen.CHROXY_CONFIG_DIR = configured ? join(root, 'config') : undefined
        // A safe invalid URL distinct from the setup's own scrub sentinel.
        chosen.CHROXY_DISCORD_WEBHOOK_URL = 'invalid://worker-test-chosen-value'
        applyEnv(chosen)
        const expected = snapshotEnv()
        const report = await runWorker({
          ...(shared ? { env: SHARE_ENV } : {}),
          workerData: { keys: ENV_KEYS, realHome },
        })

        assert.deepEqual(snapshotEnv(), expected, 'worker preload changed the parent environment')
        assert.deepEqual(report.env, expected, 'worker preload changed its inherited environment')
        assert.ok(/--import[= ]\S*_setup\.mjs/.test(report.execArgv.join(' ')), 'worker must inherit the setup preload')
        assert.equal(report.sandboxInstalled, true, 'worker must install its own fs sandbox')
        if (configured) assert.equal(report.inheritedHomeProtected, true, 'worker must guard the inherited real home')
        assert.equal(report.accountHomePatched, true, 'worker must patch its own os.userInfo')
      } finally {
        applyEnv(original)
        rmSync(root, { recursive: true, force: true })
      }
    })
  }
}
