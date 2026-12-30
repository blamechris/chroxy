import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { parse as acornParse } from 'acorn'
import { harnessVerdict, SMOKE_MIN_CASES, SCRIPTED_MIN_CASES, smokeMinCases, requireIdeFrom, requireScriptedFrom } from './helpers/harness-floor.mjs'
import { runScriptedTurns, SCRIPTED_CHECK_LABELS, SCRIPTED_PROVIDER, FALLBACK_PROVIDERS, providerListArrived, waitForProviderList } from './helpers/smoke-scripted-turns.mjs'

// Pure verdict fixtures only: this file never imports or runs the browser harness.
const pass = n => Array.from({ length: n }, () => ({ status: 'PASS' }))

describe('smoke-test mode-aware verdict (#7657, #8435)', () => {
  it('keeps the explicit 16-case local and existing 18-case required floors', () => {
    assert.equal(smokeMinCases(false), 16)
    assert.equal(smokeMinCases(true), 18)
    assert.equal(SMOKE_MIN_CASES, 18, 'existing callers keep the required-mode constant')
  })

  it('defaults the pure selector to the non-required mode', () => {
    assert.equal(smokeMinCases(), 16)
  })

  it('requireIdeFrom decides strictness from the flag and CI', () => {
    const table = [
      [{ CI: 'true' }, true, 'CI, flag unset -> strict'],
      [{}, false, 'no CI, flag unset -> lenient'],
      [{ CI: 'true', SMOKE_REQUIRE_IDE: '0' }, false, "flag '0' opts out under CI"],
      [{ SMOKE_REQUIRE_IDE: '1' }, true, "flag '1' without CI -> strict"],
      [{ CI: 'true', SMOKE_REQUIRE_IDE: '1' }, true, "flag '1' under CI -> strict"],
      [{ CI: 'true', SMOKE_REQUIRE_IDE: '' }, true, 'empty flag = unset, under CI'],
      [{ CI: 'true', SMOKE_REQUIRE_IDE: 'false' }, true, 'other flag value = unset, under CI'],
      [{ CI: 'true', SMOKE_REQUIRE_IDE: 'yes' }, true, 'typo cannot loosen CI'],
      [{ SMOKE_REQUIRE_IDE: 'true' }, false, 'other flag value = unset, no CI'],
      [{ CI: '' }, false, 'empty CI is not CI'],
      [{ CI: '0' }, false, "CI '0' is not CI"],
      [{ CI: 'false' }, false, "CI 'false' is not CI"],
    ]
    for (const [env, strict, why] of table) {
      assert.equal(requireIdeFrom(env), strict, why)
      assert.equal(smokeMinCases(requireIdeFrom(env)), strict ? 18 : 16, `floor: ${why}`)
    }
  })

  for (const { mode, requireIde, floor } of [
    { mode: 'non-required IDE', requireIde: false, floor: 16 },
    { mode: 'required IDE', requireIde: true, floor: 18 },
  ]) {
    describe(mode, () => {
      it('zero cases is broken, not passing', () => {
        const v = harnessVerdict([], smokeMinCases(requireIde))
        assert.equal(v.failed, 0)
        assert.equal(v.broken, true)
        assert.equal(v.exitCode, 1)
        assert.ok(v.summary.startsWith(`HARNESS BROKEN: ran 0 cases, expected at least ${floor}.`))
      })

      it('one below its floor is broken even when every case passes', () => {
        const v = harnessVerdict(pass(floor - 1), smokeMinCases(requireIde))
        assert.equal(v.total, floor - 1)
        assert.equal(v.failed, 0)
        assert.equal(v.broken, true)
        assert.equal(v.exitCode, 1)
      })

      it('a healthy run exactly at its floor passes', () => {
        const v = harnessVerdict(pass(floor), smokeMinCases(requireIde))
        assert.equal(v.total, floor)
        assert.equal(v.passed, floor)
        assert.equal(v.broken, false)
        assert.equal(v.exitCode, 0)
        assert.equal(v.summary, `${floor} passed, 0 failed`)
      })

      it('a healthy run above its floor passes', () => {
        const v = harnessVerdict(pass(floor + 1), smokeMinCases(requireIde))
        assert.equal(v.broken, false)
        assert.equal(v.exitCode, 0)
      })

      it('an actual recorded failure at its floor still fails', () => {
        const v = harnessVerdict([
          ...pass(floor - 1), { name: 'WebSocket connects', status: 'FAIL' },
        ], smokeMinCases(requireIde))
        assert.equal(v.broken, false)
        assert.equal(v.failed, 1)
        assert.equal(v.exitCode, 1)
        assert.equal(v.summary, `${floor - 1} passed, 1 failed`)
      })

      it('an actual recorded failure above its floor still fails', () => {
        const v = harnessVerdict([...pass(floor), { status: 'FAIL' }], smokeMinCases(requireIde))
        assert.equal(v.broken, false)
        assert.equal(v.failed, 1)
        assert.equal(v.exitCode, 1)
      })
    })
  }

  it('the healthy 16-row local fixture remains broken in required mode', () => {
    const v = harnessVerdict(pass(16), smokeMinCases(true))
    assert.equal(v.broken, true)
    assert.equal(v.exitCode, 1)
  })

  it('the historical 22-row required fixture remains a positive control', () => {
    const v = harnessVerdict(pass(22), smokeMinCases(true))
    assert.equal(v.broken, false)
    assert.equal(v.exitCode, 0)
    assert.ok(SMOKE_MIN_CASES < 22)
  })
})

// Structural check (#9142): `requireIdeFrom(process.env)` must be the SOLE decider of
// strict mode in smoke-test.mjs. Parses the source with acorn rather than matching its
// spelling, so an appended `&& ...`, a bracket read or any operator cannot slip past.
// Returns a short list of problems (empty = wired correctly); throws on unparseable source.
const HELPER_MODULE = './helpers/harness-floor.mjs'
// One mode per helper. `inputs` are the two env names its helper consumes; smoke-test.mjs
// must never read either itself. The scripted mode (#8243) is decided the same way.
const IDE_MODE = { helper: 'requireIdeFrom', mode: 'requireIde', inputs: ['SMOKE_REQUIRE_IDE', 'CI'] }
const SCRIPTED_MODE = { helper: 'requireScriptedFrom', mode: 'requireScripted', inputs: ['SMOKE_REQUIRE_SCRIPTED', 'CI'] }

function walk(node, visit) {
  if (!node || typeof node.type !== 'string') return
  visit(node)
  for (const key of Object.keys(node)) {
    const child = node[key]
    if (Array.isArray(child)) child.forEach(c => walk(c, visit))
    else if (child && typeof child.type === 'string') walk(child, visit)
  }
}

function patternNames(pattern, out = []) {
  if (!pattern) return out
  if (pattern.type === 'Identifier') out.push(pattern.name)
  else if (pattern.type === 'ObjectPattern') pattern.properties.forEach(p => patternNames(p.value || p.argument, out))
  else if (pattern.type === 'ArrayPattern') pattern.elements.forEach(e => patternNames(e, out))
  else if (pattern.type === 'AssignmentPattern') patternNames(pattern.left, out)
  else if (pattern.type === 'RestElement') patternNames(pattern.argument, out)
  return out
}

// Which helper input (if any) a property key names: an identifier (non-computed),
// a string literal, or a template literal with no substitutions.
function inputKeyName(node, computed, inputs) {
  if (!node) return null
  let name = null
  if (!computed && node.type === 'Identifier') name = node.name
  else if (node.type === 'Literal') name = node.value
  else if (node.type === 'TemplateLiteral' && node.expressions.length === 0 && node.quasis.length === 1) name = node.quasis[0].value.cooked
  return inputs.includes(name) ? name : null
}

export function checkRequireIdeWiring(source) {
  return checkModeWiring(source, IDE_MODE)
}

export function checkModeWiring(source, { helper: HELPER, mode: MODE, inputs: HELPER_INPUTS }) {
  const ast = acornParse(source, { ecmaVersion: 'latest', sourceType: 'module' })
  const modeDeclarators = []
  const helperImports = []
  const helperBindings = []
  const problems = []
  const reads = []
  const bind = (names, how) => names.forEach(n => { if (n === HELPER) helperBindings.push(how) })
  walk(ast, node => {
    if (node.type === 'ImportDeclaration') {
      for (const sp of node.specifiers) {
        if (sp.local.name === HELPER) helperImports.push({ source: node.source.value, spec: sp })
      }
    }
    if (node.type === 'VariableDeclarator') {
      const names = patternNames(node.id)
      if (names.includes(MODE)) modeDeclarators.push(node)
      bind(names, 'variable')
    }
    if (node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration') {
      if (node.id) bind([node.id.name], node.type)
    }
    if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') {
      node.params.forEach(prm => bind(patternNames(prm), 'parameter'))
      if (node.type === 'FunctionExpression' && node.id) bind([node.id.name], 'function expression')
    }
    if (node.type === 'ClassExpression' && node.id) bind([node.id.name], 'class expression')
    if (node.type === 'CatchClause' && node.param) bind(patternNames(node.param), 'catch parameter')
    if (node.type === 'MemberExpression') {
      const k = inputKeyName(node.property, node.computed, HELPER_INPUTS)
      if (k) reads.push(k)
    }
    // `const { SMOKE_REQUIRE_IDE, CI } = process.env` reads without a MemberExpression
    if (node.type === 'ObjectPattern') {
      for (const p of node.properties) {
        const k = p.type === 'Property' ? inputKeyName(p.key, p.computed, HELPER_INPUTS) : null
        if (k) reads.push(k)
      }
    }
    if (node.type === 'AssignmentExpression' && patternNames(node.left).includes(MODE)) problems.push(`${MODE} is reassigned`)
    if (node.type === 'UpdateExpression' && node.argument.type === 'Identifier' && node.argument.name === MODE) problems.push(`${MODE} is updated`)
  })

  const goodImport = helperImports.length === 1 && helperImports[0].source === HELPER_MODULE &&
    helperImports[0].spec.type === 'ImportSpecifier' && helperImports[0].spec.imported.name === HELPER
  if (!goodImport) problems.push(`${HELPER} is not imported exactly once from ${HELPER_MODULE} under its own name`)
  if (helperBindings.length !== 0) problems.push(`${HELPER} is also bound locally (${helperBindings.join(', ')})`)

  if (modeDeclarators.length !== 1) problems.push(`expected exactly one ${MODE} declaration, found ${modeDeclarators.length}`)
  else {
    const init = modeDeclarators[0].init
    const isEnv = a => a && a.type === 'MemberExpression' && !a.computed && !a.optional &&
      a.object.type === 'Identifier' && a.object.name === 'process' &&
      a.property.type === 'Identifier' && a.property.name === 'env'
    const ok = modeDeclarators[0].id.type === 'Identifier' && init && init.type === 'CallExpression' &&
      !init.optional && init.callee.type === 'Identifier' && init.callee.name === HELPER &&
      init.arguments.length === 1 && isEnv(init.arguments[0])
    if (!ok) problems.push(`${MODE} init is not exactly ${HELPER}(process.env)`)
  }
  for (const input of HELPER_INPUTS) {
    const n = reads.filter(r => r === input).length
    if (n !== 0) problems.push(`${n} direct read(s) of ${input} beside the shared helper`)
  }
  return problems
}

describe('requireIde wiring check proves both ways (#9142)', () => {
  const imp = "import { requireIdeFrom } from './helpers/harness-floor.mjs'\n"
  const decl = 'const requireIde = requireIdeFrom(process.env)\n'
  const real = imp + decl + "async function run() { if (requireIde) fail('x') }\n"
  // [name, source, stable substring of the reason it must be rejected for]
  const rejected = [
    ['appended && expression (review mutation 1)', imp + "const requireIde = requireIdeFrom(process.env) && process.env['SMOKE_REQUIRE_IDE'] !== '0'", 'requireIde init is not exactly'],
    ['bracket read with !== (review mutation 2)', imp + decl + "const x = process.env['SMOKE_REQUIRE_IDE'] !== '0'", 'direct read(s) of SMOKE_REQUIRE_IDE'],
    ['dot read with ===', imp + decl + "const x = process.env.SMOKE_REQUIRE_IDE === '1'", 'direct read(s) of SMOKE_REQUIRE_IDE'],
    ['dot read with !==', imp + decl + "const x = process.env.SMOKE_REQUIRE_IDE !== '0'", 'direct read(s) of SMOKE_REQUIRE_IDE'],
    ['dot read with ==', imp + decl + "const x = process.env.SMOKE_REQUIRE_IDE == '1'", 'direct read(s) of SMOKE_REQUIRE_IDE'],
    ['bracket read with ===', imp + decl + "const x = process.env['SMOKE_REQUIRE_IDE'] === '1'", 'direct read(s) of SMOKE_REQUIRE_IDE'],
    ['bracket read with ==', imp + decl + "const x = process.env['SMOKE_REQUIRE_IDE'] == '1'", 'direct read(s) of SMOKE_REQUIRE_IDE'],
    ['bare dot truthiness read', imp + decl + 'if (process.env.SMOKE_REQUIRE_IDE) {}', 'direct read(s) of SMOKE_REQUIRE_IDE'],
    ['bare bracket truthiness read', imp + decl + "if (process.env['SMOKE_REQUIRE_IDE']) {}", 'direct read(s) of SMOKE_REQUIRE_IDE'],
    ['template-literal key', imp + decl + 'const x = process.env[`SMOKE_REQUIRE_IDE`]', 'direct read(s) of SMOKE_REQUIRE_IDE'],
    ['optional-chain read', imp + decl + 'const x = process.env?.SMOKE_REQUIRE_IDE', 'direct read(s) of SMOKE_REQUIRE_IDE'],
    ['destructured read', imp + decl + 'const { SMOKE_REQUIRE_IDE } = process.env', 'direct read(s) of SMOKE_REQUIRE_IDE'],
    ['requireIde || process.env.CI', imp + decl + 'const strict = requireIde || process.env.CI', 'direct read(s) of CI'],
    ['bracket CI read', imp + decl + "const x = process.env['CI']", 'direct read(s) of CI'],
    ['template CI read', imp + decl + 'const x = process.env[`CI`]', 'direct read(s) of CI'],
    ['optional CI read', imp + decl + 'const x = process.env?.CI', 'direct read(s) of CI'],
    ['destructured CI read', imp + decl + 'const { CI } = process.env', 'direct read(s) of CI'],
    ['reassignment', imp + 'let requireIde = requireIdeFrom(process.env)\nrequireIde = false', 'requireIde is reassigned'],
    ['compound reassignment', imp + 'let requireIde = requireIdeFrom(process.env)\nrequireIde ||= true', 'requireIde is reassigned'],
    ['update expression', imp + 'let requireIde = requireIdeFrom(process.env)\nrequireIde++', 'requireIde is updated'],
    ['second declaration', imp + decl + 'function f() { const requireIde = false }', 'found 2'],
    ['no declaration', imp + 'const other = requireIdeFrom(process.env)', 'found 0'],
    ['wrong argument', imp + 'const requireIde = requireIdeFrom({})', 'requireIde init is not exactly'],
    ['extra argument', imp + 'const requireIde = requireIdeFrom(process.env, true)', 'requireIde init is not exactly'],
    ['wrapped call', imp + 'const requireIde = !requireIdeFrom(process.env)', 'requireIde init is not exactly'],
    ['local function instead of the import', 'function requireIdeFrom(e) { return false }\n' + decl, 'not imported exactly once'],
    ['nested local function shadowing the import', imp + decl + 'function g() { function requireIdeFrom(e) { return false } }', 'bound locally'],
    ['import from the wrong module', "import { requireIdeFrom } from './other.mjs'\n" + decl, 'not imported exactly once'],
    ['missing import', decl, 'not imported exactly once'],
    ['aliased import', "import { requireIdeFrom as r } from './helpers/harness-floor.mjs'\nconst requireIde = r(process.env)", 'not imported exactly once'],
    ['aliased import with the name rebound locally', "import { requireIdeFrom as r } from './helpers/harness-floor.mjs'\nconst requireIdeFrom = r\n" + decl, 'not imported exactly once'],
    ['later local rebind', imp + decl + 'function g() { const requireIdeFrom = () => false }', 'bound locally'],
    ['parameter shadow', imp + decl + 'function f(requireIdeFrom) {}', 'bound locally'],
    ['destructured rebind', imp + decl + 'function g(obj) { const { requireIdeFrom } = obj }', 'bound locally'],
  ]
  for (const [name, source, reason] of rejected) {
    it(`rejects: ${name}`, () => {
      const problems = checkRequireIdeWiring(source)
      assert.ok(problems.some(p => p.includes(reason)), `expected a problem containing "${reason}", got ${JSON.stringify(problems)}`)
    })
  }

  it('accepts the exact real form', () => {
    assert.deepEqual(checkRequireIdeWiring(real), [])
  })

  it('ignores the helper input names inside strings and comments', () => {
    assert.deepEqual(checkRequireIdeWiring("// SMOKE_REQUIRE_IDE, CI\n" + imp + decl + "fail('expected (SMOKE_REQUIRE_IDE) in CI')"), [])
  })

  it('a top-level redeclaration of the helper name is a parse error, not a pass', () => {
    assert.throws(() => checkRequireIdeWiring(imp + 'function requireIdeFrom(e) { return false }\n' + decl))
    assert.throws(() => checkRequireIdeWiring(imp + "import { requireIdeFrom } from './other.mjs'\n" + decl))
  })

  it('fails loudly on unparseable source instead of passing', () => {
    assert.throws(() => checkRequireIdeWiring('const requireIde = requireIdeFrom(process.env'))
  })
})

// Static source assertions, not live smoke coverage. Keep them separate from
// the executed pure-helper cases above: Playwright/server remain out of graph.
describe('smoke-test source wiring (#7657, #8435)', () => {
  const src = readFileSync(new URL('./smoke-test.mjs', import.meta.url), 'utf8')

  it('the actual summary selects its floor from the shared mode boolean', () => {
    const summary = src.slice(src.indexOf('  // Summary'), src.indexOf('  // Cleanup'))
    const declarations = summary.split('\n').map(l => l.trim()).filter(l => l.startsWith('const verdict ='))
    assert.deepEqual(declarations, ['const verdict = harnessVerdict(results, smokeMinCases(requireIde, requireScripted))'])
    assert.equal((src.match(/\bharnessVerdict\(/g) || []).length, 1, 'no other or dead verdict call')
  })

  it('the strict mode flag is derived once and keeps both required-IDE failures', () => {
    assert.deepEqual(checkRequireIdeWiring(src), [], 'requireIdeFrom(process.env) must be the sole decider')
    assert.ok(src.indexOf('const requireIde =') < src.indexOf('async function run()'), 'same mode reaches probes and summary')
    assert.ok(src.includes("if (requireIde) fail('IDE quick-open palette',"), 'missing required palette must still fail')
    assert.ok(src.includes("if (requireIde) fail('IDE go-to-def fixture',"), 'missing required fixture must still fail')
  })

  it('the non-IDE source inventory has 20 base labels plus two best-effort labels', () => {
    const core = src.slice(src.indexOf('async function run()'), src.indexOf('    // ---- IDE Go-to-Definition')) +
      src.slice(src.indexOf('    // ---- Console errors ----'), src.indexOf('  // Summary'))
    const labels = [...new Set([...core.matchAll(/\bpass\('([^']+)'/g)].map(m => m[1]))]
    const bestEffort = ['Control Room sort/filter controls', 'Control Room refresh']
    const base = labels.filter(label => !bestEffort.includes(label))
    assert.deepEqual(base, [
      'Dashboard loads', 'WebSocket connects', 'Version badge', 'Sidebar visible',
      'Session tabs', 'Full-width layout', 'Input bar present',
      'New Session modal opens (Ctrl+N)', 'Session name input', 'CWD combobox',
      'Provider picker', 'Folder field keeps all 300 typed characters',
      'Folder field keeps all 5,000 pasted characters',
      'A path past the daemon limit is flagged in place and Create is disabled',
      'Typing and pasting a long path logs no React error', '? opens shortcut help', 'Control Room opens',
      'Control Room tab present', 'Control Room renders', 'No critical console errors',
    ])
    assert.equal(base.length, 20)
    assert.deepEqual(labels.filter(label => bestEffort.includes(label)), bestEffort)
  })

  it('run() returns the floored verdict without any exit bypass', () => {
    // Enumeration catches added bypass exits that presence checks would miss.
    const runBody = src.slice(src.indexOf('async function run()'), src.lastIndexOf('\nrun()'))
    assert.ok(runBody.length > 1000, 'precondition: the run() body was actually located')
    const exitsInRun = runBody.split('\n').filter(l => /process\.exit\s*\(/.test(l) && !l.trimStart().startsWith('//'))
    assert.equal(exitsInRun.length, 0, 'run() must return its code, never exit')
    assert.ok(/return verdict\.exitCode/.test(runBody), 'the returned code is the verdict')

    const tail = src.slice(src.lastIndexOf('\nrun()'))
    const exits = tail.split('\n').filter(l => /process\.exit\s*\(/.test(l) && !l.trimStart().startsWith('//'))
    assert.equal(exits.length, 2, `expected exactly two module-scope exits, found ${exits.length}`)
    assert.ok(/process\.exit\(code\)/.test(exits[0]), 'success exits on the returned code')
    assert.ok(/process\.exit\(1\)/.test(exits[1]), 'fatal errors exit non-zero')
  })
})

// ---- The scripted-turn section (#8243) ----

describe('scripted-turn section: verdict floor and fail-closed switch (#8243)', () => {
  it('requireScriptedFrom decides exactly as requireIdeFrom does, for the same inputs', () => {
    const table = [
      [{ CI: 'true' }, true, 'CI, flag unset -> strict'],
      [{}, false, 'no CI, flag unset -> lenient (a local daemon without the agent skips)'],
      [{ CI: 'true', SMOKE_REQUIRE_SCRIPTED: '0' }, false, "flag '0' opts out under CI"],
      [{ SMOKE_REQUIRE_SCRIPTED: '1' }, true, "flag '1' without CI -> strict"],
      [{ CI: 'true', SMOKE_REQUIRE_SCRIPTED: '1' }, true, "flag '1' under CI -> strict"],
      [{ CI: 'true', SMOKE_REQUIRE_SCRIPTED: '' }, true, 'empty flag = unset, under CI'],
      [{ CI: 'true', SMOKE_REQUIRE_SCRIPTED: 'yes' }, true, 'a typo cannot loosen CI'],
      [{ SMOKE_REQUIRE_SCRIPTED: 'true' }, false, 'other flag value = unset, no CI'],
      [{ CI: '0' }, false, "CI '0' is not CI"],
      [{ CI: 'false' }, false, "CI 'false' is not CI"],
      // The IDE flag must not leak into this one.
      [{ SMOKE_REQUIRE_IDE: '1' }, false, 'the IDE flag does not require the scripted provider'],
    ]
    for (const [env, strict, why] of table) assert.equal(requireScriptedFrom(env), strict, why)
  })

  it('required mode raises the floor by exactly the section, and each mode keeps its own base', () => {
    assert.equal(SCRIPTED_MIN_CASES, SCRIPTED_CHECK_LABELS.length, 'the floor counts the section\'s own labels')
    assert.equal(smokeMinCases(false, false), 16)
    assert.equal(smokeMinCases(true, false), 18)
    assert.equal(smokeMinCases(false, true), 16 + SCRIPTED_MIN_CASES)
    assert.equal(smokeMinCases(true, true), 18 + SCRIPTED_MIN_CASES)
  })

  it('a required run that lost the whole section is HARNESS BROKEN, not a pass', () => {
    // 18 IDE-mode cases all pass, the scripted section recorded nothing.
    const v = harnessVerdict(pass(18), smokeMinCases(true, true))
    assert.equal(v.failed, 0)
    assert.equal(v.broken, true)
    assert.equal(v.exitCode, 1)
    assert.equal(harnessVerdict(pass(18 + SCRIPTED_MIN_CASES - 1), smokeMinCases(true, true)).broken, true, 'one check short')
    assert.equal(harnessVerdict(pass(18 + SCRIPTED_MIN_CASES), smokeMinCases(true, true)).exitCode, 0)
  })

  // The section against a browser that does nothing: every locator resolves and offers
  // zero options, i.e. a daemon that does not register the scripted provider.
  function inertBrowser() {
    const locator = new Proxy(function () {}, {
      get: (_t, prop) => (prop === 'then' ? undefined : () => (prop === 'count' ? Promise.resolve(0) : prop === 'evaluateAll' ? Promise.resolve([]) : prop === 'waitFor' || prop === 'click' || prop === 'fill' || prop === 'goto' ? Promise.resolve() : locator)),
    })
    const page = Object.assign(new EventEmitter(), { goto: async () => ({}), keyboard: { press: async () => {} }, getByRole: () => locator, getByLabel: () => locator, getByTestId: () => locator, locator: () => locator })
    const context = Object.assign(new EventEmitter(), {
      setDefaultTimeout() {}, routeWebSocket: async () => {}, close: async () => {},
      newPage: async () => { context.emit('page', page); return page },
    })
    return { newContext: async () => context }
  }

  async function runInert(requireScripted) {
    const recorded = []
    const logged = []
    const out = await runScriptedTurns({
      browser: inertBrowser(), origin: 'http://127.0.0.1:1', token: 'not-a-real-token', requireScripted,
      pass: (n) => recorded.push({ status: 'PASS', name: n }),
      fail: (n, d) => recorded.push({ status: 'FAIL', name: n, detail: d }),
      log: (m) => logged.push(m),
      providerListTimeoutMs: 30, // the wait is bounded by an injected short bound, never 10 s
    })
    return { out, recorded, logged }
  }

  it('a daemon that does not offer the provider FAILS the section when it is required', async () => {
    const { out, recorded } = await runInert(true)
    assert.equal(out.skipped, false)
    assert.equal(recorded.length, 1)
    assert.equal(recorded[0].status, 'FAIL')
    assert.equal(recorded[0].name, 'Scripted provider offered')
    assert.ok(recorded[0].detail.includes(SCRIPTED_PROVIDER), 'the failure names the provider')
    assert.ok(recorded[0].detail.includes('still lists only its built-in options after 30ms'), 'the failure says what it saw, not why')
    assert.ok(!recorded[0].detail.includes('did not arrive within'), 'the failure does not claim to know the cause')
    assert.equal(harnessVerdict(recorded, 1).exitCode, 1)
  })

  it('and SKIPS, recording nothing, when it is not required', async () => {
    const { out, recorded } = await runInert(false)
    assert.deepEqual({ skipped: out.skipped, ran: out.ran }, { skipped: true, ran: 0 })
    assert.deepEqual(recorded, [])
  })
})

describe('scripted-turn section: the provider-list decision and its bounded poll (#8243)', () => {
  const F = FALLBACK_PROVIDERS
  const S = SCRIPTED_PROVIDER
  it('providerListArrived: empty, fallback only and a subset of it have not arrived', () => {
    assert.equal(providerListArrived([], F, S), false, 'empty')
    assert.equal(providerListArrived([...F], F, S), false, 'fallback only')
    assert.equal(providerListArrived([F[0]], F, S), false, 'a subset of the fallback')
    assert.equal(providerListArrived(['', F[0]], F, S), false, 'a blank option value is not a provider')
  })
  it('providerListArrived: another provider, or the scripted one alone, means it has', () => {
    assert.equal(providerListArrived([...F, 'ollama'], F, S), true, 'fallback plus another provider')
    assert.equal(providerListArrived(['ollama'], F, S), true, 'another provider alone')
    assert.equal(providerListArrived([S], F, S), true, 'the scripted provider alone')
  })
  // A clock and a sleep the test owns: no real time passes.
  function fakeClock() {
    let t = 0
    return { now: () => t, sleep: async ms => { t += ms }, elapsed: () => t }
  }
  it('waitForProviderList returns as soon as the list arrives, on the Nth read', async () => {
    const clock = fakeClock()
    const reads = [[...F], [...F], [...F, S]]
    let n = 0
    const out = await waitForProviderList(async () => reads[Math.min(n++, reads.length - 1)], { fallback: F, scripted: S, timeoutMs: 10_000, intervalMs: 100, ...clock })
    assert.deepEqual({ arrived: out.arrived, reads: n, elapsed: clock.elapsed() }, { arrived: true, reads: 3, elapsed: 200 })
    assert.ok(out.values.includes(S))
  })
  it('waitForProviderList gives up at the bound with the last values, never earlier', async () => {
    const clock = fakeClock()
    let n = 0
    const out = await waitForProviderList(async () => { n++; return [...F] }, { fallback: F, scripted: S, timeoutMs: 1000, intervalMs: 100, ...clock })
    assert.equal(out.arrived, false)
    assert.deepEqual(out.values, F)
    assert.equal(clock.elapsed(), 1000)
    assert.equal(n, 11, 'one read per interval, plus the final one at the bound')
  })
})

describe('scripted-turn section: the fallback copy is pinned to the dialog (#8243)', () => {
  const modal = readFileSync(new URL('../../dashboard/src/components/CreateSessionModal.tsx', import.meta.url), 'utf8')
  // The fallback branch: `availableProviders.length > 0 ? <the daemon's list> : <> <option .../> ... </>`.
  const branch = /availableProviders\.length > 0\s*\?[\s\S]*?:\s*<>([\s\S]*?)<\/>/.exec(modal)
  const fallbackValues = branch ? [...branch[1].matchAll(/<option\s+value="([^"]+)"/g)].map(m => m[1]) : []

  it('the modal has exactly one fallback branch and it was found', () => {
    assert.ok((modal.match(/availableProviders\.length > 0\s*\?/g) || []).length === 1, 'exactly one `availableProviders.length > 0 ? ... : <>` ternary in the modal')
    assert.ok(branch !== null, 'the fallback fragment was located')
    assert.ok(fallbackValues.length > 0, 'the fallback branch holds at least one <option value="...">: finding none would pin nothing')
  })
  it('FALLBACK_PROVIDERS is exactly the fallback options, in either direction', () => {
    const missing = fallbackValues.filter(v => !FALLBACK_PROVIDERS.includes(v))
    const extra = FALLBACK_PROVIDERS.filter(v => !fallbackValues.includes(v))
    assert.ok(missing.length === 0, `the dialog's fallback offers ${missing.join(', ')} that FALLBACK_PROVIDERS lacks`)
    assert.ok(extra.length === 0, `FALLBACK_PROVIDERS lists ${extra.join(', ')} that the dialog's fallback does not offer`)
  })
})

describe('scripted-turn section: source wiring (#8243)', () => {
  const src = readFileSync(new URL('./smoke-test.mjs', import.meta.url), 'utf8')
  const sectionSrc = readFileSync(new URL('./helpers/smoke-scripted-turns.mjs', import.meta.url), 'utf8')
  const ci = readFileSync(new URL('../../../.github/workflows/ci.yml', import.meta.url), 'utf8')
  const smokeJob = ci.slice(ci.indexOf('\n  dashboard-smoke:'))

  it('requireScriptedFrom(process.env) is the sole decider of the scripted mode', () => {
    assert.deepEqual(checkModeWiring(src, SCRIPTED_MODE), [])
    assert.ok(src.indexOf('const requireScripted =') < src.indexOf('async function run()'), 'same mode reaches the section and the summary')
    // Both directions: the checker rejects a direct read and an appended override.
    const imp = "import { requireScriptedFrom } from './helpers/harness-floor.mjs'\n"
    const decl = 'const requireScripted = requireScriptedFrom(process.env)\n'
    assert.deepEqual(checkModeWiring(imp + decl, SCRIPTED_MODE), [])
    assert.ok(checkModeWiring(imp + decl + "const x = process.env.SMOKE_REQUIRE_SCRIPTED === '0'", SCRIPTED_MODE).some(p => p.includes('direct read(s) of SMOKE_REQUIRE_SCRIPTED')))
    assert.ok(checkModeWiring(imp + 'const requireScripted = requireScriptedFrom(process.env) && false', SCRIPTED_MODE).some(p => p.includes('requireScripted init is not exactly')))
    assert.ok(checkModeWiring(imp + decl + 'requireScripted = false', SCRIPTED_MODE).some(p => p.includes('requireScripted is reassigned')))
  })

  it('the smoke runs the section between the IDE section and the health check, with the mode and the floor', () => {
    const call = src.indexOf('await runScriptedTurns(')
    assert.ok(call > src.indexOf('// ---- IDE Go-to-Definition'), 'after the IDE section')
    assert.ok(call < src.indexOf('// ---- Console errors ----'), 'before the health check')
    const callText = src.slice(call, src.indexOf('})', call))
    assert.ok(/\brequireScripted\b/.test(callText), 'the mode reaches the section')
    assert.ok(/ran === 0/.test(src.slice(call, call + 700)), 'a section that ran zero checks fails')
    assert.ok(/smokeMinCases\(requireIde, requireScripted\)/.test(src), 'the floor counts the section in required mode')
  })

  it('every label the floor counts is recorded by a check in the section, once', () => {
    assert.equal(new Set(SCRIPTED_CHECK_LABELS).size, SCRIPTED_CHECK_LABELS.length, 'labels are distinct')
    for (const label of SCRIPTED_CHECK_LABELS) {
      const sites = sectionSrc.split('\n').filter(l => !l.trimStart().startsWith('//') && !l.trimStart().startsWith('*') &&
        (l.includes(`step('${label}'`) || l.includes(`record('${label}'`)))
      assert.equal(sites.length, 1, `exactly one check records "${label}"`)
    }
    // And nothing else is recorded under a name the floor does not count.
    const recorded = [...sectionSrc.matchAll(/\b(?:step|record)\('([^']+)'/g)].map(m => m[1])
    assert.deepEqual(recorded.sort(), [...SCRIPTED_CHECK_LABELS].sort())
  })

  it('CI registers the scripted agent in the daemon config and requires the section', () => {
    assert.ok(smokeJob.includes('dashboard-smoke:') || smokeJob.length > 0, 'precondition: the dashboard-smoke job was located')
    const seed = smokeJob.slice(smokeJob.indexOf('- name: Seed local server config'), smokeJob.indexOf('- name: Stub the `claude` binary'))
    assert.ok(seed.includes('"acp"') && seed.includes(`"${SCRIPTED_PROVIDER}"`), 'the seeded config registers providers.acp smoke-acp')
    assert.ok(seed.includes('tests/fixtures/fake-acp-agent.js'), 'the entry spawns the scripted agent fixture')
    const run = smokeJob.slice(smokeJob.indexOf('- name: Run dashboard smoke test'), smokeJob.indexOf('- name: Stop chroxy server'))
    assert.ok(/SMOKE_REQUIRE_SCRIPTED:\s*'1'/.test(run), 'the smoke step sets SMOKE_REQUIRE_SCRIPTED')
    assert.ok(/SMOKE_REQUIRE_IDE:\s*'1'/.test(run), 'precondition: the smoke step is the one that sets SMOKE_REQUIRE_IDE')
  })
})
