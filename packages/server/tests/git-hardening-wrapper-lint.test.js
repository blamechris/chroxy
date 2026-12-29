import { it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'

for (const api of ['execFileWithGitConfig', 'execFileWithGitConfigSync', 'spawnWithGitConfigSync']) {
  it(`argv lint follows ${api} imports and still requires a ref guard`, () => {
    const root = mkdtempSync(join(tmpdir(), 'chroxy-git-wrapper-lint-'))
    try {
      const src = join(root, 'src')
      mkdirSync(src)
      const catalogue = join(root, 'catalogue.mjs')
      writeFileSync(catalogue, 'export const AUDITED_SINKS = []\n')
      const fixture = join(src, 'caller.js')
      const run = () => spawnSync(process.execPath, [resolve('scripts/lint-argv-sinks.mjs'), '--src-dir', src, '--catalogue', catalogue], { encoding: 'utf8', timeout: 10000 })
      const source = `import { ${api} as run } from './git-hardening.js'\nexport function diff(ref) { run('git', ['diff', ref]) }\n`
      writeFileSync(fixture, source)
      const unguarded = run()
      assert.equal(unguarded.status, 1, 'an unguarded variable must fail normally')
      assert.ok(unguarded.stderr.includes('ref'), 'the finding identifies the variable')
      writeFileSync(fixture, source.replace("['diff', ref]", "['diff', '--', ref]"))
      const guarded = run()
      assert.equal(guarded.status, 0, guarded.stderr)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
}
