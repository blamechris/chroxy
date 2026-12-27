import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CliSession } from '../src/cli-session.js'
import { ClaudeTuiSession } from '../src/claude-tui-session.js'
import { createLogger, initFileLogging, closeFileLogging, getLogLevel, setLogLevel } from '../src/logger.js'

describe('provider input log privacy (#9936)', () => {
  let logDir
  let previousLogLevel
  let previousTailFlag
  let previousReinjectFlag
  let sessions

  beforeEach(() => {
    previousLogLevel = getLogLevel()
    previousTailFlag = process.env.CHROXY_DEBUG_PTY_TAIL
    previousReinjectFlag = process.env.CHROXY_TUI_MULTISELECT_REINJECT
    delete process.env.CHROXY_DEBUG_PTY_TAIL
    delete process.env.CHROXY_TUI_MULTISELECT_REINJECT
    sessions = []
    logDir = mkdtempSync(join(tmpdir(), 'chroxy-provider-input-log-'))
    initFileLogging({ level: 'debug', logDir })
  })

  afterEach(async () => {
    for (const session of sessions) {
      // No provider is spawned; discard the stdin stand-in before teardown.
      session._child = null
      await session.destroy()
    }
    closeFileLogging()
    setLogLevel(previousLogLevel)
    if (previousTailFlag === undefined) delete process.env.CHROXY_DEBUG_PTY_TAIL
    else process.env.CHROXY_DEBUG_PTY_TAIL = previousTailFlag
    if (previousReinjectFlag === undefined) delete process.env.CHROXY_TUI_MULTISELECT_REINJECT
    else process.env.CHROXY_TUI_MULTISELECT_REINJECT = previousReinjectFlag
    rmSync(logDir, { recursive: true, force: true })
  })

  function createSession(Session) {
    const session = new Session({ cwd: logDir, skillsDir: logDir, repoSkillsDir: null })
    sessions.push(session)
    return session
  }

  function readLog() {
    const output = readFileSync(join(logDir, 'chroxy.log'), 'utf8')
    assert.ok(output.includes('[INFO]'), 'the real logger must write INFO diagnostics')
    return output
  }

  function assertNoContent(output, text) {
    assert.ok(!output.includes(text), 'content must stay out of logs')
    const bytes = Buffer.from(text)
    assert.ok(!output.includes(bytes.subarray(0, 32).toString('hex')), 'content must stay out of compact hex samples')
    assert.ok(!output.includes([...bytes.subarray(0, 16)].map((b) => b.toString(16).padStart(2, '0')).join(' ')),
      'content must stay out of formatted hex dumps')
  }

  for (const scoped of [false, true]) {
    it(`CLI sendMessage logs metadata without prompt content (${scoped ? 'session' : 'module'} logger)`, async () => {
      const session = createSession(CliSession)
      session._processReady = true
      const writes = []
      session._child = { stdin: { write: (chunk) => writes.push(chunk) } }
      if (scoped) session._log = createLogger('cli-session', { sessionId: 'cli-log-9936' })
      const prompt = 'confidential orchid acquisition discussion'
      const attachments = [{ type: 'image', mediaType: 'image/png', data: 'YWJj', name: 'orchid.png' }]

      await session.sendMessage(prompt, attachments)

      assert.equal(writes.length, 1, 'the real send path must dispatch the input')
      const sent = JSON.parse(writes[0])
      assert.ok(sent.message.content.some((block) => block.text === prompt), 'prompt reaches provider stdin')
      const output = readLog()
      assertNoContent(output, prompt)
      assert.ok(!output.includes('YWJj') && !output.includes('orchid.png'), 'attachment content and names stay out of logs')
      assert.ok(output.includes(session._currentMessageId), 'message id remains available')
      assert.ok(output.includes(`textLength=${prompt.length}`), 'prompt length remains available')
      assert.ok(output.includes('attachmentCount=1'), 'attachment count remains available')
    })
  }

  it('multi-select respondToQuestion logs metadata without the reinjected question or answer', async () => {
    process.env.CHROXY_TUI_MULTISELECT_REINJECT = '1'
    const session = createSession(ClaudeTuiSession)
    session._log = createLogger('claude-tui-session', { sessionId: 'reinject-log-9936' })
    session._processReady = true
    session._term = { write() {}, kill() {} }
    const question = 'confidential orchid launch decision'
    const answer = 'confidential magnolia acquisition option'
    const options = [{ label: answer }]
    session._pendingUserAnswers.set('toolu_reinject_9936', {
      toolUseId: 'toolu_reinject_9936',
      questions: [{ question, options, multiSelect: true }],
      options,
    })
    const sent = []
    // Only replace the next-turn transport; exercise the real session router
    // and FormDriver, including selection formatting and the diagnostic log.
    session.sendMessage = async (text) => { sent.push(text) }

    await session.respondToQuestion('', { [question]: [answer] }, 'toolu_reinject_9936')

    assert.deepEqual(sent, [`For "${question}": ${answer}`], 'the selection must reach the next turn')
    const output = readLog()
    assertNoContent(output, question)
    assertNoContent(output, answer)
    assert.ok(output.includes('multiSelect reinject (flag on) tool=toolu_reinject_9936'))
    assert.ok(output.includes(`textLength=${sent[0].length}`), 'reinjected length remains available')
  })

  for (const flag of [undefined, '0']) {
    it(`respondToQuestion logs only terminal byte length with PTY debug ${flag === undefined ? 'unset' : 'off'}`, async () => {
      if (flag !== undefined) process.env.CHROXY_DEBUG_PTY_TAIL = flag
      const session = createSession(ClaudeTuiSession)
      session._log = createLogger('claude-tui-session', { sessionId: 'tail-log-9936' })
      const terminalText = 'confidential orchid acquisition discussion\r\n❯ '
      session._outputTailRaw = Buffer.from(terminalText)
      const writes = []
      session._term = { write: (text) => writes.push(text), kill() {} }
      session._pendingUserAnswers.set('toolu_tail_9936', {
        toolUseId: 'toolu_tail_9936', options: [{ label: 'Continue' }],
      })

      await session.respondToQuestion('Continue', undefined, 'toolu_tail_9936')

      assert.ok(writes.includes('1'), 'the answer must reach the PTY write path')
      const output = readLog()
      assertNoContent(output, terminalText)
      assert.ok(!output.includes('confidential'), 'no readable terminal preview')
      assert.ok(!output.includes('sample='), 'no content sample in any encoding')
      assert.ok(output.includes('respondToQuestion PTY tail before write (tool=toolu_tail_9936)'))
      assert.ok(output.includes(`${Buffer.byteLength(terminalText)} bytes`), 'raw byte length remains available')
    })
  }

  it('PTY tail content requires the explicit operator debug switch', () => {
    process.env.CHROXY_DEBUG_PTY_TAIL = '1'
    const session = createSession(ClaudeTuiSession)
    session._outputTailRaw = Buffer.from('operator diagnostic fixture')
    assert.equal(session._outputTailLogDump(), session._outputTailHexDump())
  })
})
