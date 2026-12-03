/**
 * #9462: derive the cost-figure source classification from the session classes.
 *
 * store-core's `describeCostFigure` (cost-format.ts, #9460) labels a session's
 * dollar figure by PROVIDER ID: ids in `PROVIDER_REPORTED` read "reported by the
 * provider (total_cost_usd)"; every other non-empty id reads "estimated from
 * token usage at list prices". That default is open-world, so nothing but this
 * test notices when the SERVER side stops matching it: a session that starts
 * forwarding its own reported cost would be labelled "estimated", and an
 * estimate-producer that inherits from an SDK session would be labelled
 * "reported".
 *
 * Design choice: STATIC analysis (acorn), not a behavioural probe.
 *   - A probe would have to construct and drive every session class (some spawn
 *     processes, some need credentials) with a stub that reaches its result path;
 *     that is machinery per provider and silently goes vacuous when a stub stops
 *     reaching the path. The AST needs no construction and reads each class chain.
 *   - The roster is the provider REGISTRY (providers.js), not a list written here:
 *     `getRegisteredProviderNames()`, the env-gated swap targets `getProvider()` can
 *     return, and the docker providers. The docker providers register only when
 *     `docker info` succeeds, so their classes are read from the `registerProvider('<id>',
 *     <Class>)` call sites in providers.js instead (no fake binary, so the test is
 *     identical on Windows); `DOCKER_PROVIDER_IDS` must match those call sites.
 *
 * What is ENFORCED (and only this): inside a SESSION class (chain reaches
 * BaseSession; SessionManager, RunLedger and budget code handle `costUsd` but are
 * not providers) a "finite-cost site" is any of
 *   (a) a result EMIT whose payload is not provably cost-free. The emit shapes are
 *       `<x>.emit('result', P)`, `emitTurnEvent('result', P)`, `<x>._emitResult(P, ..)`
 *       and a conditional callee wrapping either. P is cost-free only when it is an
 *       ObjectExpression with no computed key, whose `cost`/`costUsd` is the literal
 *       null (or absent), and whose spreads are themselves cost-free object
 *       literals (`...(c ? {a} : {})`, `...(c && {a})`); or an Identifier that is a
 *       parameter of the enclosing function (a forwarder, checked at ITS call
 *       site). A spread of a call, a local variable, any other payload shape: a site;
 *   (b) a `cost` / `costUsd` property (or computed key spelling it) whose value is
 *       not null/undefined, in any object in the class;
 *   (c) an assignment to `.cost` / `.costUsd` (or `['cost']`) of a non-null value.
 * Each site's class must say HOW the figure is computed, from its own code:
 * `reported` = a site's expression reads `total_cost_usd`; `estimated` = the class
 * calls `computePromptCostUsd`. Neither, or a provider chain that is both, fails.
 * A finite-cost site OUTSIDE a class in a session file fails too (it escapes the
 * chains). NOT enforced: a payload built in a class-less helper FILE and merged in
 * through anything but an emit-site spread/assignment is only seen at the emit
 * site. Also note: a `total_cost_usd` / `totalCostUsd` key on the emitted payload
 * is NOT read by session-manager (it reads `resultData.cost`), so it is not a cost
 * channel and is not treated as one here.
 *
 * Chains must resolve: a class whose superclass is not a plain identifier (a mixin
 * call) or whose chain ends at a name that is neither a class declared in src/ nor
 * EventEmitter/a JS builtin fails the scan, instead of being treated silently as a
 * non-session.
 *
 * Expectations are not derived from the subject (#7424): `PROVIDER_REPORTED` is
 * read from store-core's source, and the roster from the registry. The check runs
 * in both directions (#7199): a producer outside the set fails, and a set member
 * that is unregistered or does not produce a reported figure fails. The scanner
 * itself is proven on synthetic sources below (one test per escape).
 *
 * Why store-core is read as TEXT: its package export is TypeScript source
 * (`src/index.ts`) and the server's Node cannot import `.ts`; its `dist/` holds
 * only the crypto build. The constant is unexported, so one statement is matched
 * by regex and a missing/ambiguous match fails loudly.
 */
import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'acorn'

const HERE = dirname(fileURLToPath(import.meta.url))
const SRC = join(HERE, '..', 'src')
const COST_FORMAT = join(HERE, '..', '..', 'store-core', 'src', 'cost-format.ts')

// Chain terminals that need no declaration in src/.
// Helpers whose result may be spread into a payload: name -> the file that declares them.
// The test below reads each declaring file and fails if it mentions cost at all.
const COST_FREE_SPREAD_HELPERS = new Map([['turnOutcomeField', 'turn-outcome.js']])
const CHAIN_TERMINALS = new Set(['EventEmitter', 'Error', 'TypeError', 'RangeError', 'Map', 'Set', 'Array', 'Promise', 'Object'])

function walk(node, visit, ancestors = []) {
  if (!node || typeof node.type !== 'string') return
  visit(node, ancestors)
  const next = ancestors.concat(node)
  for (const key of Object.keys(node)) {
    const v = node[key]
    if (Array.isArray(v)) v.forEach((c) => c && typeof c.type === 'string' && walk(c, visit, next))
    else if (v && typeof v.type === 'string') walk(v, visit, next)
  }
}

const isCostName = (s) => s === 'cost' || s === 'costUsd'
// Name of a property key; computed keys count when they are a string literal.
const keyName = (p) => {
  if (p.computed) return p.key.type === 'Literal' && typeof p.key.value === 'string' ? p.key.value : null
  return p.key.type === 'Identifier' ? p.key.name : p.key.value
}
const isNullish = (v) => (v.type === 'Literal' && v.value === null) || (v.type === 'Identifier' && v.name === 'undefined')
const isFn = (a) => a.type === 'ArrowFunctionExpression' || a.type === 'FunctionExpression' || a.type === 'FunctionDeclaration'

function readsTotalCostUsd(node) {
  let hit = false
  walk(node, (c) => {
    if (c.type === 'Identifier' && c.name === 'total_cost_usd') hit = true
    if (c.type === 'MemberExpression' && !c.computed && c.property.name === 'total_cost_usd') hit = true
  })
  return hit
}

/** The payload argument of a result emit call, or `undefined` when `n` is not one. */
function resultEmit(n) {
  if (n.type !== 'CallExpression') return undefined
  const c = n.callee
  const isResult = (a) => a && a.type === 'Literal' && a.value === 'result'
  if (c.type === 'MemberExpression' && !c.computed) {
    if (c.property.name === 'emit' && isResult(n.arguments[0])) return { payload: n.arguments[1] }
    if (c.property.name === '_emitResult') return { payload: n.arguments[0] }
  }
  if (c.type === 'Identifier' && c.name === 'emitTurnEvent' && isResult(n.arguments[0])) return { payload: n.arguments[1] }
  if (c.type === 'ConditionalExpression') {
    let hit = false
    walk(c, (d) => { if (d !== n && resultEmit(d)) hit = true })
    if (hit) return { payload: n.arguments[0] }
  }
  return undefined
}

/** True when `node` is an object literal that provably carries no finite cost. */
function costFreeObject(node) {
  switch (node.type) {
    case 'ObjectExpression':
      for (const p of node.properties) {
        if (p.type === 'SpreadElement') {
          if (!costFreeObject(p.argument)) return false
        } else if (p.computed && keyName(p) === null) {
          return false
        } else if (isCostName(keyName(p)) && !isNullish(p.value)) {
          return false
        }
      }
      return true
    case 'ConditionalExpression':
      return costFreeObject(node.consequent) && costFreeObject(node.alternate)
    case 'LogicalExpression':
      return node.operator === '&&' && costFreeObject(node.right)
    case 'CallExpression':
      return node.callee.type === 'Identifier' && COST_FREE_SPREAD_HELPERS.has(node.callee.name)
    default:
      return false
  }
}

function paramNames(fn) {
  const names = new Set()
  for (const p of fn.params ?? []) {
    if (p.type === 'Identifier') names.add(p.name)
    else if (p.type === 'AssignmentPattern' && p.left.type === 'Identifier') names.add(p.left.name)
  }
  return names
}

/**
 * Analyse sources: [{ file, text }]. Pure (no fs), so the scanner can be proven on
 * synthetic input. Returns classes by name (with `session`, `sites`, `siteDescs`,
 * `reported`, `estimates`), duplicates, strays (finite-cost sites outside any class,
 * in files that declare a session class) and chain problems.
 */
export function analyzeSources(sources) {
  const classes = new Map()
  const duplicates = []
  const rawStrays = []
  const aliases = new Map()
  const chainProblems = []
  for (const { file, text } of sources) {
    let ast
    try {
      ast = parse(text, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true, locations: true })
    } catch (err) {
      throw new Error(`cost-source-classification: cannot parse ${file}: ${err.message}`)
    }
    const local = new Map()
    walk(ast, (n, anc) => {
      // `const Alias = someFactory(...)`: a class built by a factory function.
      if (n.type === 'VariableDeclarator' && n.id.type === 'Identifier' && n.init?.type === 'CallExpression' && n.init.callee.type === 'Identifier') {
        aliases.set(n.id.name, n.init.callee.name)
      }
      if ((n.type === 'ClassDeclaration' || n.type === 'ClassExpression') && n.id) {
        if (n.superClass && n.superClass.type !== 'Identifier') {
          chainProblems.push(`${file}:${n.loc.start.line} class ${n.id.name} extends a ${n.superClass.type}, not a plain class name (mixin?): its chain cannot be resolved`)
        }
        const info = {
          name: n.id.name, file, node: n,
          superName: n.superClass?.type === 'Identifier' ? n.superClass.name : null,
          sites: 0, siteDescs: [], reported: false, estimates: false,
          factory: [...anc].reverse().find((a) => a.type === 'FunctionDeclaration' && a.id)?.id.name ?? null,
        }
        if (classes.has(info.name)) duplicates.push(info.name)
        classes.set(info.name, info)
        local.set(n, info)
      }
    })
    walk(ast, (n, anc) => {
      const owner = [...anc].reverse().find((a) => local.has(a))
      const info = owner ? local.get(owner) : null
      const site = (desc, reads) => {
        const d = `${file}:${n.loc.start.line} ${desc}`
        if (info) {
          info.sites += 1
          info.siteDescs.push(d)
          if (reads) info.reported = true
        } else {
          rawStrays.push({ file, desc: d })
        }
      }
      if (info && n.type === 'CallExpression' && n.callee.type === 'Identifier' && n.callee.name === 'computePromptCostUsd') {
        info.estimates = true
      }
      // (a) result emits
      const emit = resultEmit(n)
      if (emit) {
        const p = emit.payload
        const fn = [...anc].reverse().find(isFn)
        const forwarder = p && p.type === 'Identifier' && fn && paramNames(fn).has(p.name)
        if (p && !forwarder && !costFreeObject(p)) site('result emit with a payload not provably cost-free', readsTotalCostUsd(p))
      }
      // (b) properties / computed keys
      if (n.type === 'Property' && isCostName(keyName(n)) && !isNullish(n.value)) {
        site(`${keyName(n)} property`, readsTotalCostUsd(n.value))
      }
      // (c) assignments to .cost / .costUsd
      if (n.type === 'AssignmentExpression' && n.left.type === 'MemberExpression') {
        const l = n.left
        const name = l.computed ? (l.property.type === 'Literal' ? l.property.value : null) : l.property.name
        if (isCostName(name) && !isNullish(n.right)) site(`assignment to .${name}`, readsTotalCostUsd(n.right))
      }
    })
  }
  // A superclass that is `const X = factory(...)` resolves to the single class that `factory` declares.
  for (const c of classes.values()) {
    if (c.superName && !classes.has(c.superName) && aliases.has(c.superName)) {
      const made = [...classes.values()].filter((k) => k.factory === aliases.get(c.superName))
      if (made.length === 1) c.superName = made[0].name
    }
  }
  // Session = chain reaches BaseSession. A chain ending anywhere else must be a known terminal.
  for (const c of classes.values()) {
    const seen = new Set()
    let n = c.name
    c.session = false
    while (n && classes.has(n) && !seen.has(n)) {
      if (n === 'BaseSession') c.session = true
      seen.add(n)
      const next = classes.get(n).superName
      if (next && !classes.has(next) && !CHAIN_TERMINALS.has(next)) {
        chainProblems.push(`${c.file} class ${c.name}: chain ends at "${next}", which is neither a class declared in src/ nor a known terminal`)
      }
      n = next
    }
  }
  const sessionFiles = new Set([...classes.values()].filter((c) => c.session).map((c) => c.file))
  return {
    classes, duplicates, chainProblems: [...new Set(chainProblems)],
    strays: rawStrays.filter((s) => sessionFiles.has(s.file)).map((s) => s.desc),
  }
}

/** Session classes with a finite-cost site that say neither "reported" nor "estimated". */
function unclassifiedProducers(classes) {
  return [...classes.values()].filter((c) => c.session && c.sites > 0 && !c.reported && !c.estimates).map((c) => c.name)
}

function readSrc() {
  const sources = []
  for (const rel of readdirSync(SRC, { recursive: true })) {
    if (typeof rel !== 'string' || !rel.endsWith('.js')) continue
    sources.push({ file: relative(SRC, join(SRC, rel)), text: readFileSync(join(SRC, rel), 'utf8') })
  }
  return sources
}

/**
 * Read PROVIDER_REPORTED out of store-core's source (see header). Limits of the
 * regex: it counts every quoted id inside the array, comments included; it stops at
 * the first `]`; it fails loudly on zero or multiple matches.
 */
function readProviderReported() {
  const text = readFileSync(COST_FORMAT, 'utf8')
  const found = [...text.matchAll(/(?:export\s+)?const\s+PROVIDER_REPORTED\s*=\s*new\s+Set\(\s*\[([^\]]*)\]\s*\)/g)]
  assert.equal(found.length, 1, 'cost-format.ts must declare PROVIDER_REPORTED exactly once as new Set([...])')
  const ids = [...found[0][1].matchAll(/'([^']+)'|"([^"]+)"/g)].map((m) => m[1] ?? m[2])
  assert.ok(ids.length > 0, 'PROVIDER_REPORTED parsed to an empty list: the reader is broken')
  return new Set(ids)
}

/** `registerProvider('<id>', <Identifier>)` call sites in providers.js: id -> class name. */
function readStaticRegistrations() {
  const text = readFileSync(join(SRC, 'providers.js'), 'utf8')
  const ast = parse(text, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true })
  const out = new Map()
  walk(ast, (n) => {
    if (n.type === 'CallExpression' && n.callee.type === 'Identifier' && n.callee.name === 'registerProvider' &&
        n.arguments[0]?.type === 'Literal' && n.arguments[1]?.type === 'Identifier') {
      out.set(n.arguments[0].value, n.arguments[1].name)
    }
  })
  return out
}

describe('the cost-forwarding scanner catches each way a session can emit a finite cost (synthetic sources)', () => {
  const BASE = { file: 'base.js', text: 'export class BaseSession {}' }
  const session = (body, extra = []) =>
    analyzeSources([BASE, { file: 's.js', text: `import { mk } from './h.js'\nexport class S extends BaseSession {\n run(r, data) {\n${body}\n }\n}` }, ...extra])
  const sitesOf = (a) => a.classes.get('S').sites

  it('control: a cost:null payload with cost-free conditional spreads has no site', () => {
    const a = session("this.emit('result', { cost: null, duration: 1, ...(r ? { stopRequested: true } : {}), ...(r && { x: 1 }) })")
    assert.equal(sitesOf(a), 0, a.classes.get('S').siteDescs.join('\n'))
    assert.deepEqual(unclassifiedProducers(a.classes), [])
  })
  it('control: an absent cost, a parameter forwarder and a conditional callee are cost-free', () => {
    const a = session("this.emit('result', { duration: 1 })\nconst f = (p) => this._emitResult(p)\n;(r ? (p) => emitTurnEvent('result', p) : (p) => this._emitResult(p))({ cost: null })")
    assert.equal(sitesOf(a), 0, a.classes.get('S').siteDescs.join('\n'))
  })
  it('a finite literal cost is a site', () => {
    const a = session("this.emit('result', { cost: 5 })")
    assert.ok(sitesOf(a) > 0)
    assert.deepEqual(unclassifiedProducers(a.classes), ['S'])
  })
  it('a COMPUTED key spelling cost is a site', () => {
    const a = session("this.emit('result', { ['cost']: 5 })")
    assert.ok(sitesOf(a) > 0, 'computed [\'cost\'] key escaped')
    assert.deepEqual(unclassifiedProducers(a.classes), ['S'])
  })
  it('a non-literal computed key in an emitted payload is a site', () => {
    const a = session("this.emit('result', { [data.k]: 5, cost: null })")
    assert.ok(sitesOf(a) > 0, 'unknown computed key escaped')
  })
  it('a SPREAD of a call from a class-less helper file is a site', () => {
    const helper = { file: 'zz-costhelper.js', text: 'export const mkCost = () => ({ cost: 5 })' }
    const a = session("this.emit('result', { cost: null, ...mkCost() })", [helper])
    assert.ok(sitesOf(a) > 0, 'spread of a helper call escaped')
    assert.deepEqual(unclassifiedProducers(a.classes), ['S'])
  })
  it('an ASSIGNMENT to .cost / .costUsd / [\'cost\'] is a site; assigning null is not', () => {
    for (const stmt of ['this._r.cost = 5', 'result.costUsd = data.x', "result['cost'] = 5"]) {
      const a = session(stmt)
      assert.ok(sitesOf(a) > 0, `${stmt} escaped`)
    }
    assert.equal(sitesOf(session('this._r.cost = null')), 0)
  })
  it('a payload held in a local variable is a site (it cannot be proven cost-free)', () => {
    const a = session("const payload = { cost: null }\nthis._emitResult(payload)")
    assert.ok(sitesOf(a) > 0, 'local-variable payload escaped')
  })
  it('a reported site reads total_cost_usd; an estimated class calls computePromptCostUsd', () => {
    const r = session("this.emit('result', { cost: data.total_cost_usd })")
    assert.ok(r.classes.get('S').reported && !r.classes.get('S').estimates)
    const e = session("const c = computePromptCostUsd(u, p)\nthis.emit('result', { cost: c })")
    assert.ok(e.classes.get('S').estimates && !e.classes.get('S').reported)
  })
  it('a finite site outside any class in a session file is a stray', () => {
    const a = analyzeSources([BASE, { file: 's.js', text: "export class S extends BaseSession {}\nexport const f = (e) => e.emit('result', { cost: 5 })" }])
    assert.ok(a.strays.length > 0, 'stray finite-cost site escaped')
  })
  it('a superclass that is a call (mixin) fails the chain check', () => {
    const a = analyzeSources([BASE, { file: 's.js', text: "export class S extends Mixin(BaseSession) {}" }])
    assert.equal(a.chainProblems.length, 1)
    assert.ok(/mixin/.test(a.chainProblems[0]), a.chainProblems[0])
  })
  it('a chain that ends at an undeclared name fails the chain check', () => {
    const a = analyzeSources([BASE, { file: 's.js', text: "export class S extends ImportedThing {}" }])
    assert.equal(a.chainProblems.length, 1)
    assert.ok(/ImportedThing/.test(a.chainProblems[0]), a.chainProblems[0])
  })
  it('a factory-made superclass resolves to the class the factory declares; an unknown call does not', () => {
    const ok = analyzeSources([BASE, { file: 'f.js', text: 'export function mk() { return class Made extends BaseSession {} }\nconst B = mk()\nexport class S extends B {}' }])
    assert.deepEqual(ok.chainProblems, [])
    assert.equal(ok.classes.get('S').superName, 'Made')
    const bad = analyzeSources([BASE, { file: 'f.js', text: 'const B = other()\nexport class S extends B {}' }])
    assert.equal(bad.chainProblems.length, 1)
  })
  it('a spread of an allowlisted helper is cost-free; any other helper call is a site', () => {
    assert.equal(sitesOf(session("this.emit('result', { cost: null, ...turnOutcomeField(r) })")), 0)
    assert.ok(sitesOf(session("this.emit('result', { cost: null, ...otherField(r) })")) > 0)
  })
  it('a resolvable chain (BaseSession, EventEmitter, builtin) has no chain problem', () => {
    const a = analyzeSources([{ file: 'b.js', text: 'export class BaseSession extends EventEmitter {}\nexport class E extends Error {}\nexport class S extends BaseSession {}' }])
    assert.deepEqual(a.chainProblems, [])
    assert.equal(a.classes.get('S').session, true)
  })
})

describe('cost-figure source classification is derived from the session classes (#9462)', () => {
  let registry
  let scan
  let reported
  let facts // providerId -> { classes: string[], sites, reported, estimates }
  const savedEnv = {}

  before(async () => {
    for (const k of ['CHROXY_CODEX_APPSERVER', 'CHROXY_GEMINI_ACP']) savedEnv[k] = process.env[k]

    registry = await import('../src/providers.js')
    scan = analyzeSources(readSrc())
    reported = readProviderReported()

    // The classes getProvider() can return per id: the codex / gemini ids swap on env.
    const variants = []
    for (const codex of [undefined, '0']) for (const gemini of [undefined, '1']) variants.push({ codex, gemini })
    const classNamesById = new Map()
    for (const id of registry.getRegisteredProviderNames()) {
      const names = new Set()
      for (const v of variants) {
        for (const [k, val] of [['CHROXY_CODEX_APPSERVER', v.codex], ['CHROXY_GEMINI_ACP', v.gemini]]) {
          if (val === undefined) delete process.env[k]
          else process.env[k] = val
        }
        names.add(registry.getProvider(id).name)
      }
      classNamesById.set(id, names)
    }
    // Docker providers register only when `docker info` works: read their classes from the
    // registerProvider call sites instead, so no fake binary is needed (identical on Windows).
    for (const [id, cls] of readStaticRegistrations()) {
      if (!classNamesById.has(id)) classNamesById.set(id, new Set([cls]))
    }

    facts = new Map()
    for (const [id, names] of classNamesById) {
      const chain = []
      const perClass = []
      for (const start of names) {
        assert.ok(scan.classes.has(start), `provider "${id}" resolves to class "${start}", which is not declared in src/ with that name: the derivation cannot see it`)
        let name = start
        const seen = new Set()
        while (name && scan.classes.has(name) && !seen.has(name)) {
          seen.add(name)
          const c = scan.classes.get(name)
          chain.push(name)
          perClass.push(c)
          name = c.superName
        }
      }
      facts.set(id, {
        classes: [...new Set(chain)],
        sites: perClass.reduce((a, c) => a + c.sites, 0),
        reported: perClass.some((c) => c.reported),
        estimates: perClass.some((c) => c.estimates),
        perClass,
      })
    }
  })

  after(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })

  it('the scan sees the producers it is meant to find (the derivation is not vacuous)', () => {
    assert.ok(scan.classes.size > 50, `scanned ${scan.classes.size} classes`)
    assert.deepEqual(scan.duplicates, [], `class names declared twice in src/ make the chain ambiguous: ${scan.duplicates}`)
    const ids = new Set(facts.keys())
    for (const id of ['claude-sdk', 'claude-cli', 'claude-byok', 'docker-sdk', 'docker-byok', 'codex', 'codex-appserver', 'gemini']) {
      assert.ok(ids.has(id), `roster is missing "${id}": the registry did not load`)
    }
    for (const id of registry.DOCKER_PROVIDER_IDS) {
      assert.ok(ids.has(id), `DOCKER_PROVIDER_IDS lists "${id}" but providers.js has no registerProvider('${id}', <Class>) call site`)
    }
    const producers = [...facts].filter(([, f]) => f.sites > 0).map(([id]) => id)
    assert.ok(producers.includes('claude-sdk') && producers.includes('claude-byok'), `producers found: ${producers}`)
    assert.ok(facts.get('claude-sdk').reported, 'claude-sdk must read total_cost_usd')
    assert.ok(facts.get('claude-byok').estimates, 'claude-byok must call computePromptCostUsd')
  })

  it('every cost-free spread helper is declared in its file and that file never mentions cost', () => {
    for (const [name, file] of COST_FREE_SPREAD_HELPERS) {
      const text = readFileSync(join(SRC, file), 'utf8')
      assert.ok(new RegExp(`function\\s+${name}\\b`).test(text), `${name} is not declared in ${file}`)
      assert.ok(!/cost/i.test(text), `${file} mentions cost: ${name} can no longer be assumed cost-free`)
    }
  })

  it('every session chain resolves (no mixin superclass, no chain ending at an undeclared name)', () => {
    assert.deepEqual(scan.chainProblems, [], scan.chainProblems.join('\n'))
  })

  it('no finite cost is built outside a class in a session file, where no provider chain could account for it', () => {
    assert.deepEqual(scan.strays, [], 'finite-cost site outside any class')
  })

  it('every provider that can emit a finite cost is classified, and consistently with PROVIDER_REPORTED', () => {
    const problems = []
    for (const [id, f] of facts) {
      if (f.sites === 0) continue
      for (const c of f.perClass.filter((x) => x.sites > 0)) {
        if (!c.reported && !c.estimates) {
          problems.push(`${id}: ${c.name} (${c.file}) emits a finite cost that is neither read from total_cost_usd nor computed by computePromptCostUsd: ${c.siteDescs[0]}`)
        }
      }
      if (f.reported && f.estimates) {
        problems.push(`${id}: chain ${f.classes.join(' > ')} is both reported and estimated, so one label would be wrong for part of it`)
      } else if (f.reported && !reported.has(id)) {
        problems.push(`${id}: reports total_cost_usd but is not in store-core PROVIDER_REPORTED (it would be labelled "estimated")`)
      } else if (f.estimates && reported.has(id)) {
        problems.push(`${id}: estimates via computePromptCostUsd but is in store-core PROVIDER_REPORTED (it would be labelled "reported")`)
      }
    }
    assert.deepEqual(problems, [], `unclassified or misclassified cost producers:\n${problems.join('\n')}`)
  })

  it('every PROVIDER_REPORTED id is a registered provider that does emit a reported cost (no stale entry)', () => {
    const problems = []
    for (const id of reported) {
      const f = facts.get(id)
      if (!f) problems.push(`${id}: in PROVIDER_REPORTED but not a registered provider`)
      else if (f.sites === 0 || !f.reported) problems.push(`${id}: in PROVIDER_REPORTED but its session classes do not forward total_cost_usd`)
    }
    assert.deepEqual(problems, [], problems.join('\n'))
  })

  it('every class that can emit a finite cost belongs to some registered provider chain', () => {
    const covered = new Set([...facts.values()].flatMap((f) => f.classes))
    const orphans = [...scan.classes.values()].filter((c) => c.session && c.sites > 0 && !covered.has(c.name)).map((c) => `${c.name} (${c.file})`)
    assert.deepEqual(orphans, [], `cost-emitting classes no registered provider reaches (register it, or classify it here): ${orphans}`)
  })
})
