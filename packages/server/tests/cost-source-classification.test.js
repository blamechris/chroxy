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
 * What is ENFORCED (and only this). Classification is PER CLASS: one reported site makes a class
 * `reported`, so a second, different cost path inside an already-classified class is not judged
 * separately. Inside a SESSION class (chain reaches
 * BaseSession; SessionManager, RunLedger and budget code handle `costUsd` but are
 * not providers) a "finite-cost site" is any of
 *   (a) an EMIT whose payload is not provably cost-free. Emit shapes read: `<x>.emit(ev, P)`,
 *       `<x>['emit'](ev, P)`, bare `emit(ev, P)`, `.emit.call(t, ev, P)`, `.emit.apply(t, [ev, P])`.
 *       The event is `result` or unreadable (anything but a string literal, or a const bound to
 *       one) for every shape except a literal non-result name. FAIL CLOSED: `.apply` with a
 *       non-literal array, `.emit` used as a value (alias, bind, callback), and `emit` renamed or
 *       destructured from the session are sites. Forwarders are followed generically: any
 *       function / method / const-bound arrow whose parameter flows into such an emit (through
 *       other forwarders, to a fixpoint; a `...rest` forwarded into `super.emit` counts) is
 *       checked at every call BY NAME or BY LITERAL MEMBER KEY (`f(x)`, `this.f(x)`, `a.b.f(x)`,
 *       `this['f'](x)`, an IIFE or a conditional of arrows), with the argument at the forwarded
 *       index. A forwarder with no call
 *       site found, or used as a value (callback, `.call`), is a site. P is cost-free only when
 *       it is an ObjectExpression with no non-literal computed key, whose `cost`/`costUsd` is the
 *       literal null (or absent), and whose spreads are themselves cost-free object literals
 *       (`...(c ? {a} : {})`, `...(c && {a})`) or a call of an allowlisted helper; or an
 *       Identifier that is a forwarding parameter of the enclosing function. Everything else
 *       (a call such as JSON.parse(..), a spread of a variable, a local variable) is a site.
 *       An emit capability passed to `new SkillsManager`, `new ThinkingStreams` or
 *       `maybeRatchetContextWindow` is accepted only because those helper files are verified
 *       below: no mention of cost, and every reference to the injected emit in the helper body is a
 *       literal non-result-event call, a parameter, or a store into an `emit` / `_emit` field
 *       (`.call` / `.apply` / `.bind`, aliases and renamed fields fail);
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
 * Also read (#9472): a call through a computed NON-literal key (`this[k](..)`, `this[d.k](..)`,
 * `this['fi' + 'n'](d)`) is a site unless its event is a literal non-result name or every argument is a
 * literal / provably cost-free; a forwarder called without a defaulted payload argument is checked against
 * the DEFAULT (cost-free only when the default itself is); and only the exact pass-through shapes
 * `(...a) => x.emit(...a)`, `(ev, d) => x.emit(ev, d)` and `x.emit.bind(x)` are exempt inside an allowlisted
 * helper's arguments. A literal non-result first argument of a computed-key call is trusted only while no
 * forwarder with a built-in event could be its target (else the arguments at that forwarder's payload indexes
 * must be cost-free). A computed key on `this` inside an emit-capability helper fails the helper verifier.
 * ACCEPTED ESCAPES (pinned by negative controls in the synthetic block; a future tightening should flip them):
 *   - a computed-key call is judged by its arguments alone, so a forwarder reached only that way fails closed
 *     as "no call site found";
 *   - a ONE-argument computed-key call on a receiver other than `this`: `log[level](msg)`, `this.x[k](d)`,
 *     `const self = this; self[k](d)` (an alias of `this` is not tracked);
 *   - a value use of a computed key: `const e = this[k]; e('result', d)`. A literal `const e = this.emit` IS
 *     flagged, but flagging every `this[k]` READ would hit ordinary property reads (maps, handler tables);
 *   - an `{ emit: (ev, d) => this.emit(ev, d) }` object held in a variable and handed to a helper afterwards:
 *     the function is not lexically a helper argument, and its payload is a forwarding parameter. The scanner
 *     before #9472 missed it as well (see the control test).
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
// Helpers handed an injected emit callback (`new SkillsManager({ emit })`, `new ThinkingStreams(emit)`,
// `maybeRatchetContextWindow(.., session.emit.bind(session))`). An emit capability passed as an
// argument to one of these is not a payload path the scanner can follow, so it is accepted ONLY
// because the helper's file is verified below: it never mentions cost and every emit call in it has
// a literal, non-'result' event. name -> declaring file.
const EMIT_CAPABILITY_HELPERS = new Map([
  ['SkillsManager', 'skills-manager.js'],
  ['ThinkingStreams', 'thinking-stream.js'],
  ['maybeRatchetContextWindow', join('utils', 'context-window-learn.js')],
])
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

function readsTotalCostUsd(node) {
  let hit = false
  walk(node, (c) => {
    if (c.type === 'Identifier' && c.name === 'total_cost_usd') hit = true
    if (c.type === 'MemberExpression' && !c.computed && c.property.name === 'total_cost_usd') hit = true
  })
  return hit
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

const isFn = (a) => a.type === 'ArrowFunctionExpression' || a.type === 'FunctionExpression' || a.type === 'FunctionDeclaration'
const isHelperCall = (a) => (a.type === 'CallExpression' || a.type === 'NewExpression') && a.callee.type === 'Identifier' && EMIT_CAPABILITY_HELPERS.has(a.callee.name)
// True when `node` (whose ancestors are `anc`) is handed to an allowlisted emit-capability helper: as one of
// its arguments, or as the value of a plain property of an object-literal argument (`new X({ emit: node })`).
function handedToHelper(anc, node) {
  let parent = anc[anc.length - 1]
  let child = node
  if (parent?.type === 'Property' && !parent.computed && parent.value === child) {
    if (anc[anc.length - 2]?.type !== 'ObjectExpression') return false
    child = anc[anc.length - 2]
    parent = anc[anc.length - 3]
  }
  return !!parent && isHelperCall(parent) && parent.arguments.includes(child)
}
const sameRef = (a, b) => (a.type === 'ThisExpression' && b.type === 'ThisExpression') || (a.type === 'Identifier' && b.type === 'Identifier' && a.name === b.name)
const isMemberNamed = (c, name) => c.type === 'MemberExpression' && !c.computed && c.property.name === name
/**
 * The emit call of a function that is EXACTLY a capability pass-through, else null:
 *   (...a) => <x>.emit(...a)      (ev, d) => <x>.emit(ev, d)
 * (an expression body, or a block holding that one call as an expression / return statement).
 */
function passThroughCall(f) {
  if (!f || f.type === 'FunctionDeclaration' || f.async || f.generator) return null
  let call = f.body
  if (call.type === 'BlockStatement') {
    const only = call.body.length === 1 ? call.body[0] : null
    call = only?.type === 'ExpressionStatement' ? only.expression : only?.type === 'ReturnStatement' ? only.argument : null
  }
  if (!call || call.type !== 'CallExpression' || !isMemberNamed(call.callee, 'emit') || f.params.length === 0) return null
  const ps = f.params
  if (ps.length === 1 && ps[0].type === 'RestElement' && ps[0].argument.type === 'Identifier') {
    const a = call.arguments
    return a.length === 1 && a[0].type === 'SpreadElement' && a[0].argument.type === 'Identifier' && a[0].argument.name === ps[0].argument.name ? call : null
  }
  if (!ps.every((p) => p.type === 'Identifier') || call.arguments.length !== ps.length) return null
  return call.arguments.every((a, i) => a.type === 'Identifier' && a.name === ps[i].name) ? call : null
}
const nearestFn = (anc) => [...anc].reverse().find(isFn)
/**
 * True when call `n` is the body of a pass-through function handed to an allowlisted helper. This is the ONLY
 * emit/forwarder-call exemption: any other emit inside a helper's arguments is checked like any other.
 */
function exemptCall(anc, n) {
  const f = nearestFn(anc)
  return !!f && n.type === 'CallExpression' && passThroughCall(f) === n && handedToHelper(anc.slice(0, anc.lastIndexOf(f)), f)
}
/**
 * True when `n` is `<x>.emit` in `<x>.emit.bind(<x>)` and that bind call is handed to an allowlisted helper.
 * It accepts ANY `<x>` bound to itself: handing a helper `x`'s own emit is handing it the capability itself, and
 * the helper is verified to use it only for literal non-result events, so no receiver can make that harmful.
 */
function exemptBind(anc, n) {
  const parent = anc[anc.length - 1]
  const grand = anc[anc.length - 2]
  if (!(parent?.type === 'MemberExpression' && parent.object === n && isMemberNamed(parent, 'bind') && grand?.type === 'CallExpression' && grand.callee === parent)) return false
  return isMemberNamed(n, 'emit') && grand.arguments.length === 1 && sameRef(n.object, grand.arguments[0]) && handedToHelper(anc.slice(0, -2), grand)
}
// The expression that actually reaches parameter `i` of function `f` at call `n`: the argument, else the
// parameter's default, else undefined (nothing reaches it).
const effectiveArg = (n, f, i) => n.arguments[i] ?? (f.params[i]?.type === 'AssignmentPattern' ? f.params[i].right : undefined)
const isStr = (a, v) => a && a.type === 'Literal' && typeof a.value === 'string' && (v === undefined || a.value === v)

/** `<x>[<expr>](..)` where <expr> is not a string literal: the callee's name is unknown. */
const isComputedKeyCall = (n) => n.type === 'CallExpression' && n.callee.type === 'MemberExpression' && n.callee.computed && !isStr(n.callee.property)

/**
 * A call that emits an event, in any readable spelling:
 *   <x>.emit(ev, P)   <x>['emit'](ev, P)   emit(ev, P)
 *   <x>.emit.call(t, ev, P)   emit.call(t, ev, P)   <x>.emit.apply(t, [ev, P])
 * Returns { event, payload } (AST nodes, either may be undefined), or null. For
 * `.apply` the argument array is read when it is an array literal, else both are
 * left undefined (unreadable: the caller fails closed).
 */
function emitCall(n) {
  if (n.type !== 'CallExpression') return null
  const isEmitRef = (c) =>
    (c.type === 'Identifier' && c.name === 'emit') ||
    (c.type === 'MemberExpression' && (c.computed ? isStr(c.property, 'emit') : c.property.name === 'emit'))
  const c = n.callee
  if (isEmitRef(c)) return { event: n.arguments[0], payload: n.arguments[1], unreadable: n.arguments.some((a) => a.type === 'SpreadElement') }
  if (c.type === 'MemberExpression' && !c.computed && isEmitRef(c.object)) {
    if (c.property.name === 'call') return { event: n.arguments[1], payload: n.arguments[2], unreadable: false }
    if (c.property.name === 'apply') {
      const arr = n.arguments[1]
      if (arr && arr.type === 'ArrayExpression' && arr.elements.every((e) => e && e.type !== 'SpreadElement')) return { event: arr.elements[0], payload: arr.elements[1], unreadable: false }
      return { event: undefined, payload: undefined, unreadable: true }
    }
  }
  return null
}

/**
 * Analyse sources: [{ file, text }]. Pure (no fs), so the scanner can be proven on
 * synthetic input. Returns classes by name (with `session`, `sites`, `siteDescs`,
 * `reported`, `estimates`), duplicates, strays (finite-cost sites outside any class,
 * in files that declare a session class) and chain problems. See the header for the
 * rules; they fail closed on any shape this function cannot read.
 */
export function analyzeSources(sources) {
  const classes = new Map()
  const duplicates = []
  const rawStrays = []
  // Factory aliases are keyed by variable name across ALL files (not scoped): a name clash
  // can only make a chain resolve to the wrong class or fail, never silently pass.
  const aliases = new Map()
  const chainProblems = []
  const parsed = []
  for (const { file, text } of sources) {
    let ast
    try {
      ast = parse(text, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true, locations: true })
    } catch (err) {
      throw new Error(`cost-source-classification: cannot parse ${file}: ${err.message}`)
    }
    const nodes = []
    const local = new Map()
    const constStrings = new Map() // `const ev = 'result'`: name -> value, or null when ambiguous
    walk(ast, (n, anc) => {
      nodes.push({ n, anc })
      if (n.type === 'VariableDeclarator' && n.id.type === 'Identifier') {
        if (n.init?.type === 'CallExpression' && n.init.callee.type === 'Identifier') aliases.set(n.id.name, n.init.callee.name)
        // Only `const` counts: a `let` can be reassigned to anything after its first value.
        const isConst = anc[anc.length - 1]?.type === 'VariableDeclaration' && anc[anc.length - 1].kind === 'const'
        if (isConst && isStr(n.init)) constStrings.set(n.id.name, constStrings.has(n.id.name) ? null : n.init.value)
        else constStrings.set(n.id.name, null)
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
    parsed.push({ file, nodes, local, constStrings })
  }

  // ---- forwarders: functions whose parameter flows into a result emit (fixpoint) ----
  const fnInfo = new Map() // function node -> { name, params, payloadIdx:Set, eventIdx, calls }
  const byName = new Map() // name -> [function node]
  const fnNameOf = (n, parent) => {
    if (n.type === 'FunctionDeclaration' && n.id) return n.id.name
    if (!parent) return null
    if (parent.type === 'VariableDeclarator' && parent.id.type === 'Identifier') return parent.id.name
    if ((parent.type === 'MethodDefinition' || parent.type === 'Property') && !parent.computed) return parent.key.name ?? parent.key.value
    if (parent.type === 'AssignmentExpression' && parent.left.type === 'MemberExpression' && !parent.left.computed) return parent.left.property.name
    return null
  }
  for (const { nodes } of parsed) {
    for (const { n, anc } of nodes) {
      if (!isFn(n)) continue
      const name = fnNameOf(n, anc[anc.length - 1])
      const params = (n.params ?? []).map((p) => (p.type === 'Identifier' ? p.name : p.type === 'AssignmentPattern' && p.left.type === 'Identifier' ? p.left.name : p.type === 'RestElement' && p.argument.type === 'Identifier' ? p.argument.name : null))
      fnInfo.set(n, { node: n, anc, name, params, payloadIdx: new Set(), eventIdx: null, calls: 0 })
      if (name) byName.set(name, [...(byName.get(name) ?? []), n])
    }
  }
  // Which function node(s) a call invokes.
  const targetsOf = (n) => {
    const c = n.callee
    const out = []
    const fromExpr = (e) => {
      if (isFn(e)) out.push(e)
      else if (e.type === 'ConditionalExpression') { fromExpr(e.consequent); fromExpr(e.alternate) }
      else if (e.type === 'Identifier') out.push(...(byName.get(e.name) ?? []))
      else if (e.type === 'MemberExpression' && !e.computed) out.push(...(byName.get(e.property.name) ?? []))
      else if (e.type === 'MemberExpression' && isStr(e.property)) out.push(...(byName.get(e.property.value) ?? []))
    }
    // `super.x(...)` runs the parent's implementation (EventEmitter's emit for BaseSession): not a local function.
    if (!(c.type === 'MemberExpression' && c.object.type === 'Super')) fromExpr(c)
    return out
  }
  // `emit(event, ...rest)` forwarding its own rest parameter: the payload is rest's first element, i.e. the
  // function's parameter at the rest index (so an override like BaseSession.emit is a forwarder, not a hole).
  const restForward = (sink, n, fn) => {
    const fi = fn ? fnInfo.get(fn) : null
    const sp = n.arguments[1]
    if (!fi || n.arguments.length !== 2 || !sp || sp.type !== 'SpreadElement' || sp.argument.type !== 'Identifier') return -1
    const r = fi.params.indexOf(sp.argument.name)
    return r >= 0 && fn.params[r]?.type === 'RestElement' ? r : -1
  }
  // The event of an emit sink: 'result' | 'other' | { param: fn, idx } | 'unreadable'
  const eventKind = (ev, fn, constStrings) => {
    if (!ev) return 'unreadable'
    let v = isStr(ev) ? ev.value : undefined
    if (v === undefined && ev.type === 'Identifier' && constStrings.get(ev.name)) v = constStrings.get(ev.name)
    if (v !== undefined) return v === 'result' ? 'result' : 'other'
    if (ev.type === 'Identifier' && fn) {
      const i = fnInfo.get(fn)?.params.indexOf(ev.name)
      if (i >= 0) return { idx: i }
    }
    return 'unreadable'
  }
  for (let changed = true; changed;) {
    changed = false
    for (const { constStrings, nodes } of parsed) {
      for (const { n, anc } of nodes) {
        if (n.type !== 'CallExpression') continue
        const fn = nearestFn(anc)
        const info = fn ? fnInfo.get(fn) : null
        if (!info) continue
        const mark = (arg) => {
          if (arg?.type === 'Identifier') {
            const i = info.params.indexOf(arg.name)
            if (i >= 0 && !info.payloadIdx.has(i)) { info.payloadIdx.add(i); changed = true }
          }
        }
        const sink = emitCall(n)
        if (sink) {
          const k = eventKind(sink.event, fn, constStrings)
          if (k !== 'other') {
            mark(sink.payload)
            const r = restForward(sink, n, fn)
            if (r >= 0 && !info.payloadIdx.has(r)) { info.payloadIdx.add(r); changed = true }
          }
          if (k && typeof k === 'object' && info.eventIdx !== k.idx) { info.eventIdx = k.idx; changed = true }
        }
        for (const t of targetsOf(n)) {
          const ti = fnInfo.get(t)
          if (!ti || t === fn) continue
          if (ti.eventIdx !== null && isStr(n.arguments[ti.eventIdx]) && !isStr(n.arguments[ti.eventIdx], 'result')) continue
          for (const i of ti.payloadIdx) mark(n.arguments[i])
        }
      }
    }
  }
  const forwarderNames = new Set()
  for (const i of fnInfo.values()) if (i.name && i.payloadIdx.size) forwarderNames.add(i.name)

  // ---- sites ----
  for (const { file, nodes, local, constStrings } of parsed) {
    for (const { n, anc } of nodes) {
      const owner = [...anc].reverse().find((a) => local.has(a))
      const info = owner ? local.get(owner) : null
      const site = (desc, reads, at = n) => {
        const d = `${file}:${at.loc.start.line} ${desc}`
        if (info) {
          info.sites += 1
          info.siteDescs.push(d)
          if (reads) info.reported = true
        } else {
          rawStrays.push({ file, desc: d })
        }
      }
      const fn = nearestFn(anc)
      const fi = fn ? fnInfo.get(fn) : null
      // What reaches parameter `i` of forwarder `f` at call `n` is judged here, in the CALLER's scope. An explicit
      // argument is the caller's own expression, so a forwarding parameter of the caller counts. A DEFAULT is an
      // expression of the forwarder's scope: a name in it is not the caller's parameter, so it gets no such credit
      // and must be provably cost-free on its own (an object literal that costFreeObject accepts, or a literal).
      const argPayloadOk = (n, f, i) => {
        if (n.arguments[i] !== undefined) return payloadOk(n.arguments[i])
        const prm = f.params[i]
        return prm?.type !== 'AssignmentPattern' || prm.right.type === 'Literal' || costFreeObject(prm.right)
      }
      const payloadOk = (p) => !p || costFreeObject(p) || (p.type === 'Identifier' && fi && fi.params.includes(p.name) && fi.payloadIdx.has(fi.params.indexOf(p.name)))
      if (info && n.type === 'CallExpression' && n.callee.type === 'Identifier' && n.callee.name === 'computePromptCostUsd') info.estimates = true

      if (n.type === 'CallExpression') {
        // (a1) emit sinks
        const sink = emitCall(n)
        if (sink) {
          const k = eventKind(sink.event, fn, constStrings)
          if (k !== 'other' && restForward(sink, n, fn) < 0 && (sink.unreadable || !payloadOk(sink.payload)) && !exemptCall(anc, n)) {
            site(`emit(${k === 'result' ? "'result'" : 'event not provably a non-result literal'}) with a payload not provably cost-free`, sink.payload && readsTotalCostUsd(sink.payload))
          }
        }
        // (a1b) a call through a computed NON-literal key (`this[k](..)`, `this[d.k](..)`, `this['em' + 'it'](..)`)
        // may be an emit or a forwarder (judged on `this[..]`, or with an event + payload; a one-argument call on another
        // receiver such as `log[level](msg)` is a logger-shaped call): unless its event is a literal non-result name, every argument must be a
        // literal or provably cost-free.
        // A literal non-result first argument clears the ARGUMENT check only; whatever the first argument is, the key may
        // name a forwarder with a BUILT-IN event (`(a, p) => this.emit('result', p)`) whose payload is not argument 0, so
        // every such forwarder's effective payload (the argument, else the parameter's default) must be cost-free.
        const hiddenForwarderOk = () => [...fnInfo.values()].every((f) => !f.payloadIdx.size || f.eventIdx !== null ||
          [...f.payloadIdx].every((i) => { const e = effectiveArg(n, f.node, i); return e === undefined || e.type === 'Literal' || argPayloadOk(n, f.node, i) }))
        if (isComputedKeyCall(n) && (n.callee.object.type === 'ThisExpression' || n.arguments.length >= 2) &&
            (n.arguments.some((a) => a.type === 'SpreadElement') || !hiddenForwarderOk() ||
              (!(isStr(n.arguments[0]) && !isStr(n.arguments[0], 'result')) && !n.arguments.every((a) => a.type === 'Literal' || payloadOk(a))))) {
          site('call through a computed non-literal key (could be an emit or a forwarder) with an argument not provably cost-free', n.arguments.some((a) => readsTotalCostUsd(a)))
        }
        // (a2) calls of forwarders
        for (const t of targetsOf(n)) {
          const ti = fnInfo.get(t)
          if (!ti || !ti.payloadIdx.size || t === fn) continue // t === fn: `super.emit` inside the override itself
          ti.calls += 1
          if (ti.eventIdx !== null && isStr(n.arguments[ti.eventIdx]) && !isStr(n.arguments[ti.eventIdx], 'result')) continue
          for (const i of ti.payloadIdx) {
            const arg = effectiveArg(n, ti.node, i)
            // A missing argument for a DEFAULTED parameter runs the default: effectiveArg yields it.
            const bad = n.arguments.some((a) => a.type === 'SpreadElement') || !argPayloadOk(n, ti.node, i)
            if (bad && !exemptCall(anc, n)) {
              site(`call of forwarder ${ti.name ?? '<anonymous>'}() with an argument not provably cost-free`, arg && readsTotalCostUsd(arg))
            }
          }
        }
      }
      // (a3) forwarder / emit referenced other than as a callee, destructured `emit`
      if (info || owner === undefined) {
        const parent = anc[anc.length - 1]
        const grand = anc[anc.length - 2]
        const calleeOfCall = (node) => parent?.type === 'CallExpression' && parent.callee === node
        const nameOf = n.type === 'Identifier' ? n.name : n.type === 'MemberExpression' && !n.computed ? n.property.name : null
        if (n.type === 'MemberExpression' && !n.computed && n.property.name === 'emit') {
          const okUse = calleeOfCall(n) || (parent?.type === 'MemberExpression' && parent.object === n && ['call', 'apply'].includes(parent.property.name) && grand?.type === 'CallExpression' && grand.callee === parent) ||
            (parent?.type === 'AssignmentExpression' && parent.left === n)
          if (!okUse && !exemptBind(anc, n)) site('`.emit` used as a value (alias, bind, callback): its calls cannot be read')
        }
        // `{ emit: alias }` renames the emitter, and `{ emit } = this` takes it from the session: either way a
        // later call is not a plain `emit(...)`. A plain `{ emit }` parameter (an option value) is fine: a
        // bare `emit(...)` call is itself a checked sink above.
        if (n.type === 'ObjectPattern') {
          for (const p of n.properties) {
            if (p.type !== 'Property' || p.computed || p.key.name !== 'emit') continue
            const renamed = p.value.type === 'Identifier' ? p.value.name !== 'emit' : p.value.type !== 'AssignmentPattern'
            const fromThis = parent?.type === 'VariableDeclarator' && parent.init && (parent.init.type === 'ThisExpression' || parent.init.type === 'MemberExpression')
            if (renamed || fromThis) site('`emit` renamed or destructured from the session: its calls cannot be read')
          }
        }
        if (n.type === 'MemberExpression' && !n.computed && forwarderNames.has(nameOf) && nameOf !== 'emit') {
          const okUse = calleeOfCall(n) || (parent?.type === 'AssignmentExpression' && parent.left === n)
          if (!okUse) site(`forwarder ${nameOf} used as a value (callback, .call/.apply, alias): its calls cannot be read`)
        }
        if (n.type === 'Identifier' && forwarderNames.has(n.name) && n.name !== 'emit') {
          const decl = parent && ((parent.type === 'FunctionDeclaration' && parent.id === n) || (parent.type === 'VariableDeclarator' && parent.id === n) ||
            (parent.type === 'FunctionExpression' && parent.id === n) || (parent.type === 'MemberExpression' && parent.property === n) ||
            ((parent.type === 'MethodDefinition' || parent.type === 'Property') && parent.key === n && !parent.computed) ||
            (parent.type === 'ImportSpecifier') || (parent.type === 'ExportSpecifier') || (parent.type === 'ExportNamedDeclaration') ||
            (parent.type === 'AssignmentPattern' && parent.left === n) || (isFn(parent) && parent.params.includes(n)))
          if (!decl && !calleeOfCall(n)) site(`forwarder ${n.name} used as a value (callback, alias): its calls cannot be read`)
        }
      }
      // (b) properties / computed keys
      if (n.type === 'Property' && isCostName(keyName(n)) && n.value && !isNullish(n.value) && anc[anc.length - 1]?.type === 'ObjectExpression') {
        site(`${keyName(n)} property`, readsTotalCostUsd(n.value))
      }
      // (c) assignments to .cost / .costUsd
      if (n.type === 'AssignmentExpression' && n.left.type === 'MemberExpression') {
        const l = n.left
        const name = l.computed ? (l.property.type === 'Literal' ? l.property.value : null) : l.property.name
        if (isCostName(name) && !isNullish(n.right)) site(`assignment to .${name}`, readsTotalCostUsd(n.right))
      }
    }
  }
  // A forwarder that nothing was seen to call: its payload is never checked anywhere.
  for (const i of fnInfo.values()) {
    if (!i.payloadIdx.size || i.calls > 0 || (passThroughCall(i.node) && handedToHelper(i.anc, i.node))) continue
    const ownerClass = [...classes.values()].find((c) => c.node.start <= i.node.start && i.node.end <= c.node.end && c.file === parsed.find((p) => p.nodes.some((x) => x.n === i.node))?.file)
    const d = `${ownerClass?.file ?? '?'}:${i.node.loc.start.line} forwarder ${i.name ?? '<anonymous>'}() has no call site found: its payload is never checked`
    if (ownerClass) { ownerClass.sites += 1; ownerClass.siteDescs.push(d) } else rawStrays.push({ file: ownerClass?.file ?? '?', desc: d })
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

/**
 * Verify an emit-capability helper's source (see EMIT_CAPABILITY_HELPERS). Pure, so it is proven on synthetic text.
 * Returns { problems, emits }. Every REFERENCE to the injected emit (an identifier or member named `emit` /
 * `_emit`) must be one of: a call with a literal non-result event; a parameter declaration; the target of a
 * store (`this._emit = ..`); the value stored into a field named `emit` / `_emit`; or `typeof emit`. Anything
 * else (`.call` / `.apply` / `.bind`, an alias, a callback, a renamed stored field) lets the capability reach
 * a call this verifier cannot read, so it is a problem.
 */
export function emitHelperProblems(text, file) {
  const ast = parse(text, { ecmaVersion: 'latest', sourceType: 'module', locations: true })
  const problems = []
  let emits = 0
  const isEmitName = (s) => s === 'emit' || s === '_emit'
  const memberName = (m) => (m.computed ? (isStr(m.property) ? m.property.value : null) : m.property.name)
  const isStoreField = (m) => m && m.type === 'MemberExpression' && isEmitName(memberName(m))
  walk(ast, (n, anc) => {
    const parent = anc[anc.length - 1]
    let ref = false
    if (n.type === 'Identifier' && isEmitName(n.name)) {
      const isMemberProp = parent?.type === 'MemberExpression' && parent.property === n && !parent.computed
      const isKey = (parent?.type === 'Property' || parent?.type === 'PropertyDefinition' || parent?.type === 'MethodDefinition') && parent.key === n && !parent.computed && !(parent.type === 'Property' && parent.shorthand && parent.value === n)
      ref = !isMemberProp && !isKey
    } else if (n.type === 'MemberExpression' && isEmitName(memberName(n))) {
      ref = true
    }
    if (n.type === 'Property' && parent?.type === 'ObjectPattern') {
      // keyName reads `emit`, 'emit' and ['emit'] alike; a computed non-literal key (null) could be any of them.
      const kn = keyName(n)
      const v = n.value.type === 'AssignmentPattern' ? n.value.left : n.value
      if (kn === null) problems.push(`${file}:${n.loc.start.line} a computed non-literal key in a destructuring pattern could rename the injected emit`)
      else if (isEmitName(kn) && !(v.type === 'Identifier' && v.name === kn)) problems.push(`${file}:${n.loc.start.line} the injected emit is destructured under another name`)
    }
    if (n.type === 'MemberExpression' && n.computed && n.object.type === 'ThisExpression' && !isStr(n.property)) {
      problems.push(`${file}:${n.loc.start.line} a computed non-literal key on this: the injected emit could be reached through it`)
    }
    if (!ref) return
    const at = `${file}:${n.loc.start.line}`
    if (parent?.type === 'CallExpression' && parent.callee === n) {
      emits += 1
      const ev = parent.arguments[0]
      if (!(isStr(ev) && !isStr(ev, 'result'))) problems.push(`${at} emits an event that is not a literal non-result name`)
      return
    }
    // A parameter declaration: `(emit)`, `(a, emit = x)`, `({ emit })` (a default's VALUE is a use, not a declaration).
    if (n.type === 'Identifier') {
      const inParams = anc.some((a, j) => isFn(a) && a.params.includes(anc[j + 1] ?? n))
      const inDefaultValue = anc.some((a, j) => a.type === 'AssignmentPattern' && (anc[j + 1] ?? n) === a.right)
      if (inParams && !inDefaultValue) return
    }
    if (parent?.type === 'AssignmentExpression' && parent.left === n && n.type === 'MemberExpression') return // `this._emit = ..`
    if (parent?.type === 'AssignmentExpression' && parent.right === n && isStoreField(parent.left)) return // `this._emit = emit`
    if (parent?.type === 'UnaryExpression' && parent.operator === 'typeof') return
    problems.push(`${at} the injected emit reaches something other than a literal-event call (alias, .call/.apply/.bind, callback or a renamed stored field)`)
  })
  return { problems, emits }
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
  const BASE = { file: 'base.js', text: 'export class BaseSession { emit(e, d) { return super.emit(e, d) }\n _emitResult(payload) { this.emit(\'result\', payload) }\n _done() { this._emitResult({ cost: null }) } }' }
  const session = (body, extra = []) =>
    analyzeSources([BASE, { file: 's.js', text: `import { mk } from './h.js'\nexport class S extends BaseSession {\n run(r, data) {\n${body}\n }\n}` }, ...extra])
  const sitesOf = (a) => a.classes.get('S').sites

  it('control: a cost:null payload with cost-free conditional spreads has no site', () => {
    const a = session("this.emit('result', { cost: null, duration: 1, ...(r ? { stopRequested: true } : {}), ...(r && { x: 1 }) })")
    assert.equal(sitesOf(a), 0, a.classes.get('S').siteDescs.join('\n'))
    assert.deepEqual(unclassifiedProducers(a.classes), [])
  })
  it('control: an absent cost, a parameter forwarder and a conditional callee are cost-free', () => {
    const a = session("const emitTurnEvent = (ev, p) => this.emit(ev, p)\nthis.emit('result', { duration: 1 })\nconst f = (p) => this._emitResult(p)\nf({ cost: null })\n;(r ? (p) => emitTurnEvent('result', p) : (p) => this._emitResult(p))({ cost: null })")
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
  it('ESCAPE 1: a const-bound forwarder given a payload with a computed non-literal key', () => {
    const a = session("const fin = (p) => this.emit('result', p)\nfin({ cost: null, ['co' + 'st']: 5 })")
    assert.ok(sitesOf(a) > 0, 'forwarder call with a computed key escaped')
  })
  it('ESCAPE 2: a forwarder given an opaque call (JSON.parse) as payload', () => {
    const a = session("const fin = (p) => this.emit('result', p)\nfin(JSON.parse('{}'))")
    assert.ok(sitesOf(a) > 0, 'forwarder call with an opaque payload escaped')
  })
  it('ESCAPE 3: a forwarder given a payload that spreads a variable', () => {
    const a = session("const fin = (p) => this.emit('result', p)\nfin({ ...data })")
    assert.ok(sitesOf(a) > 0, 'forwarder call with a spread payload escaped')
  })
  it('ESCAPE 4: the event held in a const, and the payload a local', () => {
    const a = session("const ev = 'result'\nconst d = { cost: 5 }\nthis.emit(ev, d)")
    assert.ok(sitesOf(a) > 0, 'event held in a const escaped')
  })
  it('ESCAPE 4b: an unreadable event name makes the payload subject to the check; a literal non-result event does not', () => {
    assert.ok(sitesOf(session("this.emit(data.name, { cost: 5 })")) > 0, 'dynamic event name escaped')
    assert.ok(sitesOf(session("this.emit(data.name, JSON.parse('{}'))")) > 0, 'dynamic event name with an opaque payload escaped')
    assert.ok(sitesOf(session("let ev = 'stream_delta'\nev = 'result'\nthis.emit(ev, JSON.parse('{}'))")) > 0, 'a reassigned let event escaped')
    assert.equal(sitesOf(session("this.emit('stream_delta', { cost: 5, x: 1 })")), 1, 'a literal non-result event with a finite cost property is still a cost property')
    assert.equal(sitesOf(session("this.emit('stream_delta', { x: 1 })")), 0)
  })
  it('ESCAPE 5: emit.call and emit.apply forms', () => {
    assert.ok(sitesOf(session("const d = { cost: 5 }\nthis.emit.call(this, 'result', d)")) > 0, '.call escaped')
    assert.ok(sitesOf(session("const d = { cost: 5 }\nthis.emit.apply(this, ['result', d])")) > 0, '.apply with an array escaped')
    assert.ok(sitesOf(session("this.emit.apply(this, args)")) > 0, '.apply with an opaque array escaped')
    assert.equal(sitesOf(session("this.emit.call(this, 'result', { cost: null })")), 0)
  })
  it('ESCAPE 6: emit destructured from this, then called with .call', () => {
    const a = session("const { emit } = this\nconst d = { cost: 5 }\nemit.call(this, 'result', d)")
    assert.ok(sitesOf(a) > 0, 'destructured emit escaped')
    assert.ok(sitesOf(session("const { emit: e } = this\ne('result', JSON.parse('{}'))")) > 0, 'renamed destructured emit escaped')
    // Each destructure clause on its own (the two above are each also caught by the sink or the other clause).
    assert.ok(sitesOf(session("const { emit } = this\nfoo(emit)")) > 0, 'an un-renamed emit destructured from this escaped')
    assert.ok(sitesOf(session("const { emit: e } = opts\nfoo(e)")) > 0, 'a renamed emit destructured from a non-session escaped')
    assert.ok(sitesOf(session("const { emit: e } = this\nfoo(e)")) > 0, 'a renamed emit destructured from this escaped')
    assert.ok(sitesOf(session("const e = this.emit\ne('result', d)")) > 0, 'aliased emit escaped')
    assert.ok(sitesOf(session("const e = this.emit.bind(this)\ne('result', d)")) > 0, 'bound emit escaped')
  })
  it('with no `emit` override in the base, the sink alone catches an unreadable event or a reassigned let', () => {
    const bare = (body) => analyzeSources([{ file: 'base.js', text: 'export class BaseSession {}' }, { file: 's.js', text: `export class S extends BaseSession {\n run(data) {\n${body}\n }\n}` }]).classes.get('S').sites
    assert.ok(bare("this.emit(data.name, JSON.parse('{}'))") > 0, 'unreadable event with an opaque payload escaped the sink')
    assert.ok(bare("let ev = 'stream_delta'\nev = 'result'\nthis.emit(ev, JSON.parse('{}'))") > 0, 'reassigned let event escaped the sink')
    assert.equal(bare("const ev = 'stream_delta'\nthis.emit(ev, JSON.parse('{}'))"), 0, 'a const non-result event is readable')
  })
  it('a plain `{ emit }` option parameter is not an alias', () => {
    assert.equal(sitesOf(session("const f = ({ emit = true } = {}) => (emit ? 1 : 0)")), 0)
  })
  it('forwarders are followed through other forwarders to every call, by any receiver', () => {
    const a = session("const inner = (p) => this.emit('result', p)\nconst outer = (q) => inner(q)\nouter({ cost: null })\nthis._host.outer({ cost: 5 })")
    assert.ok(sitesOf(a) > 0, 'two-level forwarder with a finite payload escaped')
    const ok = session("const inner = (p) => this.emit('result', p)\nconst outer = (q) => inner(q)\nouter({ cost: null })\nthis._host.outer({ cost: null })")
    assert.equal(sitesOf(ok), 0, ok.classes.get('S').siteDescs.join('\n'))
  })
  it('a forwarder with no call site, or used as a value, is a site', () => {
    assert.ok(sitesOf(session("const lonely = (p) => this.emit('result', p)")) > 0, 'forwarder with no call site escaped')
    assert.ok(sitesOf(session("const fin = (p) => this.emit('result', p)\nfin({ cost: null })\n[d].forEach(fin)")) > 0, 'forwarder passed as a callback escaped')
    assert.ok(sitesOf(session("this._emitResult.call(this, d)")) > 0, 'forwarder .call escaped')
  })
  it('an emit capability handed to an unknown helper is a site; to a verified helper it is not', () => {
    assert.ok(sitesOf(session("new Other({ emit: (...a) => this.emit(...a) })")) > 0, 'unknown helper accepted an emit capability')
    assert.equal(sitesOf(session("new SkillsManager({ emit: (...a) => this.emit(...a) })")), 0)
    assert.equal(sitesOf(session("new ThinkingStreams((ev, dd) => this.emit(ev, dd), 1)")), 0)
    assert.equal(sitesOf(session("maybeRatchetContextWindow('x', 'm', 1, this.emit.bind(this))")), 0)
  })
  it('SHAPE 1: a computed member call with a non-literal key is an emit candidate that must be proven cost-free', () => {
    assert.ok(sitesOf(session("const k = 'emit'\nthis[k]('result', data)")) > 0, 'a const-key computed emit escaped')
    assert.ok(sitesOf(session("this[data.k]('result', data)")) > 0, 'a data-key computed emit escaped')
    assert.ok(sitesOf(session("this['em' + 'it']('result', JSON.parse('{}'))")) > 0, 'a concatenated-key computed emit escaped')
    assert.ok(sitesOf(session("const fin = (p) => this.emit('result', p)\nfin({ cost: null })\nthis['fi' + 'n'](data)")) > 0, 'a forwarder called through a computed key escaped')
    assert.ok(sitesOf(session("this[data.k](...args)")) > 0, 'a spread through a computed key escaped')
    // controls: provably cost-free, or a literal non-result event, or a literal key that names something else
    assert.equal(sitesOf(session("const k = 'emit'\nthis[k]('result', { cost: null })")), 0)
    assert.equal(sitesOf(session("this[data.k]('stream_delta', data)")), 0)
    assert.equal(sitesOf(session("this['other'](data)")), 0)
    assert.equal(sitesOf(session("log[level](`x ${data}`)")), 0, 'a one-argument call on another receiver is logger-shaped')
    // a literal non-result event does not clear the call when the key can reach a forwarder whose event is built in
    assert.ok(sitesOf(session("const fin = (a, p) => this.emit('result', p)\nfin(1, { cost: null })\nthis['fi' + 'n']('x', data)")) > 0, 'a literal first argument hid a built-in-event forwarder payload')
    assert.equal(sitesOf(session("const fin = (a, p) => this.emit('result', p)\nfin(1, { cost: null })\nthis['fi' + 'n']('x', { cost: null })")), 0, 'a cost-free payload at the forwarder index is fine')
    // a MISSING payload argument runs the parameter's default, which must be cost-free (same rule as a direct call)
    assert.ok(sitesOf(session("const fin = (a, p = data) => this.emit('result', p)\nfin(1, { cost: null })\nthis['fi' + 'n']('x')")) > 0, 'a missing argument hid a non-cost-free default (arrow forwarder)')
    assert.ok(sitesOf(session("const o = { fin(a, p = data) { this.emit('result', p) } }\no.fin(1, { cost: null })\nthis['f' + 'in']('x')")) > 0, 'a missing argument hid a non-cost-free default (method forwarder)')
    assert.equal(sitesOf(session("const fin = (a, p = { cost: null }) => this.emit('result', p)\nfin(1, { cost: null })\nthis['fi' + 'n']('x')")), 0, 'a cost-free default is fine')
    const cls = analyzeSources([BASE, { file: 's.js', text: "export class S extends BaseSession {\n fin(a, p = data) { this.emit('result', p) }\n run() { this.fin(1, { cost: null }); this['f' + 'in']('x') }\n}" }])
    assert.ok(cls.classes.get('S').sites > 0, 'a class-method forwarder with a non-cost-free default escaped a computed-key call')
  })
  it('SCOPE: a forwarder default is judged on its own, never as a forwarded parameter of the CALLER', () => {
    // `data` in `p = data` is the forwarder's own scope; the caller happens to have a forwarded parameter named `data`
    assert.ok(sitesOf(session("const fin = (a, p = data) => this.emit('result', p)\nfin(1, { cost: null })\nconst fwd = (data) => { this.emit('result', data); this['fi' + 'n']('x') }\nfwd({ cost: null })")) > 0, 'a default borrowed the caller\'s forwarded parameter (computed-key call)')
    assert.ok(sitesOf(session("const fin = (a, p = data) => this.emit('result', p)\nfin(1, { cost: null })\nconst fwd = (data) => { this.emit('result', data); fin(1) }\nfwd({ cost: null })")) > 0, 'a default borrowed the caller\'s forwarded parameter (direct call)')
    assert.equal(sitesOf(session("const fin = (a, p = { cost: null }) => this.emit('result', p)\nfin(1, { cost: null })\nconst fwd = (data) => { this.emit('result', data); this['fi' + 'n']('x'); fin(1) }\nfwd({ cost: null })")), 0, 'a cost-free default is fine from inside a forwarder')
  })
  it('accepted escapes of the computed-key rule (see header): a future tightening should flip these on purpose', () => {
    const msg = 'accepted escape, see header: a future tightening should flip this'
    assert.equal(sitesOf(session("const self = this\nself[k](data)")), 0, msg)
    assert.equal(sitesOf(session("this.x[k](data)")), 0, msg)
    assert.equal(sitesOf(session("const e = this[k]\ne('result', data)")), 0, msg)
    assert.equal(sitesOf(session("const o = { emit: (ev, d) => this.emit(ev, d) }\nnew SkillsManager(o)")), 0, msg)
  })
  it('SHAPE 2: a forwarder called without its defaulted payload argument is a site unless the default is cost-free', () => {
    assert.ok(sitesOf(session("const fin = (p = data) => this.emit('result', p)\nfin()")) > 0, 'a defaulted payload parameter escaped')
    assert.ok(sitesOf(session("const fin = (ev, p = JSON.parse('{}')) => this.emit(ev, p)\nfin('result')")) > 0, 'an opaque default escaped')
    assert.equal(sitesOf(session("const fin = (p = { cost: null }) => this.emit('result', p)\nfin()")), 0, 'a cost-free default is fine')
    assert.equal(sitesOf(session("const fin = (p = data) => this.emit('result', p)\nfin({ cost: null })")), 0, 'an explicit cost-free argument overrides the default')
  })
  it('SHAPE 3: only the exact capability pass-through shapes are exempt inside an allowlisted helper\'s arguments', () => {
    assert.ok(sitesOf(session("new SkillsManager({ emit: (...a) => this.emit('result', data) })")) > 0, 'a result emit in the callback escaped')
    assert.ok(sitesOf(session("new SkillsManager({ emit: (ev, d) => this.emit(ev, data) })")) > 0, 'a callback that swaps its payload escaped')
    assert.ok(sitesOf(session("new ThinkingStreams((ev, d) => { this.emit(ev, d); this.emit('result', data) }, 1)")) > 0, 'a second emit in a block body escaped')
    assert.ok(sitesOf(session("new SkillsManager({ emit: (...a) => this.emit(...a), other: this.emit('result', data) })")) > 0, 'a sibling emit in the options escaped')
    assert.ok(sitesOf(session("maybeRatchetContextWindow('x', 'm', 1, this.emit.bind(other))")) > 0, 'a bind to another receiver escaped')
    assert.ok(sitesOf(session("maybeRatchetContextWindow('x', 'm', 1, this.emit)")) > 0, 'a bare emit reference escaped')
    // controls: the three pass-through shapes stay cost-free
    assert.equal(sitesOf(session("new SkillsManager({ emit: (...a) => this.emit(...a) })")), 0)
    assert.equal(sitesOf(session("new SkillsManager({ emit: (ev, d) => this.emit(ev, d) })")), 0)
    assert.equal(sitesOf(session("new ThinkingStreams((ev, dd) => this.emit(ev, dd), 1)")), 0)
    assert.equal(sitesOf(session("maybeRatchetContextWindow('x', 'm', 1, this.emit.bind(this))")), 0)
    assert.equal(sitesOf(session("maybeRatchetContextWindow('x', 'm', 1, session.emit.bind(session))")), 0)
  })
  it('SHAPE 4: the emit-capability helper verifier follows the injected emit through every spelling', () => {
    const helper = (body) => emitHelperProblems(`export class H {\n  constructor({ emit }) {\n    if (typeof emit !== 'function') throw new TypeError('x')\n    this._emit = emit\n  }\n  go(x) {\n${body}\n  }\n}`, 'h.js')
    const ok = helper("this._emit('stream_delta', x)")
    assert.deepEqual(ok.problems, [], ok.problems.join('\n'))
    assert.equal(ok.emits, 1)
    assert.ok(helper("this._emit('result', x)").problems.length > 0, 'a literal result event escaped')
    for (const body of [
      "this._emit.call(null, 'result', x)",
      "this._emit.apply(null, ['result', x])",
      "this._emit.bind(this)('result', x)",
      "const e = this._emit\ne('result', x)",
      "setTimeout(this._emit, 0)",
      "this._emit(x.ev, x)",
    ]) {
      assert.ok(helper(body).problems.length > 0, `${body} escaped the helper verifier`)
    }
    const stored = (field, call) => emitHelperProblems(`export class H {\n  constructor(emit) {\n    this.${field} = emit\n  }\n  go(x) {\n    ${call}\n  }\n}`, 'h.js')
    assert.ok(stored('_send', "this._send('result', x)").problems.length > 0, 'a renamed stored field escaped')
    assert.ok(helper("const k = '_emit'\nthis[k]('result', x)").problems.length > 0, 'a computed non-literal key on this escaped the helper verifier')
    assert.ok(helper("this['_em' + 'it']('result', x)").problems.length > 0, 'a concatenated key on this escaped the helper verifier')
    assert.deepEqual(stored('_emit', "this._emit('stream_end', x)").problems, [])
    assert.ok(emitHelperProblems("export function f(a, emit) {\n  emit.call(null, 'result', a)\n}", 'h.js').problems.length > 0, 'emit.call escaped')
    assert.ok(emitHelperProblems("export function f(a, emit) {\n  forward(emit)\n}", 'h.js').problems.length > 0, 'emit passed on escaped')
    for (const pat of ["{ 'emit': send }", "{ '_emit': send }", "{ ['emit']: send }", "{ ['_emit']: send }", '{ [k]: send }']) {
      assert.ok(emitHelperProblems(`export function f(a, ${pat}) {\n  send('result', a)\n}`, 'h.js').problems.length > 0, `${pat} renamed the injected emit unseen`)
    }
    assert.deepEqual(emitHelperProblems("export function f(a, { 'emit': emit }) {\n  emit('models_updated', a)\n}", 'h.js').problems, [], 'a string-literal key keeping the name is fine')
    assert.ok(emitHelperProblems("export function f(a, { emit: send }) {\n  send('result', a)\n}", 'h.js').problems.length > 0, 'a renamed destructured parameter escaped')
    assert.deepEqual(emitHelperProblems("export function f(a, emit) {\n  if (typeof emit === 'function') emit('models_updated', a)\n}", 'h.js').problems, [])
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

  it('turnOutcomeField is declared exactly once in src/, in turn-outcome.js (a same-named local cannot borrow its trust)', () => {
    const decl = /(?:function\s+|(?:const|let|var)\s+)turnOutcomeField\b/
    const files = readSrc().filter((f) => decl.test(f.text)).map((f) => f.file)
    assert.deepEqual(files, ['turn-outcome.js'])
    assert.equal((readSrc().find((f) => f.file === 'turn-outcome.js').text.match(/function\s+turnOutcomeField\b/g) ?? []).length, 1)
  })

  it('every emit-capability helper is declared once, never mentions cost, and emits only literal non-result events', () => {
    for (const [name, file] of EMIT_CAPABILITY_HELPERS) {
      const all = readSrc()
      const declaring = all.filter((f) => new RegExp(`(?:class|function)\\s+${name}\\b`).test(f.text)).map((f) => f.file)
      assert.deepEqual(declaring, [file], `${name} must be declared once, in ${file}`)
      const text = all.find((f) => f.file === file).text
      assert.ok(!/cost/i.test(text), `${file} mentions cost: ${name} can no longer be trusted with an emit capability`)
      const { problems, emits } = emitHelperProblems(text, file)
      assert.deepEqual(problems, [], problems.join('\n'))
      assert.ok(emits > 0, `${file} has no emit calls: the verification is vacuous`)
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
