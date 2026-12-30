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
  describe('zero and one declared argument', () => {
    it('no declared arguments refuses trailing text (#9771)', () => {
      for (const declared of [[], undefined, [{ name: '' }], [{ name: '   ' }]]) {
        assert.ok(err('anything a=b', declared).includes('takes no arguments'))
      }
    })
    it('no declared arguments and no text still passes nothing', () => {
      assert.equal(ok('', []), undefined)
      assert.equal(ok('', undefined), undefined)
    })
    it('one argument takes the raw text, quotes and = untouched', () => {
      assert.deepEqual(ok('a=b "c d" \'e\'', [{ name: 'who', required: true }]), { who: 'a=b "c d" \'e\'' })
    })
    it('one argument with no text passes nothing, even when required', () => {
      assert.equal(ok('', [{ name: 'who', required: true }]), undefined)
    })
    it('a blank first name is treated as no declared argument', () => {
      assert.equal(ok('', [{ name: '' }]), undefined)
      assert.equal(ok('', [{ name: '   ' }]), undefined)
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
    it('a bare-words refusal says how to pass the whole text as one value', () => {
      const e = err('compare file=a.js with b.js', TWO)
      assert.ok(e.includes('To pass all the text as one value, quote it: file="..."'), e)
    })
  })

  describe('names that are object-prototype keys (#6976 review)', () => {
    for (const key of ['constructor', 'toString', 'hasOwnProperty']) {
      it(`a required "${key}" is reported missing when not given, and passed through when given`, () => {
        const declared = [{ name: key, required: true }, { name: 'b' }]
        assert.ok(err('b=1', declared).includes(`required argument "${key}" is missing`))
        assert.ok(err('', declared).includes(`required argument "${key}" is missing`))
        assert.ok(err(`${key}= b=1`, declared).includes(`required argument "${key}" is empty`))
        const args = ok(`${key}=x b=1`, declared)
        assert.equal(Object.getPrototypeOf(args), Object.prototype, 'a normal object')
        assert.deepEqual(JSON.parse(JSON.stringify(args)), { [key]: 'x', b: '1' })
        assert.deepEqual(ok('plain text', declared), { [key]: 'plain text' })
      })
    }
    it('a declared __proto__ is passed like any other name, as main did', () => {
      const args = ok('__proto__=x b=1', [{ name: '__proto__' }, { name: 'b' }])
      assert.equal(Object.getPrototypeOf(args), Object.prototype)
      assert.equal(JSON.stringify(args), '{"__proto__":"x","b":"1"}')
      assert.equal(JSON.stringify(ok('one', [{ name: '__proto__' }])), '{"__proto__":"one"}')
    })
    it('the quote-it hint is left out when the first declared name cannot be typed as a name', () => {
      for (const first of ['two words', 'a=b']) {
        const e = err('hello file=a', [{ name: first }, { name: 'file' }])
        assert.ok(e.includes('is not a name=value pair'), e)
        assert.ok(!e.includes('To pass all the text'), e)
      }
    })
    it('a name declared twice is required if any declaration is required', () => {
      const e = err('b=1', [{ name: 'a' }, { name: 'a', required: true }, { name: 'b' }])
      assert.ok(e.includes('required argument "a" is missing'), e)
      assert.ok(e.includes('(required: a)'), e)
      assert.deepEqual(ok('a=1 b=2', [{ name: 'a', required: true }, { name: 'a' }, { name: 'b' }]), { a: '1', b: '2' })
    })
    it('a blank first name then two real names is a two-argument prompt (deliberate: main saw no arguments)', () => {
      assert.deepEqual(ok('a=1 b=2', [{ name: '' }, { name: 'a' }, { name: 'b' }]), { a: '1', b: '2' })
    })
  })

  describe('error size and echoed characters (#6976 review)', () => {
    it('stays under 2,000 characters with thousands of long declared names', () => {
      const declared = []
      for (let i = 0; i < 5000; i += 1) declared.push({ name: `n${i}${'x'.repeat(200)}`, required: true })
      const longPrompt = `mcp__srv__${'p'.repeat(5000)}`
      for (const text of ['n1x=1', 'zzz=1 n1' + 'x'.repeat(200) + '=1', '', 'a b', `${'w'.repeat(5000)} n1${'x'.repeat(200)}=1`]) {
        const r = parseMcpPromptArguments(text, declared, longPrompt)
        assert.ok(!r.ok)
        assert.ok(r.error.length < 2000, `message was ${r.error.length} characters`)
        assert.ok(r.error.includes('and 4992 more'), 'the cap is stated')
      }
    })
    it('replaces control and direction-override characters in echoed names with ?', () => {
      const code = String.fromCharCode
      const hostile = `a${code(0x202e)}b${code(0x01)}c${code(0x7f)}d${code(0x200b)}e${code(0x2066)}f`
      const e = err('b=1', [{ name: hostile, required: true }, { name: 'b' }])
      assert.ok(e.includes('a?b?c?d?e?f'), e)
      for (let i = 0; i < e.length; i += 1) {
        const c = e.charCodeAt(i)
        assert.ok(!(c < 0x20 || (c >= 0x7f && c <= 0x9f) || (c >= 0x200b && c <= 0x200f) || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069)), `hiding character ${c} at ${i}`)
      }
      // more hiding characters, by code
      const more = [0x00ad, 0x061c, 0x180e, 0x2060, 0x2064, 0x206a, 0x206f, 0xfff9, 0xfffb]
      const name2 = more.map((c) => `x${code(c)}`).join('')
      const e2 = err('b=1', [{ name: name2, required: true }, { name: 'b' }])
      assert.ok(e2.includes('x?'.repeat(more.length)), e2)
      const args2 = ok(`${name2}=v b=1`, [{ name: name2 }, { name: 'b' }])
      assert.equal(args2[name2], 'v', 'the value sent on keeps the real name')
      // the value sent to prompts/get keeps the real name
      const args = ok(`${hostile}=x b=1`, [{ name: hostile }, { name: 'b' }])
      assert.equal(args[hostile], 'x')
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
