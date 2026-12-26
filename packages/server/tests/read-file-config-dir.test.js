import { describe, it, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, mkdir, symlink, writeFile, realpath } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'
import { createFileOps } from '../src/ws-file-ops/index.js'
import { CONFIG_DIR_REFUSAL } from '../src/ws-file-ops/common.js'
import { SKIP_NO_SYMLINK } from './helpers/symlink-support.js'

// Files directly in the daemon's config directory are daemon-managed state, so the
// generic file viewer (`read_file`) treats reads the same way generic writes already
// do (see write-file-config-dir.test.js): the config directory itself and any file
// directly in it answer one refusal, whether or not the name exists. Subtrees stay
// readable on purpose: chroxy's own session worktrees live at <configDir>/worktrees/<id>.
// Everything runs in a temp tree with CHROXY_CONFIG_DIR pointed into it; the real
// config dir is never touched.

describe('generic file reads refuse the config directory and its direct children', () => {
  let root, home, cfg, project, fileOps, savedEnv
  const out = []
  const send = (_ws, msg) => out.push(msg)
  const ws = {}
  const MARKER = 'fixture-marker-7c1d'

  // One read, one reply. Collapse to the reply object so a failing assertion prints
  // a short message instead of a whole fixture.
  async function read(requestedPath, cwd, requestId) {
    out.length = 0
    await fileOps.readFile(ws, requestedPath, cwd, requestId)
    assert.equal(out.length, 1, 'exactly one file_content reply')
    assert.equal(out[0].type, 'file_content')
    return out[0]
  }

  // Assigning `undefined` to a process.env key stores the string "undefined".
  function restoreConfigDir(prev) {
    if (prev === undefined) delete process.env.CHROXY_CONFIG_DIR
    else process.env.CHROXY_CONFIG_DIR = prev
  }

  function assertRefused(reply, label) {
    assert.equal(reply.error, CONFIG_DIR_REFUSAL, `${label}: refusal text`)
    assert.equal(reply.content, null, `${label}: no content`)
    assert.equal(reply.size, null, `${label}: no size`)
    assert.equal(reply.truncated, false, `${label}: not truncated`)
    assert.ok(!JSON.stringify(reply).includes(MARKER), `${label}: fixture text absent from the reply`)
  }

  before(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'chroxy-cfgread-')))
    home = join(root, 'home')
    cfg = join(home, '.chroxy')
    project = join(home, 'project')
    await mkdir(cfg, { recursive: true })
    await mkdir(project, { recursive: true })
    await writeFile(join(cfg, 'state.json'), JSON.stringify({ note: MARKER }))
    await writeFile(join(project, 'ordinary.txt'), `plain ${MARKER}\n`)
    savedEnv = process.env.CHROXY_CONFIG_DIR
    process.env.CHROXY_CONFIG_DIR = cfg
    fileOps = createFileOps(send)
  })
  after(async () => {
    if (savedEnv === undefined) delete process.env.CHROXY_CONFIG_DIR
    else process.env.CHROXY_CONFIG_DIR = savedEnv
    await rm(root, { recursive: true, force: true })
  })
  beforeEach(() => { out.length = 0 })

  it('a file directly in the config dir is refused from a session whose cwd is the PARENT of the config dir', async () => {
    assertRefused(await read('.chroxy/state.json', home), 'parent cwd')
  })

  it('a session whose cwd IS the config dir is refused', async () => {
    assertRefused(await read('state.json', cfg), 'config dir cwd')
  })

  it('a missing name directly in the config dir answers the same refusal as an existing one, not "File not found"', async () => {
    const reply = await read('.chroxy/absent.json', home)
    assertRefused(reply, 'missing top-level name')
    assert.notEqual(reply.error, 'File not found')
  })

  it('a missing name nested under a NEW top-level name is refused too (absent-dir/x.json)', async () => {
    assertRefused(await read('.chroxy/absent-dir/x.json', home), 'missing nested name')
  })

  it('the config dir itself is refused, rather than reported as a directory', async () => {
    assertRefused(await read('.chroxy', home), 'config dir itself')
  })

  it('a directory directly in the config dir is refused, rather than reported as a directory (as a write to it is)', async () => {
    await mkdir(join(cfg, 'plain-dir'), { recursive: true })
    assertRefused(await read('.chroxy/plain-dir', home), 'direct-child directory')
  })

  it('a refusal echoes the request nonce, for an existing name and a missing one', async () => {
    for (const name of ['state.json', 'absent.json']) {
      const reply = await read(`.chroxy/${name}`, home, `nonce-${name}`)
      assertRefused(reply, name)
      assert.equal(reply.requestId, `nonce-${name}`)
    }
  })

  it('a refusal comes before any size or type check: a large file and an image directly in the config dir reveal neither', async () => {
    await writeFile(join(cfg, 'big.log'), Buffer.alloc(600 * 1024, 0x61))
    await writeFile(join(cfg, 'pic.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]))
    await writeFile(join(cfg, 'blob.bin'), Buffer.from([0x00, 0x01, 0x02]))
    for (const name of ['big.log', 'pic.png', 'blob.bin']) {
      const reply = await read(`.chroxy/${name}`, home)
      assertRefused(reply, name)
      assert.equal(reply.language, null, `${name}: no language`)
    }
  })

  // The pre-existing cwd containment check refuses this one before the config-dir rule
  // is reached, so it passes without that rule: a control, not a test of it.
  it('CONTROL: a worktree reaching the config root through ../.. never returns the file (the pre-existing cwd check refuses it)', async () => {
    const wt = join(cfg, 'worktrees', 'sess-up')
    await mkdir(wt, { recursive: true })
    const reply = await read('../../state.json', wt)
    assert.ok(reply.error, 'denied')
    assert.equal(reply.content, null)
    assert.ok(!JSON.stringify(reply).includes(MARKER))
  })

  it('a symlink inside the cwd that points at a file directly in the config dir is refused', { skip: SKIP_NO_SYMLINK }, async () => {
    const link = join(home, 'alias-state.json')
    await symlink(join(cfg, 'state.json'), link)
    try {
      assertRefused(await read('alias-state.json', home), 'file symlink')
    } finally { await rm(link, { force: true }) }
  })

  it('a symlinked parent that leads into the config dir is refused', { skip: SKIP_NO_SYMLINK }, async () => {
    const link = join(home, 'alias-dir')
    await symlink(cfg, link)
    try {
      assertRefused(await read('alias-dir/state.json', home), 'dir symlink, existing name')
      assertRefused(await read('alias-dir/absent.json', home), 'dir symlink, missing name')
    } finally { await rm(link, { force: true }) }
  })

  it('a dangling symlink inside the cwd that points at a missing name in the config dir is refused, not "File not found"', { skip: SKIP_NO_SYMLINK }, async () => {
    const link = join(home, 'dangling-state.json')
    await symlink(join(cfg, 'absent.json'), link)
    try {
      const reply = await read('dangling-state.json', home)
      assertRefused(reply, 'dangling symlink')
      assert.notEqual(reply.error, 'File not found')
    } finally { await rm(link, { force: true }) }
  })

  it('follows a RELOCATED config root (CHROXY_CONFIG_DIR=<cwd>/state/chroxy): its top-level file is refused, a sibling under state/ is not', async () => {
    const relocatedCwd = join(root, 'relocated')
    const relocated = join(relocatedCwd, 'state', 'chroxy')
    await mkdir(relocated, { recursive: true })
    await writeFile(join(relocated, 'data.json'), JSON.stringify({ note: MARKER }))
    await writeFile(join(relocatedCwd, 'state', 'sibling.txt'), 'sibling\n')
    const prev = process.env.CHROXY_CONFIG_DIR
    process.env.CHROXY_CONFIG_DIR = relocated
    try {
      assertRefused(await read('state/chroxy/data.json', relocatedCwd), 'relocated existing')
      assertRefused(await read('state/chroxy/absent.json', relocatedCwd), 'relocated missing')
      const sibling = await read('state/sibling.txt', relocatedCwd)
      assert.equal(sibling.error, null)
      assert.equal(sibling.content, 'sibling\n')
    } finally { restoreConfigDir(prev) }
  })

  it('FAILS CLOSED when the config root cannot be resolved: a symlink loop for the config dir refuses an in-cwd read instead of serving it', { skip: SKIP_NO_SYMLINK }, async () => {
    const loopCwd = join(root, 'loop-cwd')
    await mkdir(loopCwd, { recursive: true })
    await writeFile(join(loopCwd, 'plain.txt'), 'plain\n')
    await symlink(join(loopCwd, 'cfg-loop'), join(loopCwd, 'cfg-loop'))
    const prev = process.env.CHROXY_CONFIG_DIR
    process.env.CHROXY_CONFIG_DIR = join(loopCwd, 'cfg-loop')
    try {
      assertRefused(await read('plain.txt', loopCwd), 'unresolvable config root')
    } finally { restoreConfigDir(prev) }
  })

  it('a file in the config dir\'s logs subtree is refused, for an existing name and a missing one', async () => {
    await mkdir(join(cfg, 'logs'), { recursive: true })
    await writeFile(join(cfg, 'logs', 'service-out.log'), `line ${MARKER}\n`)
    assertRefused(await read('.chroxy/logs/service-out.log', home), 'logs file from parent cwd')
    assertRefused(await read('.chroxy/logs/absent.log', home), 'missing logs file')
    assertRefused(await read('logs/service-out.log', cfg), 'logs file from config dir cwd')
  })

  it('a logs directory that is a symlink to elsewhere is covered at its target too', { skip: SKIP_NO_SYMLINK }, async () => {
    const linkedCfg = join(home, '.chroxy-linked')
    const target = join(home, 'shared-logs')
    await mkdir(linkedCfg, { recursive: true })
    await mkdir(target, { recursive: true })
    await writeFile(join(target, 'service-out.log'), `line ${MARKER}\n`)
    await symlink(target, join(linkedCfg, 'logs'))
    const prev = process.env.CHROXY_CONFIG_DIR
    process.env.CHROXY_CONFIG_DIR = linkedCfg
    try {
      assertRefused(await read('.chroxy-linked/logs/service-out.log', home), 'through the link')
      assertRefused(await read('shared-logs/service-out.log', home), 'at the link target')
      assertRefused(await read('service-out.log', target), 'from a cwd inside the target')
      assertRefused(await read('absent.log', target), 'a missing name inside the target')
    } finally { restoreConfigDir(prev) }
  })

  it('FAILS CLOSED when the logs subtree cannot be resolved (a symlink loop)', { skip: SKIP_NO_SYMLINK }, async () => {
    const loopCfg = join(root, 'loop-logs-cfg')
    const cwd = join(root, 'loop-logs-cwd')
    await mkdir(loopCfg, { recursive: true })
    await mkdir(cwd, { recursive: true })
    await writeFile(join(cwd, 'plain.txt'), 'plain\n')
    await symlink(join(loopCfg, 'logs'), join(loopCfg, 'logs'))
    const prev = process.env.CHROXY_CONFIG_DIR
    process.env.CHROXY_CONFIG_DIR = loopCfg
    try {
      assertRefused(await read('plain.txt', cwd), 'unresolvable logs subtree')
    } finally { restoreConfigDir(prev) }
  })

  // ── POSITIVE CONTROLS: the rule must not widen into ordinary reads ───────────

  it('CONTROL: an ordinary file in a project cwd returns its content', async () => {
    const reply = await read('ordinary.txt', project)
    assert.equal(reply.error, null)
    assert.equal(reply.content, `plain ${MARKER}\n`)
    assert.equal(typeof reply.size, 'number')
  })

  it('CONTROL: a file in chroxy\'s own session worktree (<cfg>/worktrees/<id>) stays readable, from the worktree and from the home cwd', async () => {
    const wt = join(cfg, 'worktrees', 'w1')
    await mkdir(join(wt, 'src'), { recursive: true })
    await writeFile(join(wt, 'src', 'a.js'), 'export const a = 1\n')
    const fromWorktree = await read('src/a.js', wt)
    assert.equal(fromWorktree.error, null)
    assert.equal(fromWorktree.content, 'export const a = 1\n')
    const fromHome = await read('.chroxy/worktrees/w1/src/a.js', home)
    assert.equal(fromHome.error, null)
    assert.equal(fromHome.content, 'export const a = 1\n')
  })

  it('CONTROL: a worktree reached through a SYMLINK is readable', { skip: SKIP_NO_SYMLINK }, async () => {
    const wt = join(cfg, 'worktrees', 'w2')
    await mkdir(wt, { recursive: true })
    await writeFile(join(wt, 'b.txt'), 'bee\n')
    const link = join(home, 'wt-link')
    await symlink(wt, link)
    try {
      const reply = await read('wt-link/b.txt', home)
      assert.equal(reply.error, null)
      assert.equal(reply.content, 'bee\n')
    } finally { await rm(link, { force: true }) }
  })

  it('CONTROL: a missing ordinary file still answers "File not found"; so does a missing file in an existing worktree subtree', async () => {
    assert.equal((await read('no-such-file.txt', project)).error, 'File not found')
    assert.equal((await read('missing/deeper/file.txt', project)).error, 'File not found')
    const wt = join(cfg, 'worktrees', 'w3')
    await mkdir(wt, { recursive: true })
    assert.equal((await read('nope.js', wt)).error, 'File not found')
    assert.equal((await read('.chroxy/worktrees/w3/nope.js', home)).error, 'File not found')
  })

  it('CONTROL: a sibling directory that merely shares the config dir\'s name prefix is an ordinary directory', async () => {
    await mkdir(join(home, '.chroxy-other'), { recursive: true })
    await writeFile(join(home, '.chroxy-other', 'x.txt'), 'other\n')
    const reply = await read('.chroxy-other/x.txt', home)
    assert.equal(reply.error, null)
    assert.equal(reply.content, 'other\n')
  })
})
