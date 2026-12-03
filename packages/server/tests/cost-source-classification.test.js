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
 *     `getRegisteredProviderNames()` plus the env-gated swap targets that
 *     `getProvider()` can return, plus the docker providers (registered with a
 *     fake `docker` on PATH in a temp dir so `docker info` succeeds).
 *   - "Can emit a finite cost" = the class body holds a `cost` / `costUsd`
 *     property whose value is not the literal `null`/`undefined` (any payload a
 *     session builds for result / error / partial-cost events). Over-approximate on
 *     purpose: a false positive demands a classification, a false negative would
 *     hide a producer. Sites are attributed to their INNERMOST class, and a
 *     provider's capability is the union over its class chain (inheritance).
 *   - Only SESSION classes (chain reaches BaseSession) count: SessionManager, RunLedger
 *     and budget code handle `costUsd` but are not providers.
 *   - Each producing class must say HOW its figure is computed, from its own code:
 *     `reported` = the cost value reads `total_cost_usd`; `estimated` = the class
 *     calls `computePromptCostUsd`. A producing class that is neither, or a
 *     provider whose chain is both, fails as unclassifiable.
 *
 * Expectations are not derived from the subject (#7424): `PROVIDER_REPORTED` is
 * read from store-core's source, and the roster from the registry. The check runs
 * in both directions (#7199): a producer outside the set fails, and a set member
 * that is unregistered or does not produce a reported figure fails.
 *
 * Why store-core is read as TEXT: its package export is TypeScript source
 * (`src/index.ts`) and the server's Node cannot import `.ts`; its `dist/` holds
 * only the crypto build. The constant is unexported, so one statement is matched
 * by regex and a missing/ambiguous match fails loudly.
 */
import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, mkdtempSync, writeFileSync, chmodSync, rmSync } from 'node:fs'
import { join, relative, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { parse } from 'acorn'

const HERE = dirname(fileURLToPath(import.meta.url))
const SRC = join(HERE, '..', 'src')
const COST_FORMAT = join(HERE, '..', '..', 'store-core', 'src', 'cost-format.ts')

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

const propName = (p) => (p.computed ? null : p.key.type === 'Identifier' ? p.key.name : p.key.value)
const isNullish = (v) => (v.type === 'Literal' && v.value === null) || (v.type === 'Identifier' && v.name === 'undefined')

/** Read PROVIDER_REPORTED out of store-core's source (see header). */
function readProviderReported() {
  const text = readFileSync(COST_FORMAT, 'utf8')
  const found = [...text.matchAll(/(?:export\s+)?const\s+PROVIDER_REPORTED\s*=\s*new\s+Set\(\s*\[([^\]]*)\]\s*\)/g)]
  assert.equal(found.length, 1, 'cost-format.ts must declare PROVIDER_REPORTED exactly once as new Set([...])')
  const ids = [...found[0][1].matchAll(/'([^']+)'|"([^"]+)"/g)].map((m) => m[1] ?? m[2])
  assert.ok(ids.length > 0, 'PROVIDER_REPORTED parsed to an empty list: the reader is broken')
  return new Set(ids)
}

/**
 * Parse every src file; return classes by name and the cost sites outside any class.
 * Per class: sites (own, innermost), reported (a site value reads total_cost_usd),
 * estimates (the class body calls computePromptCostUsd).
 */
function scanSource() {
  const classes = new Map()
  const duplicates = []
  const strays = []
  let files = 0
  for (const rel of readdirSync(SRC, { recursive: true })) {
    if (typeof rel !== 'string' || !rel.endsWith('.js')) continue
    const file = relative(SRC, join(SRC, rel))
    let ast
    try {
      ast = parse(readFileSync(join(SRC, rel), 'utf8'), { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true })
    } catch (err) {
      throw new Error(`cost-source-classification: cannot parse ${file}: ${err.message}`)
    }
    files += 1
    const local = new Map()
    walk(ast, (n) => {
      if ((n.type === 'ClassDeclaration' || n.type === 'ClassExpression') && n.id) {
        const info = {
          name: n.id.name, file, node: n,
          superName: n.superClass?.type === 'Identifier' ? n.superClass.name : null,
          sites: 0, reported: false, estimates: false,
        }
        if (classes.has(info.name)) duplicates.push(info.name)
        classes.set(info.name, info)
        local.set(n, info)
      }
    })
    walk(ast, (n, anc) => {
      const owner = [...anc].reverse().find((a) => local.has(a))
      const info = owner ? local.get(owner) : null
      if (n.type === 'CallExpression' && n.callee.type === 'Identifier' && n.callee.name === 'computePromptCostUsd' && info) {
        info.estimates = true
      }
      if (n.type === 'Property' && ['cost', 'costUsd'].includes(propName(n)) && !isNullish(n.value)) {
        let readsReported = false
        walk(n.value, (c) => {
          if ((c.type === 'Identifier' && c.name === 'total_cost_usd') ||
              (c.type === 'MemberExpression' && !c.computed && c.property.name === 'total_cost_usd')) readsReported = true
        })
        if (info) {
          info.sites += 1
          if (readsReported) info.reported = true
        } else {
          strays.push(file)
        }
      }
    })
  }
  // Only SESSION classes (chain reaches BaseSession) can be providers; other classes
  // (SessionManager, RunLedger, budget code) legitimately handle costUsd.
  const isSession = (name) => {
    const seen = new Set()
    for (let n = name; n && classes.has(n) && !seen.has(n); n = classes.get(n).superName) {
      if (n === 'BaseSession') return true
      seen.add(n)
    }
    return false
  }
  for (const c of classes.values()) c.session = isSession(c.name)
  const sessionFiles = new Set([...classes.values()].filter((c) => c.session).map((c) => c.file))
  return { classes, duplicates, strays: strays.filter((f) => sessionFiles.has(f)), files }
}

describe('cost-figure source classification is derived from the session classes (#9462)', () => {
  let registry
  let scan
  let reported
  let facts // providerId -> { classes: string[], sites, reported, estimates }
  let fakeDockerDir
  const savedEnv = {}

  before(async () => {
    // docker providers register only when `docker info` succeeds; a fake that does.
    fakeDockerDir = mkdtempSync(join(tmpdir(), 'chroxy-cost-class-'))
    writeFileSync(join(fakeDockerDir, 'docker'), '#!/bin/sh\nexit 0\n')
    chmodSync(join(fakeDockerDir, 'docker'), 0o755)
    for (const k of ['PATH', 'CHROXY_CODEX_APPSERVER', 'CHROXY_GEMINI_ACP']) savedEnv[k] = process.env[k]
    process.env.PATH = `${fakeDockerDir}:${process.env.PATH}`

    registry = await import('../src/providers.js')
    await registry.registerDockerProvider({ environments: { enabled: true } })

    scan = scanSource()
    reported = readProviderReported()

    // The classes getProvider() can return per id: the codex / gemini ids swap on env.
    const variants = []
    for (const codex of [undefined, '0']) for (const gemini of [undefined, '1']) variants.push({ codex, gemini })
    facts = new Map()
    for (const id of registry.getRegisteredProviderNames()) {
      const names = new Set()
      for (const v of variants) {
        for (const [k, val] of [['CHROXY_CODEX_APPSERVER', v.codex], ['CHROXY_GEMINI_ACP', v.gemini]]) {
          if (val === undefined) delete process.env[k]
          else process.env[k] = val
        }
        names.add(registry.getProvider(id).name)
      }
      const chain = []
      const perClass = []
      for (const start of names) {
        let name = start
        const seen = new Set()
        while (name && scan.classes.has(name) && !seen.has(name)) {
          seen.add(name)
          const c = scan.classes.get(name)
          chain.push(name)
          perClass.push(c)
          name = c.superName
        }
        assert.ok(scan.classes.has(start), `provider "${id}" resolves to class "${start}", which is not declared in src/ with that name: the derivation cannot see it`)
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
    if (fakeDockerDir) rmSync(fakeDockerDir, { recursive: true, force: true })
  })

  it('the scan sees the producers it is meant to find (the derivation is not vacuous)', () => {
    assert.ok(scan.files > 50, `scanned ${scan.files} src files`)
    assert.deepEqual(scan.duplicates, [], `class names declared twice in src/ make the chain ambiguous: ${scan.duplicates}`)
    const ids = new Set(registry.getRegisteredProviderNames())
    for (const id of ['claude-sdk', 'claude-cli', 'claude-byok', 'docker-sdk', 'docker-byok', 'codex', 'codex-appserver', 'gemini']) {
      assert.ok(ids.has(id), `roster is missing "${id}": the registry or docker registration did not run`)
    }
    const producers = [...facts].filter(([, f]) => f.sites > 0).map(([id]) => id)
    assert.ok(producers.includes('claude-sdk') && producers.includes('claude-byok'), `producers found: ${producers}`)
    assert.ok(facts.get('claude-sdk').reported, 'claude-sdk must read total_cost_usd')
    assert.ok(facts.get('claude-byok').estimates, 'claude-byok must call computePromptCostUsd')
  })

  it('no finite cost is built outside a class in a session file, where no provider chain could account for it', () => {
    assert.deepEqual([...new Set(scan.strays)], [], 'cost/costUsd property built outside any class')
  })

  it('every provider that can emit a finite cost is classified, and consistently with PROVIDER_REPORTED', () => {
    const problems = []
    for (const [id, f] of facts) {
      if (f.sites === 0) continue
      const own = f.perClass.filter((c) => c.sites > 0)
      for (const c of own) {
        if (!c.reported && !c.estimates) {
          problems.push(`${id}: ${c.name} (${c.file}) emits a finite cost that is neither read from total_cost_usd nor computed by computePromptCostUsd`)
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
