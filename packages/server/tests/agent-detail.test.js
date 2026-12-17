import { describe, it, before, after } from 'node:test'
import { buildAgentDetailReply } from '../src/ws-file-ops/agent-detail-reply.js'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, realpathSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AGENT_DETAIL_LIMITS, ServerAgentDetailSchema } from '@chroxy/protocol'
import { createFileOps } from '../src/ws-file-ops/index.js'
import { createBrowserOps } from '../src/ws-file-ops/browser.js'
import { readContainedBytes } from '../src/utils/regular-file.js'
import { fileHandlers } from '../src/handlers/file-handlers.js'
import { SKIP_NO_SYMLINK } from './helpers/symlink-support.js'

// #6777: `get_agent_detail`. Agent files live in temp directories; the user-level
// directory is passed explicitly (`userAgentsDirs`), so nothing here reads the
// real `~/.claude`.

const L = AGENT_DETAIL_LIMITS

// JSON doubles a Windows path's backslashes, so a raw `includes(root)` on serialised
// text can never match there: look for both spellings.
const mentionsPath = (text, p) => text.includes(p) || text.includes(JSON.stringify(p).slice(1, -1))

describe('get_agent_detail (#6777)', () => {
  let root, cwd, userDir, fileOps
  const out = []
  const last = () => out[out.length - 1]

  async function ask(name, source, extra = {}, opts = {}) {
    out.length = 0
    await fileOps.getAgentDetail({}, cwd, 'sess-1', { name, source, ...extra }, { userAgentsDirs: [userDir], ...opts })
    assert.equal(out.length, 1, 'exactly one reply')
    return last()
  }

  before(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'chroxy-agent-detail-')))
    cwd = join(root, 'work', 'proj')
    userDir = join(root, 'home', 'agents')
    mkdirSync(join(cwd, '.claude', 'agents'), { recursive: true })
    mkdirSync(userDir, { recursive: true })
    const proj = join(cwd, '.claude', 'agents')
    writeFileSync(join(proj, 'reviewer.md'), [
      '---',
      'name: reviewer',
      'description: Reviews code for style and risk, in as many words as it takes to be longer than the list cuts: ' + 'x'.repeat(200),
      'tools: Read, Grep, Glob',
      'model: sonnet',
      'color: red',
      '---',
      '',
      'You are a careful reviewer.',
      'Be brief.',
      '',
    ].join('\r\n'))
    writeFileSync(join(proj, 'inheritor.md'), '---\nname: inheritor\ndescription: Inherits everything\n---\nBody only.\n')
    writeFileSync(join(proj, 'plain.md'), 'No header at all.\nSecond line.\n')
    writeFileSync(join(proj, 'broken.md'), '---\nname: broken\ntools: Read\nnever closed\n')
    writeFileSync(join(proj, 'huge.md'), '---\ndescription: huge\n---\n' + 'a'.repeat(L.BODY * 2))
    writeFileSync(join(proj, 'shadowed.md'), 'PROJECT version\n')
    writeFileSync(join(userDir, 'shadowed.md'), 'USER version\n')
    writeFileSync(join(userDir, 'mine.md'), '---\ndescription: My own agent\ntools:\n  - Read\n  - Bash(git log:*)\nmodel: opus\n---\nUser body\n')
    writeFileSync(join(root, 'outside.md'), 'OUTSIDE-SECRET\n')
    fileOps = createFileOps((_ws, m) => out.push(m), root)
  })
  after(() => { rmSync(root, { recursive: true, force: true }) })

  it('answers a project agent with its description, tools, model and body', async () => {
    const r = await ask('reviewer', 'project', { requestId: 'req-1' })
    assert.equal(r.type, 'agent_detail')
    assert.equal(r.name, 'reviewer')
    assert.equal(r.source, 'project')
    assert.equal(r.requestId, 'req-1')
    assert.equal(r.sessionId, 'sess-1')
    assert.equal(r.error, undefined)
    assert.ok(r.description.startsWith('Reviews code for style and risk'))
    assert.ok(r.description.length > 120, 'the full description, not the list line')
    assert.deepEqual(r.tools, ['Read', 'Grep', 'Glob'])
    assert.equal(r.model, 'sonnet')
    assert.equal(r.body, 'You are a careful reviewer.\nBe brief.\n')
    assert.equal(r.truncated, false)
    assert.equal(ServerAgentDetailSchema.safeParse(r).success, true)
  })

  it('answers a user agent (tools as a list), from the user directory', async () => {
    const r = await ask('mine', 'user')
    assert.equal(r.description, 'My own agent')
    assert.deepEqual(r.tools, ['Read', 'Bash(git log:*)'])
    assert.equal(r.model, 'opus')
    assert.equal(r.body, 'User body\n')
    assert.equal(ServerAgentDetailSchema.safeParse(r).success, true)
  })

  it('leaves tools and model out when the header has none (the agent inherits)', async () => {
    const r = await ask('inheritor', 'project')
    assert.equal('tools' in r, false)
    assert.equal('model' in r, false)
    assert.equal(r.body, 'Body only.\n')
    const plain = await ask('plain', 'project')
    assert.equal('tools' in plain, false)
    assert.equal(plain.body, 'No header at all.\nSecond line.\n')
  })

  it('gives a header that is never closed as the body, with no tools and no model', async () => {
    const r = await ask('broken', 'project')
    assert.equal(r.error, undefined)
    assert.equal('tools' in r, false)
    assert.equal('model' in r, false)
    assert.equal(r.body, '---\nname: broken\ntools: Read\nnever closed\n')
  })

  it('answers not_found for an unknown name and for the wrong source', async () => {
    assert.equal((await ask('nope', 'project')).error, 'not_found')
    assert.equal((await ask('mine', 'project')).error, 'not_found')
    assert.equal((await ask('reviewer', 'user')).error, 'not_found')
    const r = await ask('nope', 'project', { requestId: 'r9' })
    assert.equal(r.requestId, 'r9')
    assert.equal('body' in r, false)
    assert.equal(ServerAgentDetailSchema.safeParse(r).success, true)
  })

  it('answers the entry the list shows when two directories define a name (first wins)', async () => {
    assert.equal((await ask('shadowed', 'project')).body, 'PROJECT version\n')
    assert.equal((await ask('shadowed', 'user')).error, 'not_found')
  })

  it('never builds a path from the name: separators, dots and extensions are only names', async () => {
    for (const name of ['../outside', '..', '../../outside', 'reviewer.md', '../agents/reviewer', 'a/b', 'a\\b', '/etc/passwd', 'C:\\Windows\\win.ini', 'reviewer\u0000', '..\\..\\outside']) {
      const r = await ask(name, 'project')
      assert.equal(r.error, 'not_found', JSON.stringify(name))
      assert.equal(JSON.stringify(r).includes('OUTSIDE-SECRET'), false)
    }
  })

  it('does not follow a link in the directory to a file outside it', { skip: SKIP_NO_SYMLINK }, async () => {
    symlinkSync(join(root, 'outside.md'), join(cwd, '.claude', 'agents', 'linked.md'))
    // The list omits a link (a directory entry that is a link is not a file) ...
    const names = (await fileOps.computeAgents(cwd, { userAgentsDirs: [userDir] })).map(a => a.name)
    assert.equal(names.includes('linked'), false)
    // ... and so does the detail: the name is not in the listing.
    const r = await ask('linked', 'project')
    assert.equal(r.error, 'not_found')
    assert.equal(JSON.stringify(r).includes('OUTSIDE-SECRET'), false)
  })

  it('cuts the body at the cap and says so', async () => {
    const r = await ask('huge', 'project')
    assert.equal(r.truncated, true)
    assert.equal(r.body.length, L.BODY)
    assert.equal(ServerAgentDetailSchema.safeParse(r).success, true)
  })

  it('a body exactly at the cap is whole, one character over is cut', async () => {
    const proj = join(cwd, '.claude', 'agents')
    writeFileSync(join(proj, 'edge.md'), 'e'.repeat(L.BODY))
    const exact = await ask('edge', 'project')
    assert.equal(exact.truncated, false)
    assert.equal(exact.body.length, L.BODY)
    writeFileSync(join(proj, 'edge.md'), 'e'.repeat(L.BODY + 1))
    const over = await ask('edge', 'project')
    assert.equal(over.truncated, true)
    assert.equal(over.body.length, L.BODY)
  })

  it('a file longer than the head is cropped and reported as cut; a header that ends after the head is not found', async () => {
    const proj = join(cwd, '.claude', 'agents')
    writeFileSync(join(proj, 'edge.md'), 'e'.repeat(64 * 1024 + 1))
    const r = await ask('edge', 'project')
    assert.equal(r.truncated, true)
    assert.equal(r.body.length, L.BODY)
    // A header that ends only after the 64 KiB head the list reads is not found by either.
    writeFileSync(join(proj, 'late.md'), '---\ndescription: d\n' + 'k: v\n'.repeat(20000) + '---\nbody\n')
    const late = await ask('late', 'project')
    assert.equal(late.truncated, true)
    assert.equal('tools' in late, false)
  })

  it('caps description, each tool, the number of tools and the model', async () => {
    const proj = join(cwd, '.claude', 'agents')
    const tools = Array.from({ length: L.TOOLS + 20 }, (_, i) => `T${i}` + 't'.repeat(200)).join(', ')
    writeFileSync(join(proj, 'wide.md'), `---\ndescription: ${'d'.repeat(L.DESCRIPTION + 500)}\ntools: ${tools}\nmodel: ${'m'.repeat(L.MODEL + 50)}\n---\nbody\n`)
    const r = await ask('wide', 'project')
    assert.equal(r.description.length, L.DESCRIPTION)
    assert.equal(r.tools.length, L.TOOLS)
    assert.ok(r.tools.every(t => t.length <= L.TOOL))
    assert.equal(r.model.length, L.MODEL)
    assert.equal(ServerAgentDetailSchema.safeParse(r).success, true)
  })

  it('carries no absolute path in any reply', async () => {
    for (const [name, source] of [['reviewer', 'project'], ['mine', 'user'], ['nope', 'project'], ['broken', 'project']]) {
      const text = JSON.stringify(await ask(name, source))
      assert.equal(mentionsPath(text, root), false, name)
      assert.equal(mentionsPath(text, tmpdir()), false, name)
    }
  })

  it('a project-confined caller is shown project agents only', async () => {
    assert.equal((await ask('reviewer', 'project', {}, { projectOnly: true })).error, undefined)
    assert.equal((await ask('mine', 'user', {}, { projectOnly: true })).error, 'not_found')
  })

  it('a project-confined caller gets nothing through a project agents directory that links out of the project', { skip: SKIP_NO_SYMLINK }, async () => {
    const cwd2 = join(root, 'work', 'linked')
    mkdirSync(join(cwd2, '.claude'), { recursive: true })
    symlinkSync(userDir, join(cwd2, '.claude', 'agents'))
    out.length = 0
    await fileOps.getAgentDetail({}, cwd2, 's', { name: 'mine', source: 'project' }, { projectOnly: true })
    assert.equal(last().error, 'not_found')
    assert.equal(JSON.stringify(last()).includes('User body'), false)
  })

  it('a session with no directory still gets the user agents (and no sessionId is echoed)', async () => {
    out.length = 0
    await fileOps.getAgentDetail({}, null, null, { name: 'mine', source: 'user' }, { userAgentsDirs: [userDir] })
    assert.equal(last().body, 'User body\n')
    assert.equal('sessionId' in last(), false)
  })

  it('says the file went on past the head when only the probe byte shows it (the body cap does not fire)', async () => {
    const proj = join(cwd, '.claude', 'agents')
    // About 40 KiB of closed header, then 30 KiB of body: 70 KiB in all. The head keeps
    // about 24 KiB of body, under the cap, so only the probe byte can set the flag.
    const header = '---\ndescription: d\n' + 'k: v\n'.repeat(8000) + '---\n'
    writeFileSync(join(proj, 'went-on.md'), header + 'b'.repeat(30 * 1024))
    const r = await ask('went-on', 'project')
    assert.equal(r.truncated, true)
    assert.ok(r.body.length > 0 && r.body.length < L.BODY, `body ${r.body.length}`)
  })

  it('a file of exactly 64 KiB whose body is under the cap is whole', async () => {
    const proj = join(cwd, '.claude', 'agents')
    const header = '---\ndescription: d\n' + 'k: v\n'.repeat(8000) + '---\n'
    const body = 'b'.repeat(64 * 1024 - header.length)
    assert.ok(body.length < L.BODY)
    writeFileSync(join(proj, 'exact-head.md'), header + body)
    const r = await ask('exact-head', 'project')
    assert.equal(r.truncated, false)
    assert.equal(r.body.length, body.length)
  })

  it('does not leave half a surrogate pair at the body cut', async () => {
    const proj = join(cwd, '.claude', 'agents')
    // An emoji is two UTF-16 code units; place it so the cap falls between them.
    writeFileSync(join(proj, 'pair.md'), 'x'.repeat(L.BODY - 1) + '\u{1F600}' + 'tail')
    const r = await ask('pair', 'project')
    assert.equal(r.truncated, true)
    assert.equal(r.body, 'x'.repeat(L.BODY - 1))
    const last = r.body.charCodeAt(r.body.length - 1)
    assert.ok(!(last >= 0xD800 && last <= 0xDBFF))
  })
})

describe('get_agent_detail handler authorisation (#6777)', () => {
  function makeCtx({ session = { cwd: '/work/x', provider: null, session: {} } } = {}) {
    const sent = []
    const calls = []
    return {
      sent,
      calls,
      sessions: { sessionManager: { getSession: () => session } },
      transport: { send: (_ws, m) => sent.push(m) },
      services: { fileOps: { getAgentDetail: (...a) => calls.push(a), listAgents: () => {} } },
      runtime: {},
    }
  }

  it('is registered next to list_agents', () => {
    assert.equal(typeof fileHandlers.get_agent_detail, 'function')
    assert.equal(typeof fileHandlers.list_agents, 'function')
  })

  it('asks for a project-only lookup exactly when the connection is session-scoped, like list_agents', () => {
    const ctx = makeCtx()
    for (const client of [{ activeSessionId: 's', boundSessionId: 's' }, { activeSessionId: 's' }]) {
      fileHandlers.get_agent_detail({}, client, { sessionId: 's', name: 'a', source: 'project' }, ctx)
    }
    assert.deepEqual(ctx.calls.map(c => c[4].projectOnly), [true, false])
    assert.deepEqual(ctx.calls[0].slice(1, 4), ['/work/x', 's', { name: 'a', source: 'project', requestId: undefined }])
  })

  it('passes the user agent directories the way list_agents does', () => {
    const ctx = makeCtx()
    ctx.runtime.userAgentsDirs = ['/u/agents']
    fileHandlers.get_agent_detail({}, { activeSessionId: 's' }, { name: 'a', source: 'user' }, ctx)
    assert.deepEqual(ctx.calls[0][4].userAgentsDirs, ['/u/agents'])
  })

  it('a session-scoped connection with no resolvable session is told not_found and the host catalog is never read', () => {
    const ctx = makeCtx({ session: null })
    fileHandlers.get_agent_detail({}, { id: 'g', boundSessionId: 'gone' }, { name: 'a', source: 'user', requestId: 'r1' }, ctx)
    assert.deepEqual(ctx.sent, [{ type: 'agent_detail', name: 'a', source: 'user', error: 'not_found', requestId: 'r1' }])
    assert.equal(ctx.calls.length, 0)
  })

  it('an unscoped connection with no session is still served (the user directories)', () => {
    const ctx = makeCtx({ session: null })
    fileHandlers.get_agent_detail({}, { id: 'u' }, { name: 'a', source: 'user' }, ctx)
    assert.equal(ctx.calls.length, 1)
    assert.equal(ctx.calls[0][1], null)
  })

  it('a client bound to one session cannot ask about another session\'s project agents', () => {
    const asked = []
    const ctx = makeCtx()
    ctx.sessions.sessionManager.getSession = (id) => { asked.push(id); return id === 'mine' ? { cwd: '/mine', provider: null, session: {} } : { cwd: '/theirs', provider: null, session: {} } }
    const request = { sessionId: 'theirs', name: 'a'.repeat(300), source: 'project', requestId: 'r-1' }
    fileHandlers.get_agent_detail({}, { id: 'g', boundSessionId: 'mine', activeSessionId: 'mine' }, request, ctx)
    // The bound connection is refused: not_found, and the other session's directory is never read.
    assert.deepEqual(ctx.sent.map(m => m.error), ['not_found'])
    assert.deepEqual(ctx.calls, [])
    // The refusal cannot be told apart from the ordinary not-found for the same request.
    const plain = []
    const ops = createFileOps((_ws, m) => plain.push(m), tmpdir())
    return ops.getAgentDetail({}, join(tmpdir(), 'chroxy-no-such-project'), 'theirs', request, { userAgentsDirs: [join(tmpdir(), 'chroxy-no-such-agents')], projectOnly: true })
      .then(() => {
        assert.deepEqual(ctx.sent[0], plain[0])
        // A result can never overwrite the frame's own type, name and source.
        const built = buildAgentDetailReply({ name: 'real', source: 'user' }, null, { type: 'x', name: 'other', source: 'project', error: 'not_found' })
        assert.deepEqual([built.type, built.name, built.source], ['agent_detail', 'real', 'user'])
      })
  })
})

describe('get_agent_detail reader seams (#6777)', () => {
  let root, cwd, proj
  const out = []
  const mk = (deps) => createBrowserOps((_ws, m) => out.push(m), () => cwd, () => null, deps)

  before(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'chroxy-agent-detail-seam-')))
    cwd = join(root, 'proj')
    proj = join(cwd, '.claude', 'agents')
    mkdirSync(proj, { recursive: true })
    writeFileSync(join(proj, 'reviewer.md'), '---\ndescription: d\n---\nBody text\n')
    writeFileSync(join(root, 'secret.md'), 'LINK-TARGET-TEXT\n')
  })
  after(() => { rmSync(root, { recursive: true, force: true }) })

  async function ask(ops, opts = {}) {
    out.length = 0
    await ops.getAgentDetail({}, cwd, 's', { name: 'reviewer', source: 'project' }, { userAgentsDirs: [join(root, 'none')], ...opts })
    return out[out.length - 1]
  }

  it('asks the reader for at most 64 KiB plus one probe byte, and keeps the head-read mode', async () => {
    const asked = []
    const ops = mk({ readContainedBytes: (p, dir, max, o) => { asked.push({ max, head: o?.head }); return readContainedBytes(p, dir, max, o) } })
    const r = await ask(ops)
    assert.equal(r.body, 'Body text\n')
    assert.deepEqual(asked, [{ max: 64 * 1024 + 1, head: true }])
  })

  it('answers unreadable, with no path and no file text, when the read fails', async () => {
    const ops = mk({ readContainedBytes: async () => null })
    const r = await ask(ops)
    assert.equal(r.error, 'unreadable')
    assert.equal(mentionsPath(JSON.stringify(r), root), false)
    assert.equal(JSON.stringify(r).includes('Body text'), false)
    assert.equal(ServerAgentDetailSchema.safeParse(r).success, true)
  })

  it('answers unreadable when the reader throws', async () => {
    const ops = mk({ readContainedBytes: async () => { throw new Error('boom ' + root) } })
    const r = await ask(ops)
    assert.equal(r.error, 'unreadable')
    assert.equal(JSON.stringify(r).includes('boom'), false)
  })

  it('answers unreadable, and never the link target, when the file is swapped for a symbolic link after the listing', { skip: SKIP_NO_SYMLINK }, async () => {
    const target = join(proj, 'reviewer.md')
    const ops = mk()
    const r = await ask(ops, {
      readDeps: { beforeOpen: () => { unlinkSync(target); symlinkSync(join(root, 'secret.md'), target) } },
    })
    assert.equal(r.error, 'unreadable')
    assert.equal(JSON.stringify(r).includes('LINK-TARGET-TEXT'), false)
  })
})
