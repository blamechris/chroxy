import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  parseModelCommand,
  modelCommandMismatch,
  handlesNativeModelCommand,
  MODEL_COMMAND_MAX_ID_LENGTH,
  MODEL_COMMAND_USE_PICKER,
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

  it('accepts an id at the length limit and refuses one past it', () => {
    const atLimit = `a${'b'.repeat(MODEL_COMMAND_MAX_ID_LENGTH - 1)}`
    assert.equal(parseModelCommand(`/model ${atLimit}`).wellFormed, true)
    assert.equal(parseModelCommand(`/model ${atLimit}c`).wellFormed, false)
  })
})

describe('#9912 modelCommandMismatch (the SDK provider backstop)', () => {
  const resolve = (id) => ({ 'opus-5-6': 'claude-opus-5-6', opus: 'claude-opus-4-8' })[id] || id

  it('lets through a /model that names the session\'s own model, in either spelling', () => {
    assert.equal(modelCommandMismatch('/model claude-opus-5-6', 'claude-opus-5-6', resolve), null)
    assert.equal(modelCommandMismatch('/model opus-5-6', 'claude-opus-5-6', resolve), null)
  })

  it('refuses a /model that names another model, or none the session runs', () => {
    assert.equal(modelCommandMismatch('/model claude-opus-5-6', 'claude-sonnet-5-5', resolve), MODEL_COMMAND_USE_PICKER)
    assert.equal(modelCommandMismatch('/model claude-opus-5-6', null, resolve), MODEL_COMMAND_USE_PICKER)
    assert.equal(modelCommandMismatch('/model --help', 'claude-sonnet-5-5', resolve), MODEL_COMMAND_USE_PICKER)
  })

  it('the refusal points at the model list and never asks the person to type /model again', () => {
    assert.ok(/model list/.test(MODEL_COMMAND_USE_PICKER))
    assert.ok(!/type \/model/i.test(MODEL_COMMAND_USE_PICKER))
  })

  it('leaves every other prompt alone, including a bare /model', () => {
    for (const prompt of ['hello', '/model', '/compact', '/models opus', undefined, [{ type: 'text' }]]) {
      assert.equal(modelCommandMismatch(prompt, 'claude-sonnet-5-5', resolve), null, String(prompt))
    }
  })
})

describe('#9912 which providers handle /model natively', () => {
  it('the Claude Code-backed providers whose model chroxy pins per turn or per process', () => {
    assert.equal(handlesNativeModelCommand(SdkSession), true)
    assert.equal(handlesNativeModelCommand(CliSession), true)
  })

  it('not the TUI (a live REPL keeps its own /model) and not BYOK (no Claude Code)', () => {
    assert.equal(handlesNativeModelCommand(ClaudeTuiSession), false)
    assert.equal(handlesNativeModelCommand(ClaudeByokSession), false)
    assert.equal(handlesNativeModelCommand(null), false)
  })
})
