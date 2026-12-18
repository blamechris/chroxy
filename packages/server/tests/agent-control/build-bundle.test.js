/**
 * scripts/build-agent-control-bundle.mjs: builds to a temp --out-dir and
 * stamps the build identity into the bundle.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')
const script = join(repoRoot, 'scripts', 'build-agent-control-bundle.mjs')

describe('build-agent-control-bundle.mjs', () => {
  it('writes a 0600 stamped bundle and a matching manifest, and prints the path', () => {
    const outDir = mkdtempSync(join(tmpdir(), 'ac-bundle-'))
    try {
      // --allow-dirty: the worktree is dirty while a change is in progress.
      const printed = execFileSync(process.execPath, [script, '--allow-dirty', '--out-dir', outDir], { encoding: 'utf8', timeout: 120000 }).trim()
      const commit = execFileSync('git', ['-C', repoRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
      const version = JSON.parse(readFileSync(join(repoRoot, 'packages/server/package.json'), 'utf8')).version

      assert.equal(printed, join(outDir, `agent-control-${commit.slice(0, 12)}.mjs`))
      const manifestPath = printed.replace(/\.mjs$/, '.json')
      // Windows has no POSIX mode bits to assert on.
      if (process.platform !== 'win32') {
        for (const f of [printed, manifestPath]) assert.equal(statSync(f).mode & 0o777, 0o600, f)
      }

      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
      assert.equal(manifest.commit, commit)
      assert.equal(manifest.serverVersion, version)
      assert.equal(manifest.entry, 'packages/server/src/agent-control/mcp-server.js')
      assert.ok(!Number.isNaN(Date.parse(manifest.builtAt)))
      const bundle = readFileSync(printed)
      assert.equal(manifest.sha256, createHash('sha256').update(bundle).digest('hex'))
      assert.ok(bundle.toString('utf8').includes(commit), 'the stamped commit is inside the bundle')
    } finally {
      rmSync(outDir, { recursive: true, force: true })
    }
  })
})
