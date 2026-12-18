/**
 * scripts/build-agent-control-bundle.mjs: builds to a temp --out-dir and
 * stamps the build identity into the bundle.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')
const script = join(repoRoot, 'scripts', 'build-agent-control-bundle.mjs')

function gitAvailable() {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}
// The real-build case reads this checkout's git HEAD; skip it cleanly without one.
const haveCheckout = gitAvailable() && existsSync(join(repoRoot, '.git'))

describe('build-agent-control-bundle.mjs', () => {
  it('refuses a dirty packages/ tree without --allow-dirty (hermetic temp repo)', { skip: !gitAvailable() && 'git is not available' }, () => {
    const repo = mkdtempSync(join(tmpdir(), 'ac-dirty-'))
    try {
      const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { stdio: 'ignore' })
      mkdirSync(join(repo, 'scripts'))
      mkdirSync(join(repo, 'packages/server'), { recursive: true })
      copyFileSync(script, join(repo, 'scripts', 'build-agent-control-bundle.mjs'))
      writeFileSync(join(repo, 'packages/server/package.json'), '{"version":"0.0.0"}\n')
      git('init', '-q')
      git('add', '--', 'scripts/build-agent-control-bundle.mjs', 'packages/server/package.json')
      git('commit', '-q', '-m', 'init')
      writeFileSync(join(repo, 'packages/server/package.json'), '{"version":"0.0.1"}\n') // dirty
      const outDir = join(repo, 'out')
      const run = spawnSync(process.execPath, [join(repo, 'scripts', 'build-agent-control-bundle.mjs'), '--out-dir', outDir], { encoding: 'utf8', timeout: 60000 })
      assert.notEqual(run.status, 0, 'a dirty tree must be refused')
      assert.match(run.stderr, /uncommitted changes/)
      assert.ok(!existsSync(outDir), 'nothing is written on refusal')
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('writes a 0600 stamped bundle and a matching manifest, and prints the path', { skip: !haveCheckout && 'no git checkout available' }, () => {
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
