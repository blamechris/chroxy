// #9527: outside Codex threads — listing from a fixture CODEX_HOME and the
// writer-lock check with a stubbed lsof. Never the real ~/.codex.
import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, utimesSync, readdirSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { scanCodexThreads, findCodexThreadHolder, readHeldCodexThreads } from '../src/codex-threads.js'

const T1 = '01a24449-d54c-79e3-ab53-5b1704740f52'
const T2 = '01a24449-d54c-79e3-ab53-5b1704740f53'
const SUB = '01a24449-d54c-79e3-ab53-5b1704740f54'

describe('codex-threads (#9527)', () => {
  let home
  beforeEach(() => { home = realpathSync(mkdtempSync(join(tmpdir(), 'chroxy-codex-home-'))) })
  afterEach(() => rmSync(home, { recursive: true, force: true }))

  function rollout(day, name, payload, { mtime, extraLines = [] } = {}) {
    const dir = join(home, 'sessions', ...day)
    mkdirSync(dir, { recursive: true })
    const file = join(dir, name)
    writeFileSync(file, [JSON.stringify({ type: 'session_meta', payload }), ...extraLines].join('\n') + '\n')
    if (mtime) utimesSync(file, mtime / 1000, mtime / 1000)
    return file
  }

  describe('scanCodexThreads', () => {
    it('lists threads newest first with their cwd, project and index name, and skips subagent threads', async () => {
      rollout(['2026', '12', '03'], 'rollout-2026-12-03T10-00-00-a.jsonl', { id: T1, cwd: '/work/alpha', originator: 'Codex Desktop', base_instructions: { text: 'x'.repeat(40_000) } }, { mtime: Date.UTC(2026, 11, 3) })
      rollout(['2026', '12', '04'], 'rollout-2026-12-04T10-00-00-b.jsonl', { id: T2, cwd: '/work/beta', originator: 'codex_exec' }, { mtime: Date.UTC(2026, 11, 4) })
      rollout(['2026', '12', '04'], 'rollout-2026-12-04T11-00-00-c.jsonl', { id: SUB, cwd: '/work/beta', thread_source: 'subagent' })
      writeFileSync(join(home, 'session_index.jsonl'), [
        JSON.stringify({ id: T1, thread_name: 'Old name' }),
        JSON.stringify({ id: T1, thread_name: 'Alpha work' }),
        '{torn',
      ].join('\n'))
      const rows = await scanCodexThreads({ codexHome: home })
      assert.deepEqual(rows.map(r => [r.conversationId, r.provider, r.cwd, r.projectName, r.preview, r.originator ?? null]), [
        [T2, 'codex', '/work/beta', 'beta', null, 'codex_exec'],
        [T1, 'codex', '/work/alpha', 'alpha', 'Alpha work', 'Codex Desktop'],
      ])
    })

    it('previews an unnamed thread by the first message the user typed, skipping injected context', async () => {
      const msg = (role, text) => JSON.stringify({ type: 'response_item', payload: { type: 'message', role, content: [{ type: 'input_text', text }] } })
      rollout(['2026', '12', '04'], 'rollout-p.jsonl', { id: T1, cwd: '/work/p' }, { extraLines: [
        msg('developer', 'system rules'),
        msg('user', '# AGENTS.md instructions\n\nrules'),
        msg('user', '<environment_context>x</environment_context>'),
        JSON.stringify({ type: 'world_state', payload: { big: 'z'.repeat(100 * 1024) } }),
        msg('user', '  Fix the   flaky login test  '),
        msg('user', 'second message'),
      ] })
      assert.deepEqual((await scanCodexThreads({ codexHome: home })).map(r => r.preview), ['Fix the flaky login test'])
    })

    it('previews the typed text after an injected <system-reminder> block, and skips a message that is only one (#9546)', async () => {
      const msg = (...texts) => JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: texts.map(text => ({ type: 'input_text', text })) } })
      rollout(['2026', '12', '04'], 'rollout-r1.jsonl', { id: T1, cwd: '/work/r1' }, { extraLines: [
        msg('<system-reminder>be brief</system-reminder>'),
        msg('<system-reminder>x</system-reminder>\nPort the parser'),
      ] })
      rollout(['2026', '12', '03'], 'rollout-r2.jsonl', { id: T2, cwd: '/work/r2' }, { extraLines: [
        msg('<system-reminder>x</system-reminder>', 'Second block is the typed one'),
      ] })
      const rows = await scanCodexThreads({ codexHome: home })
      const byId = new Map(rows.map(r => [r.conversationId, r.preview]))
      assert.deepEqual([byId.get(T1), byId.get(T2)], ['Port the parser', 'Second block is the typed one'])
    })

    it('unwraps a <pasted_content> message and skips an injected AGENTS.md section (#9923)', async () => {
      const msg = (text) => JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } })
      rollout(['2026', '12', '04'], 'rollout-p1.jsonl', { id: T1, cwd: '/work/p1' }, { extraLines: [
        msg('# AGENTS.md instructions for /work/p1\n\nbe nice'),
        msg('<pasted_content id="2ab6">Port the parser</pasted_content>'),
      ] })
      const rows = await scanCodexThreads({ codexHome: home })
      assert.deepEqual(rows.map(r => r.preview), ['Port the parser'])
    })

    it('lists a thread id lowercased', async () => {
      rollout(['2026', '12', '04'], 'rollout-up.jsonl', { id: T1.toUpperCase(), cwd: '/work/up' })
      assert.deepEqual((await scanCodexThreads({ codexHome: home })).map(r => r.conversationId), [T1])
    })

    for (const [indentName, indent] of [['four spaces', '    '], ['tab', '\t']]) {
      for (const [endingName, ending] of [['LF', '\n'], ['CRLF', '\r\n'], ['CR', '\r']]) {
        for (const wrapped of [false, true]) {
          it(`preserves ${indentName} through the preview context scan (${endingName}, ${wrapped ? 'wrapped' : 'plain'}) (#9962)`, async () => {
            const skills = '# User skills\nThe following skills are available:\n- a: does a'
            const example = `${indent}\`\`\`\n${indent}sample\n${indent}\`\`\``
            const text = `${wrapped ? '<system-reminder>context</system-reminder>' : ''}${example}\n\n${skills}`.replace(/\n/g, ending)
            const msg = JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } })
            rollout(['2026', '12', '04'], 'rollout-indent.jsonl', { id: T1, cwd: '/work/indent' }, { extraLines: [msg] })
            assert.deepEqual((await scanCodexThreads({ codexHome: home })).map(r => r.preview), ['``` sample ```'])
          })
        }
      }
    }

    for (const [indentName, indent, isHeading] of [
      ['zero spaces', '', true], ['one space', ' ', true],
      ['two spaces', '  ', true], ['three spaces', '   ', true],
      ['four spaces', '    ', false], ['tab', '\t', false],
      ['space and tab', ' \t', false],
    ]) {
      for (const [endingName, ending] of [['LF', '\n'], ['CRLF', '\r\n'], ['CR', '\r']]) {
        for (const [sectionName, section] of [
          ['skills', '# User skills\nThe following skills are available:\n- a: does a\n\nPlease fix my login bug'],
          ['AGENTS', '# AGENTS.md instructions for /x\n\nbe nice'],
        ]) {
          it(`applies preview heading indentation to ${sectionName} with ${indentName} (${endingName}) (#9962)`, async () => {
            const text = ` \n${indent}${section}`.replace(/\n/g, ending)
            const msg = (value) => JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: value }] } })
            rollout(['2026', '12', '04'], 'rollout-heading.jsonl', { id: T1, cwd: '/work/heading' }, { extraLines: [
              msg(text), msg('Please fix my login bug'),
            ] })
            const expected = isHeading ? 'Please fix my login bug' : text.trim().replace(/\s+/g, ' ')
            assert.deepEqual((await scanCodexThreads({ codexHome: home })).map(r => r.preview), [expected])
          })
        }

        it(`classifies a nested preview heading with ${indentName} (${endingName}) (#9962)`, async () => {
          const text = `# User skills\nThe following skills are available:\n- a: does a\n\n${indent}## Skill: one\n\nDoes the first thing.\n\nPlease fix my login bug`.replace(/\n/g, ending)
          const msg = JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } })
          rollout(['2026', '12', '04'], 'rollout-nested-heading.jsonl', { id: T1, cwd: '/work/heading' }, { extraLines: [msg] })
          const expected = isHeading ? 'Please fix my login bug' : 'Does the first thing. Please fix my login bug'
          assert.deepEqual((await scanCodexThreads({ codexHome: home })).map(r => r.preview), [expected])
        })
      }
    }

    it('reads a session_meta line longer than the first head read', async () => {
      rollout(['2026', '12', '04'], 'rollout-long.jsonl', { id: T1, cwd: '/work/long', base_instructions: { text: 'y'.repeat(200 * 1024) } })
      assert.deepEqual((await scanCodexThreads({ codexHome: home })).map(r => r.cwd), ['/work/long'])
    })

    it('skips a rollout whose first line is not a session_meta record, has a bad id or a relative cwd', async () => {
      const day = ['2026', '12', '04']
      mkdirSync(join(home, 'sessions', ...day), { recursive: true })
      writeFileSync(join(home, 'sessions', ...day, 'rollout-x-1.jsonl'), JSON.stringify({ type: 'event_msg', payload: { id: T1 } }) + '\n')
      rollout(day, 'rollout-x-2.jsonl', { id: '../../etc', cwd: '/work' })
      rollout(day, 'rollout-x-3.jsonl', { id: T2, cwd: 'relative/dir' })
      writeFileSync(join(home, 'sessions', ...day, 'notes.jsonl'), JSON.stringify({ type: 'session_meta', payload: { id: T1, cwd: '/w' } }) + '\n')
      assert.deepEqual(await scanCodexThreads({ codexHome: home }), [])
    })

    it('is empty for a missing store and a relative home', async () => {
      assert.deepEqual(await scanCodexThreads({ codexHome: join(home, 'nope') }), [])
      assert.deepEqual(await scanCodexThreads({ codexHome: 'relative' }), [])
    })

    it('caps how many rollouts it reads', async () => {
      for (let i = 0; i < 5; i++) {
        rollout(['2026', '12', '04'], `rollout-${i}.jsonl`, { id: `01a24449-d54c-79e3-ab53-5b170474000${i}`, cwd: '/w' })
      }
      assert.equal((await scanCodexThreads({ codexHome: home, maxThreads: 3 })).length, 3)
    })

    it('writes nothing under CODEX_HOME', async () => {
      rollout(['2026', '12', '04'], 'rollout-a.jsonl', { id: T1, cwd: '/w' })
      const snap = () => readdirSync(join(home, 'sessions', '2026', '12', '04')).map(n => [n, statSync(join(home, 'sessions', '2026', '12', '04', n)).mtimeMs])
      const before = snap()
      await scanCodexThreads({ codexHome: home })
      assert.deepEqual(snap(), before)
      assert.deepEqual(readdirSync(home).sort(), ['sessions'])
    })
  })

  describe('findCodexThreadHolder', () => {
    const lockDir = () => join(home, 'thread-writer-locks')
    const lock = (id) => { mkdirSync(lockDir(), { recursive: true }); writeFileSync(join(lockDir(), `${id}.lock`), '') }

    it('is free when no lock file exists, without running lsof', async () => {
      let ran = false
      const r = await findCodexThreadHolder(T1, { codexHome: home, runLsof: async () => { ran = true; return { code: 0, stdout: '' } } })
      assert.deepEqual(r, { state: 'free' })
      assert.equal(ran, false)
    })

    it('reports the process that has the lock open', async () => {
      lock(T1)
      let args = null
      const r = await findCodexThreadHolder(T1, { codexHome: home, runLsof: async (a) => { args = a; return { code: 0, stdout: `p2053\nccodex\nn${join(lockDir(), T1 + '.lock')}\n` } } })
      assert.deepEqual(r, { state: 'held', pid: 2053, host: 'codex' })
      assert.deepEqual(args, { file: join(lockDir(), `${T1}.lock`) })
    })

    it('is free when lsof finds nobody (exit 1, no output)', async () => {
      lock(T1)
      assert.deepEqual(await findCodexThreadHolder(T1, { codexHome: home, runLsof: async () => ({ code: 1, stdout: '' }) }), { state: 'free' })
    })

    it('is unknown when lsof exits 1 with an error instead of an answer', async () => {
      lock(T1)
      const r = await findCodexThreadHolder(T1, { codexHome: home, runLsof: async () => ({ code: 1, stdout: '', stderr: 'lsof: WARNING: can\'t stat() nfs file system' }) })
      assert.equal(r.state, 'unknown')
    })

    it('is unknown when lsof cannot run', async () => {
      lock(T1)
      const r = await findCodexThreadHolder(T1, { codexHome: home, runLsof: async () => ({ code: null, stdout: '', spawnError: 'ENOENT' }) })
      assert.equal(r.state, 'unknown')
    })

    it('refuses an id that is not a thread id', async () => {
      assert.equal((await findCodexThreadHolder('../x', { codexHome: home, runLsof: async () => ({ code: 0, stdout: '' }) })).state, 'unknown')
    })
  })

  describe('readHeldCodexThreads', () => {
    it('collects the thread ids whose lock files are open', async () => {
      const dir = join(home, 'thread-writer-locks')
      mkdirSync(dir)
      const out = `p1\nccodex\nn${join(dir, T1 + '.lock')}\nn${join(dir, '.coordination.lock')}\np2\nccodex\nn${join(dir, T2 + '.lock')}\n`
      const r = await readHeldCodexThreads({ codexHome: home, runLsof: async () => ({ code: 0, stdout: out }) })
      assert.deepEqual([...r.held].sort(), [T1, T2].sort())
    })

    it('reports thread ids lowercased, whatever the casing of the lock file', async () => {
      const dir = join(home, 'thread-writer-locks')
      mkdirSync(dir)
      const out = `p1\nccodex\nn${join(dir, T1.toUpperCase() + '.lock')}\n`
      const r = await readHeldCodexThreads({ codexHome: home, runLsof: async () => ({ code: 0, stdout: out }) })
      assert.deepEqual([...r.held], [T1])
    })

    it('is ok and empty with no lock directory, and not ok when lsof fails', async () => {
      assert.deepEqual(await readHeldCodexThreads({ codexHome: home, runLsof: async () => ({ code: 0, stdout: '' }) }), { ok: true, held: new Set() })
      mkdirSync(join(home, 'thread-writer-locks'))
      assert.deepEqual(await readHeldCodexThreads({ codexHome: home, runLsof: async () => ({ code: null, stdout: '', spawnError: 'ENOENT' }) }), { ok: false })
    })
  })
})
