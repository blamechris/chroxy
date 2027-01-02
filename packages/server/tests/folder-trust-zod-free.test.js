/**
 * #9519 — the folder-trust scan worker's import graph must stay free of Zod.
 *
 * `folder-trust-worker.js` imports `folder-trust.js`, and every display scan and launch
 * decision spawns a fresh worker, so anything heavy in that graph is paid per spawn. The
 * ROOT `@chroxy/protocol` index loads Zod and every schema (~60 ms per process here, more
 * on the Windows runner); the Zod-free subpaths (`/mcp-validation`, `/folder-trust-warnings`)
 * do not. A child process runs with a resolve hook that rejects `zod` and the root
 * specifier, then imports `folder-trust.js` — the worker module itself needs a
 * `parentPort` and would crash on import outside a worker, and `folder-trust.js` is the
 * whole graph it loads.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import * as nodeModule from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { join, dirname } from 'node:path'

// The fixture hooks use module.registerHooks, which Node.js 22.13 and 22.14 do not have.
const NEEDS_REGISTER_HOOKS = typeof nodeModule.registerHooks === 'function' ? false : 'module.registerHooks is not available'

const __dirname = dirname(fileURLToPath(import.meta.url))
const SETUP = pathToFileURL(join(__dirname, '_setup.mjs')).href
const HOOK = pathToFileURL(join(__dirname, 'fixtures', 'reject-zod-and-protocol-root-import.mjs')).href
const TARGET = pathToFileURL(join(__dirname, '..', 'src', 'folder-trust.js')).href

function loadGraph(hook) {
  const args = ['--import', SETUP]
  if (hook) args.push('--import', hook)
  args.push('-e', `await import(${JSON.stringify(TARGET)})`)
  return spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 20000, killSignal: 'SIGKILL' })
}

describe('folder-trust scan worker import graph (#9519)', { skip: NEEDS_REGISTER_HOOKS }, () => {
  it('loads without resolving zod or the root @chroxy/protocol index', () => {
    const r = loadGraph(HOOK)
    const timedOut = r.error != null && r.error.code === 'ETIMEDOUT'
    const stderr = String(r.stderr || '').slice(0, 600)
    assert.ok(!timedOut, 'child timed out loading folder-trust.js')
    assert.ok(r.status === 0, `folder-trust.js import graph reaches a rejected specifier (rc ${r.status}): ${stderr}`)
  })

  it('the hook itself rejects the root specifier and zod (the check can fail)', () => {
    const probe = (spec) => spawnSync(process.execPath, [
      '--import', HOOK, '-e', `import(${JSON.stringify(spec)}).then(() => process.exit(0), (e) => { console.error(String(e.message)); process.exit(7) })`,
    ], { encoding: 'utf8', timeout: 20000, killSignal: 'SIGKILL' })
    const root = probe('@chroxy/protocol')
    const zod = probe('zod')
    assert.ok(root.status === 7 && /ZOD_GRAPH_REJECTED/.test(String(root.stderr)), 'root @chroxy/protocol was not rejected')
    assert.ok(zod.status === 7 && /ZOD_GRAPH_REJECTED/.test(String(zod.stderr)), 'zod was not rejected')
  })
})
