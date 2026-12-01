import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, symlinkSync, rmSync, realpathSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { PermissionManager } from '../src/permission-manager.js'
import { evaluateHookFloorRequest } from '../src/ws-permissions.js'
import { isFlooredTarget, isSecretReadTarget, FLOOR_SECRET_NAMES, CREDENTIAL_CONFIG_DIRS } from '../src/permission-floor.js'
import { SYMLINK_SUPPORTED, SKIP_NO_SYMLINK } from './helpers/symlink-support.js'

/**
 * A Grep rooted at a directory that holds read-floored files reads
 * those files. It prompts unless a glob narrows the search away from them.
 * A Glob (names only) and a search rooted above such a directory are unchanged. Fixtures are temp dirs.
 */

const silentLog = { info() {}, warn() {} }
let sandbox
let project

before(() => {
  sandbox = realpathSync.native(mkdtempSync(join(tmpdir(), 'floor-search-dirs-')))
  project = join(sandbox, 'project')
  mkdirSync(join(project, '.git'), { recursive: true })
  mkdirSync(join(project, '.claude'), { recursive: true })
  mkdirSync(join(project, '.config', 'git'), { recursive: true })
  mkdirSync(join(project, 'src'), { recursive: true })
})
after(() => rmSync(sandbox, { recursive: true, force: true }))

async function inProcessPrompts(tool, input, mode) {
  const pm = new PermissionManager({ log: silentLog, cwd: project })
  const events = []
  pm.on('permission_request', (d) => events.push(d))
  const p = pm.handlePermission(tool, input, null, mode)
  const prompted = events.length === 1
  if (prompted) pm.respondToPermission(events[0].requestId, 'deny')
  await p
  pm.destroy()
  return prompted
}

async function assertAll(tool, input, expected, label) {
  assert.equal(isFlooredTarget(tool, input, project), expected, `${label}: predicate`)
  assert.equal(evaluateHookFloorRequest({ tool_name: tool, tool_input: input }, project).floor, expected, `${label}: hook`)
  for (const mode of ['auto', 'acceptEdits']) {
    assert.equal(await inProcessPrompts(tool, input, mode), expected, `${label}: in-process ${mode}`)
  }
}

const DIRS = ['.git', '.claude', '.config/git']

describe('a search rooted at a directory holding read-floored files', () => {
  it('prompts for a Grep rooted there, in every spelling of the root', async () => {
    for (const dir of DIRS) {
      for (const spelling of [dir, `./${dir}`, `${dir}/`, `src/../${dir}`, join(project, dir), dir.toUpperCase()]) {
        await assertAll('Grep', { pattern: 'x', path: spelling }, true, `grep ${spelling}`)
      }
    }
  })

  it('prompts for a Grep whose pathless root is the cwd itself', () => {
    for (const dir of DIRS) {
      assert.equal(isFlooredTarget('Grep', { pattern: 'x' }, join(project, dir)), true, `pathless grep in ${dir}`)
    }
  })

  it('prompts for a root reached through a link', { skip: SYMLINK_SUPPORTED ? false : SKIP_NO_SYMLINK }, async () => {
    symlinkSync(join(project, '.git'), join(project, 'plain-link'))
    await assertAll('Grep', { pattern: 'x', path: 'plain-link' }, true, 'link to .git')
  })

  it('does not prompt when the selector narrows the search away from the files', async () => {
    await assertAll('Grep', { pattern: 'x', path: '.git', glob: '*.js' }, false, 'grep *.js')
    await assertAll('Grep', { pattern: 'x', path: '.claude', glob: '*.md' }, false, 'grep *.md in .claude')
  })

  it('prompts when the selector can reach a protected file or only excludes', async () => {
    await assertAll('Grep', { pattern: 'x', path: '.git', glob: 'config' }, true, 'glob names the file')
    await assertAll('Grep', { pattern: 'x', path: '.claude', glob: '*.json' }, true, 'glob reaches settings')
    await assertAll('Grep', { pattern: 'x', path: '.git', glob: '!*.js' }, true, 'exclusion only')
  })
})

describe('searches that are not rooted at such a directory are unchanged', () => {
  it('leaves project-root, subdirectory and other searches alone', async () => {
    await assertAll('Grep', { pattern: 'x' }, false, 'pathless grep at project root')
    await assertAll('Grep', { pattern: 'x', path: '.' }, false, 'grep .')
    await assertAll('Grep', { pattern: 'x', path: 'src' }, false, 'grep src')
    await assertAll('Glob', { pattern: '**/*' }, false, 'glob project root')
    await assertAll('Glob', { pattern: '*', path: 'src' }, false, 'glob src')
    await assertAll('Grep', { pattern: 'x', path: '.vscode' }, false, 'grep .vscode')
    await assertAll('Grep', { pattern: 'x', path: '.config' }, false, 'grep .config')
  })

  it('does not prompt for a Glob, which lists names only', async () => {
    for (const dir of DIRS) {
      await assertAll('Glob', { pattern: '*', path: dir }, false, `glob ${dir}`)
      assert.equal(isFlooredTarget('Glob', { pattern: '*' }, join(project, dir)), false, `pathless glob in ${dir}`)
    }
  })
})

describe('the searched directories stay consistent with the read floor', () => {
  // Every read-floored file that sits directly in a directory must have that
  // directory covered by the search rule, and every covered directory must hold
  // at least one read-floored file. Checked in both directions.
  it('covers exactly the parents of the read-floored credential files', () => {
    const floored = [
      ...FLOOR_SECRET_NAMES.credentialConfigPaths,
      `${FLOOR_SECRET_NAMES.claudeSettings.dir}/${FLOOR_SECRET_NAMES.claudeSettings.prefix}${FLOOR_SECRET_NAMES.claudeSettings.suffix}`,
    ]
    const parents = new Set(floored.map((f) => f.slice(0, f.lastIndexOf('/'))))
    const searched = new Set(CREDENTIAL_CONFIG_DIRS.map((dir) => dir.join('/')))
    // Both directions: no read-floored file's directory is missing from the
    // list the search rule uses, and the list holds no directory without one.
    for (const dir of parents) assert.ok(searched.has(dir), `${dir} holds a read-floored file but is not searched`)
    for (const dir of searched) assert.ok(parents.has(dir), `${dir} is searched but holds no read-floored file`)
    assert.deepEqual([...searched].sort(), [...DIRS].sort(), 'roster of directories')
    for (const dir of parents) {
      assert.equal(isFlooredTarget('Grep', { pattern: 'x', path: dir }, project), true, `${dir} searched`)
    }
    for (const file of floored) {
      assert.equal(isSecretReadTarget({ file_path: file }, project), true, `${file} is read-floored`)
    }
  })

  it('keeps the directory list derived from the read-floor tables, not restated', () => {
    const src = readFileSync(new URL('../src/permission-floor.js', import.meta.url), 'utf8')
    const at = src.indexOf('const CREDENTIAL_CONFIG_DIRS')
    assert.ok(at > 0, 'directory table present')
    assert.ok(/CREDENTIAL_CONFIG_SEQUENCES\.map/.test(src.slice(at, at + 300)), 'derived from the sequences table')
  })
})

describe('root names in other spellings', () => {
  it('prompts for a root written with compatibility or case-folded forms', async () => {
    for (const spelling of ['.\uFF47\uFF49\uFF54', '\uFF0Egit', '.G\u0130T', '.\uFF43\uFF4C\uFF41\uFF55\uFF44\uFF45', 'GIT~1', 'CLAUDE~1']) {
      assert.equal(isFlooredTarget('Grep', { pattern: 'x', path: spelling }, project), true, `grep ${JSON.stringify(spelling)}`)
    }
  })
})

describe('a search from a cwd whose own name is an 8.3 short name', () => {
  it('prompts for a pathless Grep and for path . from such a cwd', () => {
    for (const dir of ['GIT~1', 'CLAUDE~1', 'CONFIG~1/git']) {
      const cwd = join(project, dir)
      assert.equal(isFlooredTarget('Grep', { pattern: 'x' }, cwd), true, `pathless in ${dir}`)
      assert.equal(isFlooredTarget('Grep', { pattern: 'x', path: '.' }, cwd), true, `path . in ${dir}`)
    }
  })

  it('prompts when the cwd is a link resolving to such a directory', { skip: SYMLINK_SUPPORTED ? false : SKIP_NO_SYMLINK }, () => {
    mkdirSync(join(sandbox, 'GIT~2'), { recursive: true })
    symlinkSync(join(sandbox, 'GIT~2'), join(project, 'short-link'))
    assert.equal(isFlooredTarget('Grep', { pattern: 'x' }, join(project, 'short-link')), true, 'pathless via link')
    assert.equal(isFlooredTarget('Grep', { pattern: 'x', path: '.' }, join(project, 'short-link')), true, 'path . via link')
  })
})

describe('an allow rule does not stand in for the prompt', () => {
  function pmWith(cwd, setup) {
    const pm = new PermissionManager({ log: silentLog, cwd })
    setup(pm)
    const events = []
    pm.on('permission_request', (d) => events.push(d))
    return { pm, events }
  }
  async function prompts(setup, input, cwd = project) {
    const { pm, events } = pmWith(cwd, setup)
    const p = pm.handlePermission('Grep', input, null, 'default')
    const prompted = events.length === 1
    if (prompted) pm.respondToPermission(events[0].requestId, 'deny')
    const result = await p
    pm.destroy()
    return { prompted, result }
  }
  const RULES = {
    session: (pm) => pm.setRules([{ tool: 'Grep', decision: 'allow' }]),
    durable: (pm) => pm.setPersistentRules([{ tool: 'Grep', decision: 'allow' }]),
  }

  it('prompts for a rooted Grep under a session or durable Grep allow rule', async () => {
    for (const [kind, setup] of Object.entries(RULES)) {
      for (const dir of DIRS) {
        const { prompted } = await prompts(setup, { pattern: 'x', path: dir })
        assert.equal(prompted, true, `${kind} rule, ${dir}`)
      }
    }
  })

  it('prompts for a pathless Grep whose cwd is such a directory, and not from the project root', async () => {
    for (const [kind, setup] of Object.entries(RULES)) {
      for (const dir of DIRS) {
        const { prompted } = await prompts(setup, { pattern: 'x' }, join(project, dir))
        assert.equal(prompted, true, `${kind} rule, cwd ${dir}`)
      }
      const { prompted, result } = await prompts(setup, { pattern: 'x' })
      assert.equal(prompted, false, `${kind} rule, project root`)
      assert.equal(result.behavior, 'allow')
    }
  })
})
