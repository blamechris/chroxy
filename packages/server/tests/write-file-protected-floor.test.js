import { describe, it, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, mkdir, symlink, readFile, writeFile, realpath } from 'fs/promises'
import { existsSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { createFileOps } from '../src/ws-file-ops/index.js'
import {
  CONFIG_DIR_REFUSAL,
  PROTECTED_PATH_CONFIRM_REQUIRED,
} from '../src/ws-file-ops/common.js'

// #8337 — the editor's write_file and the `#` quick-append go through the SAME permission
// floor the agent's tools are held to (permission-floor.js). A floored target is refused with
// PROTECTED_PATH_CONFIRM_REQUIRED unless the request carries confirmProtected: true; ordinary
// files need no flag; the config-directory refusal (#8331) is never lifted by the flag.

describe('generic file writes confirm protected paths (#8337)', () => {
  let root, home, cfg, project, fileOps, savedEnv
  const out = []
  const send = (_ws, msg) => out.push(msg)
  const ws = {}

  before(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'chroxy-floorwrite-')))
    home = join(root, 'home')
    cfg = join(home, '.chroxy')
    project = join(root, 'project')
    await mkdir(cfg, { recursive: true })
    await mkdir(join(project, '.claude'), { recursive: true })
    await mkdir(join(project, '.git'), { recursive: true })
    await mkdir(join(project, 'src'), { recursive: true })
    savedEnv = process.env.CHROXY_CONFIG_DIR
    process.env.CHROXY_CONFIG_DIR = cfg
    fileOps = createFileOps(send)
  })
  after(async () => {
    if (savedEnv === undefined) delete process.env.CHROXY_CONFIG_DIR
    else process.env.CHROXY_CONFIG_DIR = savedEnv
    await rm(root, { recursive: true, force: true })
  })
  beforeEach(async () => {
    out.length = 0
    await writeFile(join(project, '.claude', 'settings.json'), 'ORIGINAL', 'utf8')
    await writeFile(join(project, '.env'), 'ORIGINAL', 'utf8')
    await writeFile(join(project, '.git', 'config'), 'ORIGINAL', 'utf8')
    await writeFile(join(project, 'src', 'a.js'), 'ORIGINAL', 'utf8')
  })

  const bytes = (rel) => readFile(join(project, rel), 'utf8')

  for (const rel of ['.claude/settings.json', '.env', '.git/config']) {
    it(`${rel}: refused with the code and left untouched without the flag; written with it`, async () => {
      await fileOps.writeFile(ws, rel, 'CHANGED', project)
      assert.equal(out[0].type, 'write_file_result')
      assert.equal(out[0].code, PROTECTED_PATH_CONFIRM_REQUIRED)
      assert.ok(out[0].error && out[0].error.length > 0, 'a legible message')
      assert.equal(await bytes(rel), 'ORIGINAL')

      out.length = 0
      await fileOps.writeFile(ws, rel, 'CHANGED', project, undefined, { confirmProtected: true })
      assert.equal(out[0].error, null)
      assert.equal(out[0].code, undefined)
      assert.equal(await bytes(rel), 'CHANGED')
    })
  }

  it('a flag that is not exactly true confirms nothing', async () => {
    await fileOps.writeFile(ws, '.env', 'CHANGED', project, undefined, { confirmProtected: 'true' })
    assert.equal(out[0].code, PROTECTED_PATH_CONFIRM_REQUIRED)
    assert.equal(await bytes('.env'), 'ORIGINAL')
  })

  it('a NEW floored file is refused too, and nothing (not even its directory) is created', async () => {
    await fileOps.writeFile(ws, '.vscode/tasks.json', 'x', project)
    assert.equal(out[0].code, PROTECTED_PATH_CONFIRM_REQUIRED)
    assert.equal(existsSync(join(project, '.vscode')), false)
  })

  it('an ordinary project file needs no flag and carries no code', async () => {
    await fileOps.writeFile(ws, 'src/a.js', 'CHANGED', project)
    assert.equal(out[0].error, null)
    assert.equal(out[0].code, undefined)
    assert.equal(await bytes('src/a.js'), 'CHANGED')
  })

  it('a ".." route to a floored file is refused', async () => {
    await fileOps.writeFile(ws, 'src/../.claude/settings.json', 'CHANGED', project)
    assert.equal(out[0].code, PROTECTED_PATH_CONFIRM_REQUIRED)
    assert.equal(await bytes('.claude/settings.json'), 'ORIGINAL')
  })

  it('a symlinked parent that leads to a floored file is refused', { skip: process.platform === 'win32' && 'symlinks need privileges on win32' }, async () => {
    await symlink(join(project, '.claude'), join(project, 'src', 'alias'))
    try {
      await fileOps.writeFile(ws, 'src/alias/settings.json', 'CHANGED', project)
      assert.equal(out[0].code, PROTECTED_PATH_CONFIRM_REQUIRED)
      assert.equal(await bytes('.claude/settings.json'), 'ORIGINAL')
    } finally {
      await rm(join(project, 'src', 'alias'), { force: true })
    }
  })

  it('a symlink to a floored file inside the cwd is refused', { skip: process.platform === 'win32' && 'symlinks need privileges on win32' }, async () => {
    await symlink(join(project, '.env'), join(project, 'src', 'innocent.txt'))
    try {
      await fileOps.writeFile(ws, 'src/innocent.txt', 'CHANGED', project)
      assert.equal(out[0].code, PROTECTED_PATH_CONFIRM_REQUIRED)
      assert.equal(await bytes('.env'), 'ORIGINAL')
    } finally {
      await rm(join(project, 'src', 'innocent.txt'), { force: true })
    }
  })

  it('the config directory stays an outright refusal, flag or not', async () => {
    await fileOps.writeFile(ws, '.chroxy/deploy-request.json', '{}', home, undefined, { confirmProtected: true })
    assert.equal(out[0].error, CONFIG_DIR_REFUSAL)
    assert.equal(out[0].code, undefined)
    assert.equal(existsSync(join(cfg, 'deploy-request.json')), false)
  })

  it('quick-append: a memory file that links into a floored path is refused without the flag', { skip: process.platform === 'win32' && 'symlinks need privileges on win32' }, async () => {
    const dir = join(root, 'memproj')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'AGENTS.md'), 'ORIGINAL\n', 'utf8')
    await mkdir(join(dir, '.claude'), { recursive: true })
    await writeFile(join(dir, '.claude', 'real.md'), 'ORIGINAL\n', 'utf8')
    await rm(join(dir, 'AGENTS.md'))
    await symlink(join(dir, '.claude', 'real.md'), join(dir, 'CLAUDE.md'))
    await fileOps.appendMemory(ws, 'a note', dir)
    assert.equal(out[0].type, 'append_memory_result')
    assert.equal(out[0].code, PROTECTED_PATH_CONFIRM_REQUIRED)
    assert.equal(await readFile(join(dir, '.claude', 'real.md'), 'utf8'), 'ORIGINAL\n')
    out.length = 0
    await fileOps.appendMemory(ws, 'a note', dir, undefined, { confirmProtected: true })
    assert.equal(out[0].error, null)
    assert.ok((await readFile(join(dir, '.claude', 'real.md'), 'utf8')).includes('a note'))
  })

  it('quick-append to an ordinary memory file needs no flag', async () => {
    await fileOps.appendMemory(ws, 'a note', project)
    assert.equal(out[0].error, null)
    assert.equal(out[0].code, undefined)
  })
})
