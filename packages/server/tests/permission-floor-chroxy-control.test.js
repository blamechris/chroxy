import { describe, it, before, after, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, realpathSync, symlinkSync } from 'node:fs'
import path, { basename, join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'

import { PermissionManager } from '../src/permission-manager.js'
import { evaluateHookFloorRequest } from '../src/ws-permissions.js'
import { isFlooredTarget, CHROXY_CONTROL_TMP_DIRS, CHROXY_HOOKS_DIR, floorInternalsForTest } from '../src/permission-floor.js'
import { CliSession } from '../src/cli-session.js'
import { ClaudeTuiSession } from '../src/claude-tui-session.js'
import { DockerByokSession } from '../src/docker-byok-session.js'
import { SYMLINK_SUPPORTED, SKIP_NO_SYMLINK } from './helpers/symlink-support.js'

/**
 * Chroxy's per-session control files and state need a decision in every mode,
 * on both pipelines: everything under the per-session temp bases except a
 * session directory's attachments subtree (where a claude-tui session writes
 * the attachments the agent reads), the Chroxy config directory (reads and
 * writes) except the session worktrees inside it, and the installed hooks
 * directory (writes).
 *
 * Only path strings are used for the temp-dir and hooks-dir targets: nothing is
 * created there. The config directory is a per-test temp dir.
 */

const silentLog = { info() {}, warn() {}, debug() {}, error() {} }

let sandbox
let project
let configRoot
let savedConfigDir

before(() => {
  sandbox = realpathSync.native(mkdtempSync(join(tmpdir(), 'floor-control-')))
  project = join(sandbox, 'project')
  configRoot = join(sandbox, 'chroxy-config')
  mkdirSync(project, { recursive: true })
  mkdirSync(join(configRoot, 'worktrees', 'w1'), { recursive: true })
  mkdirSync(join(configRoot, 'orchestration', 'worktrees', 'o1'), { recursive: true })
  if (SYMLINK_SUPPORTED) symlinkSync(configRoot, join(configRoot, 'worktrees', 'w1', 'cfg-link'))
})
after(() => rmSync(sandbox, { recursive: true, force: true }))

beforeEach(() => {
  savedConfigDir = process.env.CHROXY_CONFIG_DIR
  process.env.CHROXY_CONFIG_DIR = configRoot
})
afterEach(() => {
  if (savedConfigDir === undefined) delete process.env.CHROXY_CONFIG_DIR
  else process.env.CHROXY_CONFIG_DIR = savedConfigDir
})

async function inProcessPrompts(tool, input, mode, cwd, rules) {
  const pm = new PermissionManager({ log: silentLog, cwd })
  if (rules) pm.setRules(rules)
  const events = []
  pm.on('permission_request', (d) => events.push(d))
  const p = pm.handlePermission(tool, input, null, mode)
  const prompted = events.length === 1
  if (prompted) pm.respondToPermission(events[0].requestId, 'deny')
  const result = await p
  pm.destroy()
  // No prompt means the call was answered: it must have been allowed.
  if (!prompted) assert.equal(result.behavior, 'allow', `${mode} ${tool} answered without a prompt`)
  return prompted
}
const hookFloors = (tool, input, cwd) => evaluateHookFloorRequest({ tool_name: tool, tool_input: input }, cwd).floor

async function assertDecision(tool, input, cwd, expected) {
  assert.equal(isFlooredTarget(tool, input, cwd), expected, `floor ${tool} ${JSON.stringify(input)}`)
  assert.equal(hookFloors(tool, input, cwd), expected, `hook probe ${tool} ${JSON.stringify(input)}`)
  // A target the floor clears is still subject to acceptEdits' session-directory
  // rule (tests/accept-edits-session-directory.test.js), so only auto is asked.
  for (const mode of expected ? ['auto', 'acceptEdits'] : ['auto']) {
    assert.equal(await inProcessPrompts(tool, input, mode, cwd), expected, `in-process ${mode} ${tool} ${JSON.stringify(input)}`)
  }
}

const tmpBase = (name) => join(tmpdir(), name)
// One file of each kind the sessions write, plus names they do not write.
const CONTROL_FILES = [
  'permission-mode', 'settings.json', 'native-route.json', 'askuserquestion-active', 'owner.pid',
  'pre-1.json', 'post-1.json', 'stop-1.json', 's-1.env',
  'pre-1', 'stop-x', 'notes.txt', join('sub', 'a.txt'), join('attachment', 'm-1', 'a.png'),
]
// Names a case-insensitive, normalising filesystem treats as the names above.
const CANONICAL_VARIANTS = ['\u017Fettings.json', 'permi\u017F\u017Fion-mode', 'SETTINGS.JSON', 'Owner.Pid']

describe('the temp-dir bases each session class uses are the ones the floor names', () => {
  it('CliSession, ClaudeTuiSession and DockerByokSession bases', () => {
    for (const base of [CliSession.PERMISSION_MODE_SIDECAR_BASE, ClaudeTuiSession.SINK_BASE, DockerByokSession.ENV_FILE_BASE]) {
      assert.equal(base, join(tmpdir(), basename(base)))
      assert.ok(CHROXY_CONTROL_TMP_DIRS.includes(basename(base)), `${basename(base)} is not floored`)
    }
  })
})

describe('per-session control files under the temp dir prompt, for reads and writes', () => {
  for (const name of CHROXY_CONTROL_TMP_DIRS) {
    it(`every file in a ${name} session directory outside attachments`, async () => {
      for (const file of CONTROL_FILES) {
        const target = join(tmpBase(name), 's-1', file)
        await assertDecision('Write', { file_path: target, content: 'x' }, project, true)
        await assertDecision('Edit', { file_path: target, old_string: 'a', new_string: 'b' }, project, true)
        await assertDecision('Read', { file_path: target }, project, true)
      }
    })
    it(`a Glob or Grep rooted at ${name} or at a session directory in it`, async () => {
      for (const root of [tmpBase(name), join(tmpBase(name), 's-1')]) {
        await assertDecision('Glob', { pattern: '**/*', path: root }, project, true)
        await assertDecision('Grep', { pattern: 'x', path: root }, project, true)
      }
    })
  }
  it('a spelling the filesystem treats as the same name prompts in auto', async () => {
    for (const file of CANONICAL_VARIANTS) {
      await assertDecision('Write', { file_path: join(tmpBase('chroxy-claude-tui'), 's-1', file), content: 'x' }, project, true)
    }
  })
  it('a file directly in a base prompts', async () => {
    await assertDecision('Write', { file_path: join(tmpBase('chroxy-claude-cli'), 'stray.txt'), content: 'x' }, project, true)
  })
  it('a link in the project to a file in a session directory prompts', { skip: process.platform === 'win32' ? 'os.tmpdir() follows TMPDIR on POSIX only' : (SYMLINK_SUPPORTED ? false : SKIP_NO_SYMLINK) }, async () => {
    // The temp dir is pointed at the sandbox for this case, so the link never
    // names the real temp bases.
    const fakeTmp = join(sandbox, 'fake-tmp')
    mkdirSync(fakeTmp, { recursive: true })
    const saved = process.env.TMPDIR
    process.env.TMPDIR = fakeTmp
    try {
      assert.equal(tmpdir(), fakeTmp)
      symlinkSync(join(fakeTmp, 'chroxy-claude-tui', 's-1', 'notes.txt'), join(project, 'session-link'))
      await assertDecision('Write', { file_path: 'session-link', content: 'x' }, project, true)
      await assertDecision('Read', { file_path: 'session-link' }, project, true)
    } finally {
      if (saved === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = saved
      rmSync(join(project, 'session-link'), { force: true })
    }
  })
  it('a patch that renames a file onto a control file', async () => {
    const target = join(tmpBase('chroxy-claude-cli'), 's-1', 'settings.json')
    const input = { file_path: project, changes: [{ path: join(project, 'a.txt'), kind: { type: 'update', move_path: target } }] }
    assert.equal(isFlooredTarget('apply_patch', input, project), true)
    assert.equal(await inProcessPrompts('apply_patch', input, 'auto', project), true)
    assert.equal(await inProcessPrompts('apply_patch', input, 'acceptEdits', project), true)
  })
  it('a Grep rooted above the bases prompts; a Glob there lists names only and does not', async () => {
    await assertDecision('Grep', { pattern: 'x', path: tmpdir() }, project, true)
    assert.equal(isFlooredTarget('Glob', { pattern: '*.txt', path: tmpdir() }, project), false)
  })
})

describe('a session directory\'s attachments subtree is ordinary', () => {
  const sinkDir = join(tmpBase('chroxy-claude-tui'), 's-1')
  it('a claude-tui attachment is readable in auto', async () => {
    await assertDecision('Read', { file_path: join(sinkDir, 'attachments', 'm', 'a.png') }, project, false)
  })
  it('in its canonical spelling too', async () => {
    await assertDecision('Read', { file_path: join(sinkDir, 'Attachments', 'm', 'a.png') }, project, false)
    // U+017F folds to `s`; a comparison without Unicode folding misses it.
    await assertDecision('Read', { file_path: join(sinkDir, 'attachment\u017F', 'm', 'a.png') }, project, false)
  })
  it('a name that only strips to attachments is not the subtree', async () => {
    await assertDecision('Read', { file_path: join(sinkDir, 'attachments.', 'm', 'a.png') }, project, true)
    await assertDecision('Read', { file_path: join(sinkDir, 'attachments:x', 'm', 'a.png') }, project, true)
  })
  it('attachments/../<file> is the session directory', async () => {
    await assertDecision('Read', { file_path: join(sinkDir, 'attachments') + '/../pre-x' }, project, true)
  })
  it('a session directory named attachments is a session directory', async () => {
    await assertDecision('Read', { file_path: join(tmpBase('chroxy-claude-tui'), 'attachments', 'pre-x.json') }, project, true)
  })
  it('a Glob or Grep rooted in the attachments directory', async () => {
    await assertDecision('Glob', { pattern: '*', path: join(sinkDir, 'attachments', 'm') }, project, false)
    await assertDecision('Grep', { pattern: 'x', path: join(sinkDir, 'attachments', 'm') }, project, false)
    await assertDecision('Grep', { pattern: 'x', path: join(sinkDir, 'attachments') }, project, false)
  })
  it('attachments one level too deep, or directly in a base, is not the subtree', async () => {
    await assertDecision('Read', { file_path: join(sinkDir, 'sub', 'attachments', 'a.png') }, project, true)
    await assertDecision('Read', { file_path: join(tmpBase('chroxy-claude-tui'), 'attachments', 'a.png') }, project, true)
  })
  it('a case or Unicode-fold spelling of a base is the base', async () => {
    await assertDecision('Read', { file_path: join(tmpdir(), 'CHROXY-CLAUDE-TUI', 's-1', 'notes.txt') }, project, true)
    // U+0130 folds to `i`; a comparison without Unicode folding misses it.
    await assertDecision('Read', { file_path: join(tmpdir(), 'chroxy-claude-tu\u0130', 's-1', 'notes.txt') }, project, true)
  })
  it('a lookalike sibling of a base is ordinary', async () => {
    await assertDecision('Write', { file_path: join(tmpdir(), 'chroxy-claude-cli-other', 's-1', 'settings.json'), content: 'x' }, project, false)
  })
})

describe('the temp dir in the spelling the filesystem expands it to', () => {
  // On a Windows host whose temp dir is written with 8.3 short names this is a
  // different spelling of the same directory; elsewhere it may be the same one.
  const expanded = () => realpathSync.native(tmpdir())
  it('a control file prompts', async () => {
    await assertDecision('Write', { file_path: join(expanded(), 'chroxy-claude-cli', 's-1', 'permission-mode'), content: 'x' }, project, true)
    await assertDecision('Read', { file_path: join(expanded(), 'chroxy-claude-tui', 's-1', 'settings.json') }, project, true)
  })
  it('an attachment is ordinary', async () => {
    await assertDecision('Read', { file_path: join(expanded(), 'chroxy-claude-tui', 's-1', 'attachments', 'm', 'a.png') }, project, false)
  })
})

describe('a temp dir written with 8.3 short names (simulated)', () => {
  // A Windows `%TEMP%` under a long profile name is written with short names,
  // and the floor's own resolution keeps them: the root resolver here returns
  // its input. The expanded spelling is what `realpathSync.native` returns.
  const root = resolve(sep, 'chroxy-floor-short-tmp')
  const written = join(root, 'Users', 'LONGNA~1', 'AppData', 'Local', 'Temp')
  const longForm = join(root, 'Users', 'Long Name', 'AppData', 'Local', 'Temp')
  const cwd = join(root, 'work', 'project')
  const opts = (extra = {}) => ({ tmpDir: written, nativeRealpath: (p) => (p === written ? longForm : p), resolveRootFn: (p) => p, ...extra })
  const verdict = (target, extra) => floorInternalsForTest.scanVerdict(cwd, target, opts(extra))

  it('an attachment in the written spelling is ordinary, for reads and writes', () => {
    const target = join(written, 'chroxy-claude-tui', 's-1', 'attachments', 'm', 'a.png')
    assert.equal(verdict(target, { secretsOnly: true }), false)
    assert.equal(verdict(target), false)
  })
  it('a control file prompts in either spelling', () => {
    for (const tmp of [written, longForm]) {
      assert.equal(verdict(join(tmp, 'chroxy-claude-cli', 's-1', 'permission-mode'), { secretsOnly: true }), true, tmp)
      assert.equal(verdict(join(tmp, 'chroxy-claude-tui', 's-1', 'settings.json')), true, tmp)
      assert.equal(verdict(join(tmp, 'chroxy-byok', 's-1', 's-1.env'), { secretsOnly: true }), true, tmp)
    }
  })
  it('a lookalike sibling of a base is ordinary', () => {
    assert.equal(verdict(join(written, 'chroxy-claude-cli-other', 's-1', 'settings.json')), false)
  })
  it('a short name below the temp dir still prompts', () => {
    assert.equal(verdict(join(written, 'chroxy-claude-tui', 's-1', 'ATTACH~1', 'm', 'a.png'), { secretsOnly: true }), true)
    assert.equal(verdict(join(written, 'CHROXY~1', 's-1', 'notes.txt'), { secretsOnly: true }), true)
    assert.equal(verdict(join(longForm, 'chroxy-claude-tui', 's-1', 'attachments', 'CLAUDE~1', 'settings.json')), true)
  })
  it('a prefix that is not the temp dir is not expanded', () => {
    const other = join(root, 'Users', 'LONGNA~2', 'AppData', 'Local', 'Temp', 'chroxy-claude-tui', 's-1', 'attachments', 'a.png')
    assert.equal(verdict(other, { secretsOnly: true }), true)
    // A name the filesystem strips to the temp dir's is not the same name.
    const stripped = join(root, 'Users', 'LONGNA~1.', 'AppData', 'Local', 'Temp', 'chroxy-claude-tui', 's-1', 'attachments', 'a.png')
    assert.equal(verdict(stripped, { secretsOnly: true }), true)
  })
  it('when the expansion fails, the written spelling prompts as before', () => {
    const target = join(written, 'chroxy-claude-tui', 's-1', 'attachments', 'm', 'a.png')
    assert.equal(verdict(target, { secretsOnly: true, nativeRealpath: () => { throw new Error('EPERM') } }), true)
  })
  it('a config directory and hooks directory under the temp dir prompt in either spelling', () => {
    // Both roots are given in the written short spelling; the root resolver
    // keeps it, as on a Windows host.
    const hooksDir = join(written, 'chroxy-server', 'hooks')
    process.env.CHROXY_CONFIG_DIR = join(written, 'chroxy-cfg')
    for (const tmp of [written, longForm]) {
      const config = join(tmp, 'chroxy-cfg', 'config.json')
      const hook = join(tmp, 'chroxy-server', 'hooks', 'permission-hook.sh')
      assert.equal(verdict(config, { secretsOnly: true, hooksDir }), true, `read ${config}`)
      assert.equal(verdict(config, { hooksDir }), true, `write ${config}`)
      assert.equal(verdict(hook, { hooksDir }), true, `write ${hook}`)
      // Control: an ordinary file beside them is not floored.
      assert.equal(verdict(join(tmp, 'chroxy-server', 'notes.txt'), { hooksDir }), false, tmp)
    }
  })
  it('a sibling whose name only begins with the temp dir\'s last name is not the temp dir', () => {
    const sibling = join(root, 'Users', 'LONGNA~1', 'AppData', 'Local', 'Temp2', 'chroxy-claude-tui', 's-1', 'attachments', 'a.png')
    assert.equal(floorInternalsForTest.expandTmpPrefix(sibling, { tmpDir: written, nativeRealpath: opts().nativeRealpath, pathImpl: path }), sibling)
    assert.equal(verdict(sibling, { secretsOnly: true }), true)
  })
})

describe('the temp-dir prefix rewrite follows each platform\'s path rules', () => {
  const expand = (p, pathImpl, tmpDir, longForm) =>
    floorInternalsForTest.expandTmpPrefix(p, { tmpDir, nativeRealpath: (q) => (q === tmpDir ? longForm : q), pathImpl })
  describe('win32', () => {
    const w = path.win32
    const tmp = 'C:\\Users\\LONGNA~1\\AppData\\Local\\Temp'
    const long = 'C:\\Users\\Long Name\\AppData\\Local\\Temp'
    const win = (p) => expand(p, w, tmp, long)
    it('the written spelling, and either separator, is expanded', () => {
      assert.equal(win(tmp + '\\chroxy-claude-tui\\s-1'), long + '\\chroxy-claude-tui\\s-1')
      assert.equal(win('C:/Users/LONGNA~1/AppData/Local/Temp/chroxy-claude-tui/s-1'), long + '\\chroxy-claude-tui\\s-1')
      assert.equal(win(tmp), long)
    })
    it('a spelling differing in ASCII case alone matches', () => {
      assert.equal(win('c:\\users\\longna~1\\appdata\\local\\TEMP\\x'), long + '\\x')
    })
    it('a spelling differing in non-ASCII case does not', () => {
      const tmpU = 'C:\\Users\\LONGNA~1\\T\u00e8mp'
      const longU = 'C:\\Users\\Long Name\\T\u00e8mp'
      const other = 'C:\\Users\\LONGNA~1\\T\u00c8MP\\x'
      assert.equal(expand(other, w, tmpU, longU), other)
      assert.equal(expand(tmpU + '\\x', w, tmpU, longU), longU + '\\x')
    })
    it('another drive, a UNC path or a drive-relative root is not rewritten', () => {
      for (const p of [
        'D:\\Users\\LONGNA~1\\AppData\\Local\\Temp\\x',
        '\\\\server\\share\\Users\\LONGNA~1\\AppData\\Local\\Temp\\x',
        '\\Users\\LONGNA~1\\AppData\\Local\\Temp\\x',
      ]) assert.equal(win(p), p)
    })
    it('a partial last name is not the temp dir', () => {
      const p = 'C:\\Users\\LONGNA~1\\AppData\\Local\\Temp2\\x'
      assert.equal(win(p), p)
    })
  })
  describe('posix', () => {
    const x = path.posix
    const tmp = '/home/LONGNA~1/tmp'
    const long = '/home/long-name/tmp'
    const posix = (p) => expand(p, x, tmp, long)
    it('the written spelling is expanded', () => {
      assert.equal(posix(tmp + '/chroxy-claude-tui/s-1'), long + '/chroxy-claude-tui/s-1')
    })
    it('case is significant and a backslash is part of a name', () => {
      assert.equal(posix('/HOME/LONGNA~1/tmp/x'), '/HOME/LONGNA~1/tmp/x')
      assert.equal(posix('/home/LONGNA~1/tmp\\x'), '/home/LONGNA~1/tmp\\x')
    })
  })
})

describe('links inside the per-session temp directories', { skip: process.platform === 'win32' ? 'os.tmpdir() follows TMPDIR on POSIX only' : (SYMLINK_SUPPORTED ? false : SKIP_NO_SYMLINK) }, () => {
  // The temp dir is pointed at the sandbox, so nothing is created under the
  // real temp bases.
  let fakeTmp
  let saved
  let base
  before(() => {
    fakeTmp = join(sandbox, 'fake-tmp-links')
    base = join(fakeTmp, 'chroxy-claude-tui')
    mkdirSync(join(base, 's-1', 'attachments', 'm'), { recursive: true })
    mkdirSync(join(base, 's-2'), { recursive: true })
    symlinkSync(join(base, 's-1', 'settings.json'), join(base, 's-1', 'attachments', 'm', 'a.png'))
    symlinkSync(join(base, 's-1'), join(base, 's-2', 'attachments'))
  })
  beforeEach(() => {
    saved = process.env.TMPDIR
    process.env.TMPDIR = fakeTmp
    assert.equal(tmpdir(), fakeTmp)
  })
  afterEach(() => {
    if (saved === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = saved
  })
  it('a link inside attachments that points at a control file prompts', async () => {
    await assertDecision('Read', { file_path: join(base, 's-1', 'attachments', 'm', 'a.png') }, project, true)
  })
  it('an attachments directory that is a link to another session directory prompts', async () => {
    await assertDecision('Read', { file_path: join(base, 's-2', 'attachments', 'settings.json') }, project, true)
    await assertDecision('Grep', { pattern: 'x', path: join(base, 's-2', 'attachments') }, project, true)
  })
})

describe('the Chroxy config directory prompts, for reads and writes', () => {
  it('its configuration, connection, hook settings and logs', async () => {
    await assertDecision('Read', { file_path: join(configRoot, 'connection.json') }, project, true)
    await assertDecision('Write', { file_path: join(configRoot, 'config.json'), content: '{}' }, project, true)
    await assertDecision('Edit', { file_path: join(configRoot, 'claude-cli-hook-settings.json'), old_string: 'a', new_string: 'b' }, project, true)
    await assertDecision('Read', { file_path: join(configRoot, 'logs', 'chroxy.log') }, project, true)
  })
  it('reached from a session worktree inside it through ..', async () => {
    const cwd = join(configRoot, 'worktrees', 'w1')
    await assertDecision('Read', { file_path: '../../connection.json' }, cwd, true)
  })
  it('reached through a symlink inside a session worktree', { skip: SYMLINK_SUPPORTED ? false : SKIP_NO_SYMLINK }, async () => {
    const cwd = join(configRoot, 'worktrees', 'w1')
    await assertDecision('Read', { file_path: 'cfg-link/connection.json' }, cwd, true)
    await assertDecision('Write', { file_path: 'cfg-link/config.json', content: '{}' }, cwd, true)
  })
  it('a Grep rooted above it prompts whatever its glob; a Glob there does not', async () => {
    await assertDecision('Grep', { pattern: 'x', path: sandbox, glob: 'connection.*' }, project, true)
    await assertDecision('Grep', { pattern: 'x', path: sandbox, glob: '*.ts' }, project, true)
    await assertDecision('Grep', { pattern: 'x', path: sandbox }, project, true)
    assert.equal(isFlooredTarget('Glob', { pattern: '**/*.json', path: sandbox }, project), false)
  })
  it('a project-rooted Grep does not', async () => {
    await assertDecision('Grep', { pattern: 'x' }, project, false)
    await assertDecision('Grep', { pattern: 'x', path: project, glob: '*.ts' }, project, false)
  })
  it('ordinary files inside a session worktree there do not', async () => {
    const cwd = join(configRoot, 'worktrees', 'w1')
    await assertDecision('Write', { file_path: join(cwd, 'src', 'a.js'), content: 'x' }, cwd, false)
    const orch = join(configRoot, 'orchestration', 'worktrees', 'o1')
    await assertDecision('Edit', { file_path: join(orch, 'a.js'), old_string: 'a', new_string: 'b' }, orch, false)
  })
})

describe('a target that starts with ~ is judged as the home path it names', () => {
  let saved
  beforeEach(() => {
    saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
    process.env.HOME = sandbox
    process.env.USERPROFILE = sandbox
  })
  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  it('~/<config dir>/... prompts for a read and a write', async () => {
    await assertDecision('Read', { file_path: '~/chroxy-config/connection.json' }, project, true)
    await assertDecision('Write', { file_path: '~/chroxy-config/config.json', content: '{}' }, project, true)
  })
  it('a Grep rooted at ~ reaches the config directory', async () => {
    await assertDecision('Grep', { pattern: 'x', path: '~' }, project, true)
  })
  it('~/<ordinary file> is not floored', async () => {
    await assertDecision('Read', { file_path: '~/notes.txt' }, project, false)
  })
})

describe('the floor answers before allow rules, in every mode', () => {
  const target = () => join(tmpBase('chroxy-claude-tui'), 's-1', 'settings.json')
  const rules = [{ tool: 'Read', decision: 'allow' }, { tool: 'Write', decision: 'allow' }]
  for (const mode of ['approve', 'acceptEdits', 'auto']) {
    it(`${mode}: a broad Read / Write allow rule does not answer for a control file or the config directory`, async () => {
      assert.equal(await inProcessPrompts('Read', { file_path: target() }, mode, project, rules), true)
      assert.equal(await inProcessPrompts('Write', { file_path: target(), content: 'x' }, mode, project, rules), true)
      for (const file of CANONICAL_VARIANTS) {
        const variant = join(tmpBase('chroxy-claude-tui'), 's-1', file)
        assert.equal(await inProcessPrompts('Write', { file_path: variant, content: 'x' }, mode, project, rules), true, file)
      }
      assert.equal(await inProcessPrompts('Read', { file_path: join(configRoot, 'connection.json') }, mode, project, rules), true)
    })
  }
  it('control: the same rules allow an ordinary project file in approve', async () => {
    assert.equal(await inProcessPrompts('Write', { file_path: join(project, 'a.txt'), content: 'x' }, 'approve', project, rules), false)
  })
})

describe('the installed hooks directory is named from the module location', () => {
  const moduleUrl = new URL('../src/permission-floor.js', import.meta.url).href
  it('is the hooks directory beside src when the module is loaded from a file', () => {
    const expected = fileURLToPath(new URL('../hooks', moduleUrl))
    assert.equal(CHROXY_HOOKS_DIR, expected)
    assert.equal(CHROXY_HOOKS_DIR, resolve(fileURLToPath(new URL('.', import.meta.url)), '..', 'hooks'))
    assert.equal(floorInternalsForTest.hooksDirFor(moduleUrl), expected)
    assert.equal(floorInternalsForTest.hooksDirFor(pathToFileURL(fileURLToPath(moduleUrl)).href), expected)
  })
  it('names no directory, without throwing, when the module is not loaded from a file', () => {
    for (const url of ['http://localhost:3000/src/permission-floor.js', 'data:text/javascript,export{}', 'node:permission-floor']) {
      assert.equal(floorInternalsForTest.hooksDirFor(url), null, url)
    }
  })
})

describe('a protected config subtree that is a link is judged at its target too', () => {
  // The config directory's logs subtree is a link to a directory inside the
  // session's project. The file-operation rules cover the linked directory by
  // its own path; the floor does the same.
  let linkedConfig
  let realLogs
  before(() => {
    linkedConfig = join(sandbox, 'chroxy-config-linked-logs')
    realLogs = join(project, 'daemon-logs')
    mkdirSync(linkedConfig, { recursive: true })
    mkdirSync(realLogs, { recursive: true })
    if (SYMLINK_SUPPORTED) symlinkSync(realLogs, join(linkedConfig, 'logs'))
  })
  beforeEach(() => { process.env.CHROXY_CONFIG_DIR = linkedConfig })

  it('a Write, Edit or Read addressed by the linked directory\'s own path prompts', { skip: SKIP_NO_SYMLINK }, async () => {
    const file = join(realLogs, 'chroxy.log')
    await assertDecision('Write', { file_path: file, content: 'x' }, project, true)
    await assertDecision('Edit', { file_path: file, old_string: 'a', new_string: 'b' }, project, true)
    await assertDecision('Read', { file_path: file }, project, true)
    await assertDecision('Write', { file_path: join(realLogs, 'new', 'x.log'), content: 'x' }, project, true)
  })
  it('the same paths through the config directory still prompt', { skip: SKIP_NO_SYMLINK }, async () => {
    await assertDecision('Write', { file_path: join(linkedConfig, 'logs', 'chroxy.log'), content: 'x' }, project, true)
  })
  it('a Grep rooted above the linked directory prompts; one beside it does not', { skip: SKIP_NO_SYMLINK }, async () => {
    mkdirSync(join(project, 'src'), { recursive: true })
    await assertDecision('Grep', { pattern: 'x', path: project }, project, true)
    await assertDecision('Grep', { pattern: 'x', path: join(project, 'src') }, project, false)
  })
  it('control: an ordinary project file beside it does not prompt', { skip: SKIP_NO_SYMLINK }, async () => {
    await assertDecision('Write', { file_path: join(project, 'notes.txt'), content: 'x' }, project, false)
  })
})

describe('when the installed hooks directory cannot be named', () => {
  it('a write to any path through a hooks directory prompts, a read does not, and the state is reported once', () => {
    const before = floorInternalsForTest.unknownHooksDirReports()
    assert.equal(floorInternalsForTest.hooksVerdict('/opt/chroxy/server/hooks/permission-hook.sh', { hooksDir: null }), true)
    assert.equal(floorInternalsForTest.hooksVerdict('/opt/chroxy/server/HOOKS/permission-hook.sh', { hooksDir: null }), true)
    assert.equal(floorInternalsForTest.hooksVerdict('/opt/chroxy/server/hooks', { hooksDir: null }), true)
    assert.equal(floorInternalsForTest.hooksVerdict('/opt/chroxy/server/hooks/permission-hook.sh', { hooksDir: null, secretsOnly: true }), false)
    assert.equal(floorInternalsForTest.hooksVerdict('/work/project/src/app.js', { hooksDir: null }), false)
    assert.equal(floorInternalsForTest.unknownHooksDirReports(), before === 0 ? 1 : before)
    assert.ok(floorInternalsForTest.unknownHooksDirReports() <= 1)
  })
  it('control: with the directory named, only paths under it are judged', () => {
    const before = floorInternalsForTest.unknownHooksDirReports()
    assert.equal(floorInternalsForTest.hooksVerdict(join(CHROXY_HOOKS_DIR, 'permission-hook.sh'), { hooksDir: CHROXY_HOOKS_DIR }), true)
    assert.equal(floorInternalsForTest.hooksVerdict('/opt/other/hooks/permission-hook.sh', { hooksDir: CHROXY_HOOKS_DIR }), false)
    assert.equal(floorInternalsForTest.unknownHooksDirReports(), before)
  })
  it('the module loaded from source names it', () => {
    assert.notEqual(CHROXY_HOOKS_DIR, null)
  })
})

describe('the installed hooks directory prompts for writes', () => {
  const hook = join(CHROXY_HOOKS_DIR, 'permission-hook.sh')
  it('Write / Edit of the permission hook', async () => {
    await assertDecision('Write', { file_path: hook, content: 'x' }, project, true)
    await assertDecision('Edit', { file_path: hook, old_string: 'a', new_string: 'b' }, project, true)
  })
  it('a Read of it does not', () => {
    assert.equal(isFlooredTarget('Read', { file_path: hook }, project), false)
  })
})
