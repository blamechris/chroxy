import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  parseModelCommand,
  modelCommandMismatch,
  handlesNativeModelCommand,
  MODEL_COMMAND_MAX_ID_LENGTH,
  MODEL_COMMAND_USE_PICKER,
  malformedModelCommandMessage,
} from '../src/model-command.js'
import { SdkSession } from '../src/sdk-session.js'
import { CliSession } from '../src/cli-session.js'
import { ClaudeTuiSession } from '../src/claude-tui-session.js'
import { ClaudeByokSession } from '../src/byok-session.js'

/**
 * #9912: the `/model <id>` parser and the provider-side backstop. A typed id
 * reaches `--model` of a spawned `claude`, so the argument grammar is strict:
 * exactly one id, starting with a letter or digit (never an option flag), no
 * whitespace, quotes, shell metacharacters or path separators.
 */

describe('#9912 parseModelCommand', () => {
  it('reads one model id after /model', () => {
    assert.deepEqual(parseModelCommand('/model claude-opus-5-6'), { arg: 'claude-opus-5-6', wellFormed: true })
    assert.deepEqual(parseModelCommand('  /model   opus-5-6  '), { arg: 'opus-5-6', wellFormed: true })
    assert.deepEqual(parseModelCommand('/model claude-opus-5-6[1m]'), { arg: 'claude-opus-5-6[1m]', wellFormed: true })
    assert.deepEqual(parseModelCommand('/model claude-opus-4-1-20250805'), { arg: 'claude-opus-4-1-20250805', wellFormed: true })
  })

  it('a bare /model is the command with no argument', () => {
    assert.deepEqual(parseModelCommand('/model'), { arg: null, wellFormed: true })
    assert.deepEqual(parseModelCommand('/model   '), { arg: null, wellFormed: true })
  })

  it('anything that is not the /model command is not parsed', () => {
    for (const text of ['/models', '/modelx opus', 'model opus', 'please /model opus', '/compact', '', undefined, null, 42]) {
      assert.equal(parseModelCommand(text), null, String(text))
    }
  })

  it('refuses an argument that is not exactly one acceptable id', () => {
    const bad = [
      '--dangerously-skip-permissions',
      '-x',
      'opus extra',
      'opus\nsecond line',
      'opus;rm -rf ~',
      '$(id)',
      '`id`',
      "o'pus",
      '../etc/passwd',
      'a/b',
      'opus[2m]',
      `a${'b'.repeat(MODEL_COMMAND_MAX_ID_LENGTH)}`,
    ]
    for (const arg of bad) {
      const parsed = parseModelCommand(`/model ${arg}`)
      assert.ok(parsed, `still the /model command: ${JSON.stringify(arg)}`)
      assert.equal(parsed.wellFormed, false, JSON.stringify(arg))
    }
  })

  // Only the FIRST line can be the command: `\s` used to cross the newline, so a
  // prompt that merely starts with a bare `/model` line was captured whole.
  describe('lines', () => {
    for (const [label, eol] of [['\\n', '\n'], ['\\r\\n', '\r\n']]) {
      it(`(a) a single-line /model <id> is the command, with a trailing ${label} or NBSP`, () => {
        assert.deepEqual(parseModelCommand(`/model claude-opus-5-6${eol}`), { arg: 'claude-opus-5-6', wellFormed: true })
        assert.deepEqual(parseModelCommand(`/model\u00a0opus-5-6\u00a0${eol}${eol}`), { arg: 'opus-5-6', wellFormed: true })
      })

      it(`(b) a single-line /model <anything else> is invalid (${label})`, () => {
        assert.deepEqual(parseModelCommand(`/model opus extra${eol}`), { arg: 'opus extra', wellFormed: false })
        assert.deepEqual(parseModelCommand(`/model\u00a0opus\u00a0extra`), { arg: 'opus extra', wellFormed: false })
      })

      it(`(c) a bare /model line with no space after it, alone or followed by more lines, is the bare command (${label})`, () => {
        for (const text of [
          `/model${eol}`,
          `/model${eol}${eol}Explain what this command does`,
        ]) {
          assert.deepEqual(parseModelCommand(text), { arg: null, wellFormed: true }, JSON.stringify(text))
        }
      })

      it(`(d) /model <something>, or /model and a space, with more lines is invalid, flagged as such (${label})`, () => {
        for (const [text, arg] of [
          [`/model claude-opus-5-6${eol}Explain what this command does`, 'claude-opus-5-6'],
          [`/model opus${eol}${eol}second paragraph`, 'opus'],
          [`/model\u00a0opus extra${eol}more`, 'opus extra'],
          // A space (or NBSP) after `/model`, then a line break: Claude Code splits on
          // the space only, so the next line is its argument and it would switch.
          [`/model   ${eol}Explain${eol}more`, 'Explain'],
          [`/model\u00a0${eol}Explain what this command does`, 'Explain what this command does'],
          [`/model ${eol}opus`, 'opus'],
        ]) {
          assert.deepEqual(parseModelCommand(text), { arg, wellFormed: false, extraLines: true }, JSON.stringify(text))
        }
      })
    }

    it('(d) the refusal for the multi-line form says to send the command on its own', () => {
      const msg = malformedModelCommandMessage('claude-opus-5-6', { extraLines: true })
      assert.match(msg, /on its own/)
      assert.ok(!/give exactly one model id/.test(msg), msg)
      assert.match(malformedModelCommandMessage('opus extra'), /give exactly one model id/)
    })

    it('the provider backstop classifies the same way: (c) passes, (d) is refused even naming the session model', () => {
      assert.equal(modelCommandMismatch('/model\r\n\r\nExplain what this command does', 'claude-opus-5-6'), null)
      assert.equal(modelCommandMismatch('/model claude-opus-5-6\nExplain', 'claude-opus-5-6'), MODEL_COMMAND_USE_PICKER)
      assert.equal(modelCommandMismatch('/model claude-opus-5-6\r\n', 'claude-opus-5-6'), null)
    })
  })

  it('accepts an id at the length limit and refuses one past it', () => {
    const atLimit = `a${'b'.repeat(MODEL_COMMAND_MAX_ID_LENGTH - 1)}`
    assert.equal(parseModelCommand(`/model ${atLimit}`).wellFormed, true)
    assert.equal(parseModelCommand(`/model ${atLimit}c`).wellFormed, false)
  })
})

describe('#9912 modelCommandMismatch (the SDK provider backstop)', () => {
  it('lets through only a /model that names the session\'s full model id exactly', () => {
    assert.equal(modelCommandMismatch('/model claude-opus-5-6', 'claude-opus-5-6'), null)
  })

  it('refuses an alias even when chroxy resolves it to the session\'s model: Claude Code resolves aliases itself', () => {
    assert.equal(modelCommandMismatch('/model opus-5-6', 'claude-opus-5-6'), MODEL_COMMAND_USE_PICKER)
    assert.equal(modelCommandMismatch('/model opus', 'claude-opus-4-8'), MODEL_COMMAND_USE_PICKER)
  })

  it('refuses a /model that names another model, or none the session runs', () => {
    assert.equal(modelCommandMismatch('/model claude-opus-5-6', 'claude-sonnet-5-5'), MODEL_COMMAND_USE_PICKER)
    assert.equal(modelCommandMismatch('/model claude-opus-5-6', null), MODEL_COMMAND_USE_PICKER)
    assert.equal(modelCommandMismatch('/model --help', 'claude-sonnet-5-5'), MODEL_COMMAND_USE_PICKER)
  })

  it('the refusal points at the model list and never asks the person to type /model again', () => {
    assert.ok(/model list/.test(MODEL_COMMAND_USE_PICKER))
    assert.ok(!/type \/model/i.test(MODEL_COMMAND_USE_PICKER))
  })

  it('leaves every other prompt alone, including a bare /model', () => {
    for (const prompt of ['hello', '/model', '/compact', '/models opus', undefined, [{ type: 'text' }]]) {
      assert.equal(modelCommandMismatch(prompt, 'claude-sonnet-5-5'), null, String(prompt))
    }
  })
})

describe('#9912 which providers handle /model natively', () => {
  it('the Claude Code-backed providers whose model chroxy pins per turn or per process', () => {
    assert.equal(handlesNativeModelCommand(SdkSession), true)
    assert.equal(handlesNativeModelCommand(CliSession), true)
  })

  it('the TUI too (#9958: its own /model would switch behind chroxy), but not BYOK (no Claude Code)', () => {
    assert.equal(handlesNativeModelCommand(ClaudeTuiSession), true)
    assert.equal(handlesNativeModelCommand(ClaudeByokSession), false)
    assert.equal(handlesNativeModelCommand(null), false)
  })
})
