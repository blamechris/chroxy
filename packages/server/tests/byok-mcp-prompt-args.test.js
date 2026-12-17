import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { parseMcpPromptArguments } from '../src/byok-mcp-prompt-args.js'

const NAME = 'mcp__srv__review'
const TWO = [{ name: 'file', required: true }, { name: 'focus' }]
const THREE = [{ name: 'a' }, { name: 'b' }, { name: 'c' }]

function ok(text, declared) {
  const r = parseMcpPromptArguments(text, declared, NAME)
  assert.ok(r.ok, `expected ok for ${JSON.stringify(text)}, got ${r.error}`)
  return r.args
}
function err(text, declared) {
  const r = parseMcpPromptArguments(text, declared, NAME)
  assert.ok(!r.ok, `expected an error for ${JSON.stringify(text)}`)
  return r.error
}

describe('parseMcpPromptArguments (#6976)', () => {
  describe('zero and one declared argument keep today\'s behaviour', () => {
    it('no declared arguments passes nothing', () => {
      assert.equal(ok('anything a=b', []), undefined)
      assert.equal(ok('anything', undefined), undefined)
    })
    it('one argument takes the raw text, quotes and = untouched', () => {
      assert.deepEqual(ok('a=b "c d" \'e\'', [{ name: 'who', required: true }]), { who: 'a=b "c d" \'e\'' })
    })
    it('one argument with no text passes nothing, even when required', () => {
      assert.equal(ok('', [{ name: 'who', required: true }]), undefined)
    })
    it('a blank first name is treated as no declared argument', () => {
      assert.equal(ok('text', [{ name: '' }]), undefined)
      assert.equal(ok('text', [{ name: '   ' }]), undefined)
    })
  })

  describe('two or more declared arguments', () => {
    it('maps name=value pairs', () => {
      assert.deepEqual(ok('file=a.js focus=perf', TWO), { file: 'a.js', focus: 'perf' })
    })
    it('accepts any order and extra whitespace', () => {
      assert.deepEqual(ok('  \t focus=perf \n file=a.js  ', TWO), { file: 'a.js', focus: 'perf' })
    })
    it('quotes hold spaces, both kinds', () => {
      assert.deepEqual(ok('file="my file.js" focus=\'two words\'', TWO), { file: 'my file.js', focus: 'two words' })
    })
    it('an escaped quote inside double quotes is a quote; single quotes have no escape', () => {
      assert.deepEqual(ok('file="say \\"hi\\"" focus=\'a\\b\'', TWO), { file: 'say "hi"', focus: 'a\\b' })
    })
    it('name= is an explicit empty value for an optional argument', () => {
      assert.deepEqual(ok('file=a.js focus=', TWO), { file: 'a.js', focus: '' })
      assert.deepEqual(ok('file=a.js focus=""', TWO), { file: 'a.js', focus: '' })
    })
    it('= inside a value is literal', () => {
      assert.deepEqual(ok('file=a=b focus="x=y"', TWO), { file: 'a=b', focus: 'x=y' })
    })
    it('a quoted value that looks like another pair stays one value', () => {
      assert.deepEqual(ok('file="focus=x file=y"', TWO), { file: 'focus=x file=y' })
    })
    it('a value may span lines inside quotes', () => {
      assert.deepEqual(ok('file="a\nb"', TWO), { file: 'a\nb' })
    })
    it('no pair for a declared name: the whole text goes to the first argument', () => {
      assert.deepEqual(ok('please review this', TWO), { file: 'please review this' })
      assert.deepEqual(ok('x=1 and "y', TWO), { file: 'x=1 and "y' })
    })
    it('fallback keeps optional arguments absent', () => {
      assert.deepEqual(ok('hello', THREE), { a: 'hello' })
      assert.equal(ok('', THREE), undefined)
    })
    it('a duplicate declared name is counted once', () => {
      assert.deepEqual(ok('plain', [{ name: 'a' }, { name: 'a' }]), { a: 'plain' })
    })
  })

  describe('errors', () => {
    const expectForm = (e) => {
      assert.ok(e.includes(`/${NAME} file=... focus=...`), `usage form missing in: ${e}`)
      assert.ok(e.includes('(required: file)'), `required marker missing in: ${e}`)
    }
    it('an undeclared name lists the declared ones', () => {
      const e = err('file=a nope=1', TWO)
      assert.ok(e.includes('"nope"') && e.includes('declared: file, focus'), e)
      expectForm(e)
    })
    it('the same name twice', () => {
      const e = err('file=a file=b', TWO)
      assert.ok(e.includes('"file" is given more than once'), e)
      expectForm(e)
    })
    it('an unterminated quote', () => {
      const e = err('file="a b', TWO)
      assert.ok(e.includes('missing its closing quote'), e)
      expectForm(e)
    })
    it('text right after a closing quote', () => {
      const e = err('file="a"b', TWO)
      assert.ok(e.includes('closing quote'), e)
    })
    it('bare words mixed with pairs', () => {
      const e = err('hello file=a', TWO)
      assert.ok(e.includes('"hello" is not a name=value pair'), e)
      expectForm(e)
      assert.ok(!parseMcpPromptArguments('file=a hello', TWO, NAME).ok)
    })
    it('a required argument missing', () => {
      const e = err('focus=perf', TWO)
      assert.ok(e.includes('required argument "file" is missing'), e)
      expectForm(e)
    })
    it('a required argument empty', () => {
      assert.ok(err('file= focus=x', TWO).includes('required argument "file" is empty'))
      assert.ok(err('file="" focus=x', TWO).includes('"file" is empty'))
    })
    it('the required check applies to the plain-text fallback too', () => {
      const declared = [{ name: 'a' }, { name: 'b', required: true }]
      assert.ok(err('some text', declared).includes('required argument "b" is missing'))
      assert.ok(err('', TWO).includes('required argument "file" is missing'))
    })
    it('an error names the prompt, and a long offending word is clipped', () => {
      const e = err(`${'w'.repeat(500)} file=a`, TWO)
      assert.ok(e.includes(NAME), e)
      assert.ok(e.length < 400, 'error must stay short')
    })
    it('a __proto__ declared name never becomes a key', () => {
      const r = parseMcpPromptArguments('a=1 __proto__=x', [{ name: 'a' }, { name: '__proto__' }, { name: 'b' }], NAME)
      assert.ok(!r.ok)
    })
  })

  describe('long hostile input', () => {
    it('stays linear on huge quotes, escapes and equals', () => {
      const inputs = [
        `file="${'\\'.repeat(200000)}`,
        `file=${'='.repeat(200000)}`,
        `${'a=" '.repeat(50000)}`,
        `${'x '.repeat(100000)}file=1`,
        `file="${'\\"'.repeat(100000)}"`,
      ]
      const t0 = process.hrtime.bigint()
      for (const input of inputs) parseMcpPromptArguments(input, TWO, NAME)
      const ms = Number(process.hrtime.bigint() - t0) / 1e6
      assert.ok(ms < 1500, `parsing took ${ms}ms`)
    })
  })
})
