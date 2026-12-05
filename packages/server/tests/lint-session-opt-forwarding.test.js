/**
 * Tests for scripts/lint-session-opt-forwarding.mjs
 *
 * The lint guards the "middle-layer trap" documented in project memory as
 * `feedback_jsonl_subprocess_middle_layer.md`: provider session classes that
 * extend `BaseSession` (or `JsonlSubprocessSession`) destructure a fixed key
 * list in their constructor and forward via `super({...})`. When a new
 * BaseSession opt is added, the middle layers silently drop it unless
 * updated — see #3224, #3231, #4790.
 *
 * Strategy: run the lint as a child process against a temp directory of
 * fixture files. Each fixture mimics the real provider-session shape so we
 * can verify the regex parser flags the trap (and accepts the good case).
 *
 * Issue: #4797. Trap that motivated this lint: #4790 (fixed in #4795).
 */
import { test, describe, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const __dirname = dirname(fileURLToPath(import.meta.url))
const LINT_SCRIPT = resolve(__dirname, '..', 'scripts', 'lint-session-opt-forwarding.mjs')

// Minimal BaseSession fixture that mimics the real signature shape — the
// lint extracts the opt-name set from the destructure inside the constructor
// AND asserts it equals the exported BASE_SESSION_OPT_KEYS array (#5367).
// `mkBaseSession` lets a test deliberately desync the array from the ctor to
// exercise the drift guard.
function mkBaseSession({ ctorKeys, arrayKeys } = {}) {
  const ctor = ctorKeys || [
    'cwd', 'model', 'permissionMode', 'skillsDir', 'repoSkillsDir',
    'maxSkillBytes', 'chroxyContextHint', 'streamStallTimeoutMs',
    'resultTimeoutMs', 'hardTimeoutMs',
  ]
  const arr = arrayKeys || ctor
  return `
import { EventEmitter } from 'events'

export const BASE_SESSION_OPT_KEYS = [
${arr.map(k => `  '${k}',`).join('\n')}
]

export function buildBaseSessionOpts(fullOpts = {}, overrides = {}) {
  const out = {}
  for (const k of BASE_SESSION_OPT_KEYS) {
    if (k in fullOpts) out[k] = fullOpts[k]
  }
  return { ...out, ...overrides }
}

export class BaseSession extends EventEmitter {
  constructor({
${ctor.map(k => `    ${k},`).join('\n')}
  } = {}) {
    super()
    this.cwd = cwd
    this.model = model
  }
}
`
}

const BASE_SESSION_SRC = mkBaseSession()

// A "good" middle layer — every BaseSession opt is destructured and
// forwarded through super(). The real JsonlSubprocessSession looks like
// this (modulo the much longer key list).
const GOOD_MIDDLE_LAYER_SRC = `
import { BaseSession } from './base-session.js'

export class JsonlSubprocessSession extends BaseSession {
  constructor({
    cwd,
    model,
    permissionMode,
    skillsDir,
    repoSkillsDir,
    maxSkillBytes,
    chroxyContextHint,
    streamStallTimeoutMs,
    resultTimeoutMs,
    hardTimeoutMs,
    resumeSessionId,
  } = {}) {
    super({
      cwd,
      model,
      permissionMode,
      skillsDir,
      repoSkillsDir,
      maxSkillBytes,
      chroxyContextHint,
      streamStallTimeoutMs,
      resultTimeoutMs,
      hardTimeoutMs,
    })
    this.resumeSessionId = resumeSessionId
  }
}
`

// A "bad" middle layer — drops `streamStallTimeoutMs` from BOTH the
// destructure and the super() forward. Reproduces the #4790 trap exactly.
const BAD_MIDDLE_LAYER_SRC = `
import { BaseSession } from './base-session.js'

export class CodexSession extends BaseSession {
  constructor({
    cwd,
    model,
    permissionMode,
    skillsDir,
    repoSkillsDir,
    maxSkillBytes,
    chroxyContextHint,
    resultTimeoutMs,
    hardTimeoutMs,
    resumeSessionId,
  } = {}) {
    super({
      cwd,
      model,
      permissionMode,
      skillsDir,
      repoSkillsDir,
      maxSkillBytes,
      chroxyContextHint,
      resultTimeoutMs,
      hardTimeoutMs,
    })
    this.resumeSessionId = resumeSessionId
  }
}
`

// A "destructure-only" bad case — the opt is destructured (so it's
// pulled out of opts) but never forwarded via super(). This is the
// silent variant of the trap: the key looks plumbed in code review
// because it's in the destructure list, but it never reaches BaseSession.
const BAD_FORWARD_ONLY_SRC = `
import { BaseSession } from './base-session.js'

export class GeminiSession extends BaseSession {
  constructor({
    cwd,
    model,
    permissionMode,
    skillsDir,
    repoSkillsDir,
    maxSkillBytes,
    chroxyContextHint,
    streamStallTimeoutMs,
    resultTimeoutMs,
    hardTimeoutMs,
  } = {}) {
    super({
      cwd,
      model,
      permissionMode,
      skillsDir,
      repoSkillsDir,
      maxSkillBytes,
      chroxyContextHint,
      resultTimeoutMs,
      hardTimeoutMs,
    })
  }
}
`

// Rest-spread style — `super({ ...opts, ... })`. Naturally immune to the
// trap because every opt is forwarded by reference. The lint should
// accept this without complaint (no enumeration to compare).
const REST_SPREAD_SRC = `
import { BaseSession } from './base-session.js'

export class ClaudeByokSession extends BaseSession {
  constructor(opts = {}) {
    super({ ...opts, provider: opts.provider || 'claude-byok' })
  }
}
`

// #5367: the sanctioned picker shape. A single-arg ctor forwarding via
// `super(buildBaseSessionOpts(opts, { ...overrides }))`. The lint treats this
// as compliant-by-construction (coverage proven by the array-vs-ctor assertion
// + the picker copying every key) — it must NOT be skipped vacuously.
const PICKER_SRC = `
import { BaseSession, buildBaseSessionOpts } from './base-session.js'

export class SdkSession extends BaseSession {
  constructor(opts = {}) {
    super(buildBaseSessionOpts(opts, { provider: opts.provider || 'claude-sdk' }))
    const { resumeSessionId } = opts
    this.resumeSessionId = resumeSessionId
  }
}
`

// #5367: a single-arg ctor that hand-rolls `super({ cwd })` and silently drops
// every other BaseSession opt. Pre-#5367 the lint skipped single-arg ctors
// blanket-style, so this regression slipped through. The inverted lint must
// flag it.
const SINGLE_ARG_HANDROLLED_DROP_SRC = `
import { BaseSession } from './base-session.js'

export class CliSession extends BaseSession {
  constructor(opts = {}) {
    super({ cwd: opts.cwd })
  }
}
`

// #5367: an unrecognized super() forwarder — wraps opts in some other function
// that the lint cannot prove preserves every key. Must be flagged.
const UNRECOGNIZED_SUPER_SRC = `
import { BaseSession } from './base-session.js'

function mungeOpts(o) { return o }

export class CliSession extends BaseSession {
  constructor(opts = {}) {
    super(mungeOpts(opts))
  }
}
`

function setupFixtureTree(extraFiles = {}, baseSessionSrc = BASE_SESSION_SRC) {
  const dir = mkdtempSync(join(tmpdir(), 'chroxy-lint-opt-fwd-'))
  const srcDir = join(dir, 'src')
  mkdirSync(srcDir, { recursive: true })
  writeFileSync(join(srcDir, 'base-session.js'), baseSessionSrc, 'utf8')
  for (const [name, src] of Object.entries(extraFiles)) {
    writeFileSync(join(srcDir, name), src, 'utf8')
  }
  return { dir, srcDir }
}

function runLint(srcDir) {
  const result = spawnSync(
    process.execPath,
    [LINT_SCRIPT, '--src-dir', srcDir],
    { encoding: 'utf8' },
  )
  return {
    code: result.status,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
  }
}

describe('lint-session-opt-forwarding', () => {
  const cleanups = []
  after(() => {
    for (const dir of cleanups) {
      try { rmSync(dir, { recursive: true, force: true }) } catch {}
    }
  })

  test('passes when every BaseSession opt is destructured + forwarded', () => {
    const { dir, srcDir } = setupFixtureTree({
      'jsonl-subprocess-session.js': GOOD_MIDDLE_LAYER_SRC,
    })
    cleanups.push(dir)
    const { code, stdout, stderr } = runLint(srcDir)
    assert.equal(code, 0, `lint should pass on good fixture\nstdout:\n${stdout}\nstderr:\n${stderr}`)
  })

  test('fails when an opt is dropped from both destructure and super()', () => {
    const { dir, srcDir } = setupFixtureTree({
      'codex-session.js': BAD_MIDDLE_LAYER_SRC,
    })
    cleanups.push(dir)
    const { code, stderr } = runLint(srcDir)
    assert.equal(code, 1, 'lint should fail when an opt is dropped')
    assert.match(stderr, /streamStallTimeoutMs/, 'error should name the missing opt')
    assert.match(stderr, /codex-session\.js/, 'error should name the offending file')
  })

  test('fails when an opt is destructured but not forwarded via super()', () => {
    const { dir, srcDir } = setupFixtureTree({
      'gemini-session.js': BAD_FORWARD_ONLY_SRC,
    })
    cleanups.push(dir)
    const { code, stderr } = runLint(srcDir)
    assert.equal(code, 1, 'lint should fail on destructure-only opts')
    assert.match(stderr, /streamStallTimeoutMs/, 'error should name the missing opt')
    assert.match(stderr, /gemini-session\.js/, 'error should name the offending file')
  })

  test('accepts rest-spread super({ ...opts }) without complaint', () => {
    const { dir, srcDir } = setupFixtureTree({
      'byok-session.js': REST_SPREAD_SRC,
    })
    cleanups.push(dir)
    const { code, stdout, stderr } = runLint(srcDir)
    assert.equal(code, 0, `rest-spread is naturally immune\nstdout:\n${stdout}\nstderr:\n${stderr}`)
  })

  test('accepts the buildBaseSessionOpts() picker (single-arg ctor) — #5367', () => {
    // The sanctioned migration target. Must be analyzed-and-ok (compliant by
    // construction), NOT skipped vacuously — the latter would re-arm the trap.
    const { dir, srcDir } = setupFixtureTree({
      'sdk-session.js': PICKER_SRC,
    })
    cleanups.push(dir)
    const { code, stdout, stderr } = runLint(srcDir)
    assert.equal(code, 0, `picker should pass\nstdout:\n${stdout}\nstderr:\n${stderr}`)
    // Prove it was actually counted (not silently skipped to "0 subclasses").
    assert.match(stdout, /1 session subclass/, 'picker class must be counted as analyzed')
  })

  test('fails (exit 2) when BASE_SESSION_OPT_KEYS drifts from the ctor — #5367', () => {
    // The new primary drift guard: the array the picker iterates must equal the
    // ctor destructure. Drop a key from the array only → the picker would
    // silently stop forwarding it. Lint must hard-error (exit 2).
    const driftedBase = mkBaseSession({
      ctorKeys: [
        'cwd', 'model', 'permissionMode', 'skillsDir', 'repoSkillsDir',
        'maxSkillBytes', 'chroxyContextHint', 'streamStallTimeoutMs',
        'resultTimeoutMs', 'hardTimeoutMs',
      ],
      // streamStallTimeoutMs intentionally MISSING from the array.
      arrayKeys: [
        'cwd', 'model', 'permissionMode', 'skillsDir', 'repoSkillsDir',
        'maxSkillBytes', 'chroxyContextHint',
        'resultTimeoutMs', 'hardTimeoutMs',
      ],
    })
    const { dir, srcDir } = setupFixtureTree({ 'sdk-session.js': PICKER_SRC }, driftedBase)
    cleanups.push(dir)
    const { code, stderr } = runLint(srcDir)
    assert.equal(code, 2, 'drift between array and ctor must hard-error (exit 2)')
    assert.match(stderr, /drifted/i, 'error should explain the drift')
    assert.match(stderr, /streamStallTimeoutMs/, 'error should name the drifted key')
  })

  test('fails when a single-arg ctor hand-rolls super({ cwd }) and drops keys — #5367', () => {
    // Pre-#5367 single-arg ctors were blanket-skipped; this is the hole the
    // picker would have slipped through. The inverted lint must flag it.
    const { dir, srcDir } = setupFixtureTree({
      'cli-session.js': SINGLE_ARG_HANDROLLED_DROP_SRC,
    })
    cleanups.push(dir)
    const { code, stderr } = runLint(srcDir)
    assert.equal(code, 1, 'hand-rolled super({ cwd }) in a single-arg ctor must fail')
    assert.match(stderr, /cli-session\.js/, 'error should name the offending file')
    assert.match(stderr, /model|permissionMode|streamStallTimeoutMs/, 'error should name dropped opts')
  })

  test('flags an unrecognized super() forwarder shape — #5367', () => {
    // super(someOtherFn(opts)) cannot be proven safe → offense (pre-#5367 this
    // was silently skipped, which is exactly the hole that re-armed the trap).
    const { dir, srcDir } = setupFixtureTree({
      'cli-session.js': UNRECOGNIZED_SUPER_SRC,
    })
    cleanups.push(dir)
    const { code, stderr } = runLint(srcDir)
    assert.equal(code, 1, 'unrecognized super() shape must fail')
    assert.match(stderr, /cli-session\.js/, 'error should name the offending file')
    assert.match(stderr, /[Uu]nrecognized super/, 'error should explain the unrecognized shape')
  })

  test('passes against the real packages/server/src tree (acceptance criterion)', () => {
    // No --src-dir override → the lint walks the real source tree. This is
    // the regression-prevention contract: after #4795, all three middle
    // layers (jsonl-subprocess, codex, gemini) forward every BaseSession
    // opt. Future opt additions must come with matching middle-layer plumbing,
    // or this test will flip red here AND in CI.
    const result = spawnSync(
      process.execPath,
      [LINT_SCRIPT],
      { encoding: 'utf8' },
    )
    assert.equal(
      result.status,
      0,
      `lint must pass on the real tree — middle layers must forward every BaseSession opt.\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
    )
  })

  // audit P2-1 — a SECOND-tier subclass (extends a middle layer, not a root)
  // that drops an opt via an object-literal super. Pre-P2-1 the fixed
  // `extends (BaseSession|JsonlSubprocessSession)` regex never saw it, so the
  // trap re-armed silently one layer down. Transitive discovery must flag it.
  test('flags a second-tier subclass (extends a middle layer) that drops an opt — P2-1', () => {
    const MID_LAYER_SRC = `
import { BaseSession } from './base-session.js'

export class MidProviderSession extends BaseSession {
  constructor(opts = {}) {
    super({ ...opts })
  }
}
`
    const SECOND_TIER_DROP_SRC = `
import { MidProviderSession } from './mid-provider-session.js'

export class LeafProviderSession extends MidProviderSession {
  constructor({ cwd } = {}) {
    super({ cwd })
  }
}
`
    const { dir, srcDir } = setupFixtureTree({
      'mid-provider-session.js': MID_LAYER_SRC,
      'leaf-provider-session.js': SECOND_TIER_DROP_SRC,
    })
    cleanups.push(dir)
    const { code, stderr } = runLint(srcDir)
    assert.equal(code, 1, 'second-tier object-literal drop must fail via transitive discovery')
    assert.match(stderr, /LeafProviderSession/, 'error should name the second-tier class')
    assert.match(stderr, /model|permissionMode|streamStallTimeoutMs/, 'error should name a dropped opt')
  })

  // audit P2-1 — discovery must match a PLAIN `class` (no `export`), the shape
  // of the factory-defined AnthropicCompatibleSession. The old regex required
  // `export class`, so a non-exported session subclass was invisible.
  test('discovers a non-exported `class` and flags its dropped opt — P2-1', () => {
    const PLAIN_CLASS_DROP_SRC = `
import { BaseSession } from './base-session.js'

// not exported — defined for use within this module / a factory
class PlainLeafSession extends BaseSession {
  constructor({ cwd } = {}) {
    super({ cwd })
  }
}

export function makePlainLeaf(opts) { return new PlainLeafSession(opts) }
`
    const { dir, srcDir } = setupFixtureTree({
      'plain-leaf-session.js': PLAIN_CLASS_DROP_SRC,
    })
    cleanups.push(dir)
    const { code, stderr } = runLint(srcDir)
    assert.equal(code, 1, 'a non-exported session subclass must still be analyzed')
    assert.match(stderr, /PlainLeafSession/, 'error should name the plain class')
  })

  // audit P2-1 (second finding) — a class extending ClaudeByokSession must NOT
  // forward via the buildBaseSessionOpts() picker: ClaudeByokSession reads
  // provider-local opts off raw opts, which the picker (base keys only) drops.
  test('bans the picker on a subclass of ClaudeByokSession — P2-1', () => {
    const BYOK_BASE_SRC = `
import { BaseSession } from './base-session.js'

export class ClaudeByokSession extends BaseSession {
  constructor(opts = {}) {
    super({ ...opts, provider: opts.provider || 'claude-byok' })
  }
}
`
    const BYOK_PICKER_SUBCLASS_SRC = `
import { buildBaseSessionOpts } from './base-session.js'
import { ClaudeByokSession } from './byok-session.js'

export class DeepSeekSession extends ClaudeByokSession {
  constructor(opts = {}) {
    super(buildBaseSessionOpts(opts, { provider: 'deepseek' }))
  }
}
`
    const { dir, srcDir } = setupFixtureTree({
      'byok-session.js': BYOK_BASE_SRC,
      'deepseek-session.js': BYOK_PICKER_SUBCLASS_SRC,
    })
    cleanups.push(dir)
    const { code, stderr } = runLint(srcDir)
    assert.equal(code, 1, 'picker on a ClaudeByokSession subclass must fail')
    assert.match(stderr, /DeepSeekSession/, 'error should name the offending subclass')
    assert.match(stderr, /provider-local|picker|buildBaseSessionOpts/, 'error should explain the picker ban')
  })

  // audit P2-1 — the picker ban must reach TRANSITIVE descendants, not just
  // direct children: a grandchild (extends DeepSeekSession extends
  // ClaudeByokSession) using the picker still drops the provider-local opts one
  // level deeper. Must be flagged.
  test('bans the picker on a GRANDCHILD of ClaudeByokSession — P2-1', () => {
    const BYOK_BASE_SRC = `
import { BaseSession } from './base-session.js'

export class ClaudeByokSession extends BaseSession {
  constructor(opts = {}) {
    super({ ...opts, provider: opts.provider || 'claude-byok' })
  }
}
`
    const MID_BYOK_SRC = `
import { ClaudeByokSession } from './byok-session.js'

export class DeepSeekSession extends ClaudeByokSession {
  constructor(opts = {}) {
    super({ ...opts, provider: 'deepseek' })
  }
}
`
    const GRANDCHILD_PICKER_SRC = `
import { buildBaseSessionOpts } from './base-session.js'
import { DeepSeekSession } from './deepseek-session.js'

export class DeepSeekProSession extends DeepSeekSession {
  constructor(opts = {}) {
    super(buildBaseSessionOpts(opts, { provider: 'deepseek-pro' }))
  }
}
`
    const { dir, srcDir } = setupFixtureTree({
      'byok-session.js': BYOK_BASE_SRC,
      'deepseek-session.js': MID_BYOK_SRC,
      'deepseek-pro-session.js': GRANDCHILD_PICKER_SRC,
    })
    cleanups.push(dir)
    const { code, stderr } = runLint(srcDir)
    assert.equal(code, 1, 'picker on a grandchild of ClaudeByokSession must fail')
    assert.match(stderr, /DeepSeekProSession/, 'error should name the grandchild')
    assert.match(stderr, /provider-local|ClaudeByokSession|buildBaseSessionOpts/, 'error should explain the picker ban')
  })

  // audit P2-1 — control: a ClaudeByokSession subclass using a SPREAD super
  // (the real shape) is fine; the ban targets ONLY the picker.
  test('allows a spread super on a subclass of ClaudeByokSession — P2-1', () => {
    const BYOK_BASE_SRC = `
import { BaseSession } from './base-session.js'

export class ClaudeByokSession extends BaseSession {
  constructor(opts = {}) {
    super({ ...opts, provider: opts.provider || 'claude-byok' })
  }
}
`
    const BYOK_SPREAD_SUBCLASS_SRC = `
import { ClaudeByokSession } from './byok-session.js'

export class OllamaSession extends ClaudeByokSession {
  constructor(opts = {}) {
    super({ ...opts, provider: 'ollama' })
  }
}
`
    const { dir, srcDir } = setupFixtureTree({
      'byok-session.js': BYOK_BASE_SRC,
      'ollama-session.js': BYOK_SPREAD_SUBCLASS_SRC,
    })
    cleanups.push(dir)
    const { code, stdout, stderr } = runLint(srcDir)
    assert.equal(code, 0, `spread super on a byok subclass is fine\nstdout:\n${stdout}\nstderr:\n${stderr}`)
  })

  test('per-key allowlist comment suppresses a specific drop', () => {
    // Class can opt-out a specific key via a marker comment placed
    // immediately above the class declaration. Use case: a future
    // provider deliberately does not need a particular opt (e.g. a stub
    // session for testing). The allowlist is per-key so missing a
    // different opt still fails.
    const SUPPRESS_SRC = `
import { BaseSession } from './base-session.js'

// lint-ignore-opt-forwarding: streamStallTimeoutMs
export class TestStubSession extends BaseSession {
  constructor({
    cwd,
    model,
    permissionMode,
    skillsDir,
    repoSkillsDir,
    maxSkillBytes,
    chroxyContextHint,
    resultTimeoutMs,
    hardTimeoutMs,
  } = {}) {
    super({
      cwd,
      model,
      permissionMode,
      skillsDir,
      repoSkillsDir,
      maxSkillBytes,
      chroxyContextHint,
      resultTimeoutMs,
      hardTimeoutMs,
    })
  }
}
`
    const { dir, srcDir } = setupFixtureTree({
      'test-stub-session.js': SUPPRESS_SRC,
    })
    cleanups.push(dir)
    const { code, stdout, stderr } = runLint(srcDir)
    assert.equal(code, 0, `allowlist should suppress streamStallTimeoutMs\nstdout:\n${stdout}\nstderr:\n${stderr}`)
  })

  // --- #7248: a regex literal must not blank real code -----------------------
  //
  // This lint's own comment stripper was replaced with ./lib/strip-comments.mjs.
  // The old one could not tell a regex literal from a comment delimiter, and the
  // dangerous direction is the one that HIDES code: in `u.replace(/\/*$/, '')`
  // the `\/` leaves a `/`, the next character is `*`, and a character scanner
  // reads `/*` as a BLOCK COMMENT OPEN — blanking everything to EOF. A real
  // offending subclass below such a line becomes invisible, this lint reports
  // "0 session subclass(es)", and the REQUIRED Server Lint job goes green on the
  // exact middle-layer trap (#3224, #3231, #4790) the lint exists to catch.
  //
  // An earlier revision of this PR removed this test on the mistaken belief that
  // no fixture could move the verdict. That was tested in one direction only —
  // a commented-out class LEAKING through — which is genuinely inert here, and
  // for a reason worth recording: `buildSessionClassRegex` is unanchored and DOES
  // match inside `// export class Ghost extends BaseSession {`, but
  // `findMatchingBracket` does its own `//`-to-newline skipping, never finds the
  // class body's closing brace, and the class is dropped. The code-hiding
  // direction below is the one that matters, and it flips the verdict.
  describe('a regex literal does not blank a real offender (#7248)', () => {
    const TRIM_AND_OFFENDER = `
import { BaseSession } from './base-session.js'

export function trimSlash (u) {
  return u.replace(/\\/*$/, '')
}

export class TrimSession extends BaseSession {
  constructor({ cwd } = {}) {
    super({ cwd })
  }
}
`
    test('an offender below a trailing-slash regex is still caught', () => {
      const { dir, srcDir } = setupFixtureTree({ 'trim.js': TRIM_AND_OFFENDER })
      cleanups.push(dir)
      const { code, stdout, stderr } = runLint(srcDir)
      assert.equal(code, 1, `the offender was invisible:\n${stdout}\n${stderr}`)
      assert.match(stdout + stderr, /TrimSession/)
    })

    // Positive control: the verdict must come from the class being an offender,
    // not from the regex line doing something incidental.
    test('control: the same offender with no regex above it is caught', () => {
      const { dir, srcDir } = setupFixtureTree({
        'trim.js': TRIM_AND_OFFENDER.replace("export function trimSlash (u) {\n  return u.replace(/\\/*$/, '')\n}\n", ''),
      })
      cleanups.push(dir)
      const { code } = runLint(srcDir)
      assert.equal(code, 1)
    })

    // Negative control: a correctly-forwarding subclass below the same regex
    // must still pass, or the test above could be passing because the regex line
    // makes everything fail.
    test('control: a correct subclass below the same regex still passes', () => {
      const { dir, srcDir } = setupFixtureTree({
        'trim.js': TRIM_AND_OFFENDER.replace(
          'constructor({ cwd } = {}) {\n    super({ cwd })\n  }',
          'constructor(opts = {}) {\n    super(buildBaseSessionOpts(opts))\n  }',
        ).replace(
          "import { BaseSession } from './base-session.js'",
          "import { BaseSession, buildBaseSessionOpts } from './base-session.js'",
        ),
      })
      cleanups.push(dir)
      const { code, stdout, stderr } = runLint(srcDir)
      assert.equal(code, 0, `${stdout}\n${stderr}`)
    })
  })

  // #8274: the lint printed `OK: 10 session subclass(es)` over 11 because a nested
  // template literal in one constructor unbalanced the bracket matcher and the
  // class was dropped. The floor fails the run on any class the matcher visited but the
  // parser could not read, instead of letting it vanish from the count.
  describe('floor: a class the parser lost fails the run (#8274)', () => {
    const GOOD = `
import { BaseSession, buildBaseSessionOpts } from './base-session.js'

export class GoodSession extends BaseSession {
  constructor(opts = {}) {
    super(buildBaseSessionOpts(opts))
  }
}
`
    const HIDDEN = `
import { BaseSession, buildBaseSessionOpts } from './base-session.js'

export class HiddenSession extends BaseSession {
  constructor(opts = {}) {
    const note = \`outer \${\`it's inner\`} tail\`
    super(buildBaseSessionOpts(opts))
  }
}
`
    test('a class hidden by a nested template literal exits 2, names the class, and is fast', () => {
      const { dir, srcDir } = setupFixtureTree({ 'good.js': GOOD, 'hidden.js': HIDDEN })
      cleanups.push(dir)
      const t0 = Date.now()
      const { code, stdout, stderr } = runLint(srcDir)
      assert.equal(code, 2, `the lost class passed:\n${stdout}\n${stderr}`)
      assert.ok(/HiddenSession/.test(stderr), `must name the class:\n${stderr}`)
      assert.ok(/parser skipped it \(unbalanced class body\)/.test(stderr), `must say why:\n${stderr}`)
      assert.ok(!/OK:/.test(stdout), 'must not print OK')
      assert.ok(Date.now() - t0 < 10000, 'the floor must fail quickly')
    })

    test('control: the same tree without the hidden class passes and counts one class', () => {
      const { dir, srcDir } = setupFixtureTree({ 'good.js': GOOD })
      cleanups.push(dir)
      const { code, stdout, stderr } = runLint(srcDir)
      assert.equal(code, 0, `${stdout}\n${stderr}`)
      assert.ok(/OK: 1 session subclass/.test(stdout), stdout)
    })

    test('--dry-run does not soften the floor', () => {
      const { dir, srcDir } = setupFixtureTree({ 'hidden.js': HIDDEN })
      cleanups.push(dir)
      const result = spawnSync(process.execPath, [LINT_SCRIPT, '--src-dir', srcDir, '--dry-run'], { encoding: 'utf8' })
      assert.equal(result.status, 2)
    })

    test('a class that legitimately has no constructor is not a floor failure', () => {
      const { dir, srcDir } = setupFixtureTree({
        'good.js': GOOD,
        'inherit.js': "import { BaseSession } from './base-session.js'\nexport class InheritSession extends BaseSession {\n  hello() { return 1 }\n}\n",
      })
      cleanups.push(dir)
      const { code, stdout, stderr } = runLint(srcDir)
      assert.equal(code, 0, `${stdout}\n${stderr}`)
    })

    // Why the floor has no independent textual scan: `strip()` blanks comments only, so
    // a class named in a block comment is the one place raw and stripped text differ,
    // and it is not a class. It must not fail the lint.
    test('a class declaration inside a block comment is not a session subclass', () => {
      const { dir, srcDir } = setupFixtureTree({
        'good.js': GOOD,
        'commented.js': "/*\nclass GhostSession extends BaseSession {\n  constructor(opts = {}) { super({ cwd: opts.cwd }) }\n}\n*/\n",
      })
      cleanups.push(dir)
      const { code, stdout, stderr } = runLint(srcDir)
      assert.equal(code, 0, `${stdout}\n${stderr}`)
      assert.ok(/OK: 1 session subclass/.test(stdout), stdout)
    })

    test('a tree that matches no session subclass fails: the lint checked nothing', () => {
      const { dir, srcDir } = setupFixtureTree({})
      cleanups.push(dir)
      const { code, stdout, stderr } = runLint(srcDir)
      assert.equal(code, 2, `${stdout}\n${stderr}`)
      assert.ok(/matched no session subclass/.test(stderr), stderr)
      assert.ok(!/OK:/.test(stdout), 'must not print OK')
    })

    test('--dry-run does not soften the zero-class floor', () => {
      const { dir, srcDir } = setupFixtureTree({})
      cleanups.push(dir)
      const result = spawnSync(process.execPath, [LINT_SCRIPT, '--src-dir', srcDir, '--dry-run'], { encoding: 'utf8' })
      assert.equal(result.status, 2)
    })

    // Counts visits, not analyses: the only class here legitimately skips (no
    // constructor), and the lint still read it.
    test('a tree whose only class legitimately skips still passes', () => {
      const { dir, srcDir } = setupFixtureTree({
        'inherit.js': "import { BaseSession } from './base-session.js'\nexport class InheritSession extends BaseSession {\n  hello() { return 1 }\n}\n",
      })
      cleanups.push(dir)
      const { code, stdout, stderr } = runLint(srcDir)
      assert.equal(code, 0, `${stdout}\n${stderr}`)
    })
  })

  // #9558: a session subclass written as a class EXPRESSION was invisible to the
  // matcher, and a class the matcher could not reach was invisible to the floor.
  describe('class expressions and the AST floor (#9558)', () => {
    const IMPORT = "import { BaseSession, buildBaseSessionOpts } from './base-session.js'\n"
    const DROPPING_EXPR = `${IMPORT}
export const DroppyExpr = class extends BaseSession {
  constructor(opts = {}) {
    super({ cwd: opts.cwd })
  }
}
`
    const GOOD_EXPR = `${IMPORT}
export const GoodExpr = class extends BaseSession {
  constructor(opts = {}) {
    super(buildBaseSessionOpts(opts))
  }
}
`
    const run = (files, extraArgs = []) => {
      const { dir, srcDir } = setupFixtureTree(files)
      cleanups.push(dir)
      if (!extraArgs.length) return runLint(srcDir)
      const r = spawnSync(process.execPath, [LINT_SCRIPT, '--src-dir', srcDir, ...extraArgs], { encoding: 'utf8' })
      return { code: r.status, stdout: r.stdout || '', stderr: r.stderr || '' }
    }

    test('a dropping class expression exits 1 and is named', () => {
      const { code, stdout, stderr } = run({ 'droppy.js': DROPPING_EXPR })
      assert.equal(code, 1, `the class expression was not analyzed:\n${stdout}\n${stderr}`)
      assert.ok(/class DroppyExpr/.test(stderr), `must name the class:\n${stderr}`)
      assert.ok(/droppy\.js:3/.test(stderr), `must name file:line of the statement:\n${stderr}`)
      assert.ok(/streamStallTimeoutMs/.test(stderr), `must name a dropped opt:\n${stderr}`)
    })

    for (const [label, kw, src] of [
      ['const', 'const', DROPPING_EXPR],
      ['let', 'let', DROPPING_EXPR.replace('export const', 'export let')],
      ['var, not exported', 'var', DROPPING_EXPR.replace('export const', 'var')],
    ]) {
      test(`a dropping class expression bound with ${label} exits 1`, () => {
        const { code, stdout, stderr } = run({ 'droppy.js': src })
        assert.equal(code, 1, `${kw}: ${stdout}\n${stderr}`)
        assert.ok(/class DroppyExpr/.test(stderr), stderr)
      })
    }

    test('a compliant class expression exits 0 and is counted', () => {
      const { code, stdout, stderr } = run({ 'good.js': GOOD_EXPR })
      assert.equal(code, 0, `${stdout}\n${stderr}`)
      assert.ok(/OK: 1 session subclass/.test(stdout), stdout)
    })

    test('compliant spread and full-object class expressions are counted too', () => {
      const spread = `${IMPORT}\nconst SpreadExpr = class extends BaseSession {\n  constructor(opts = {}) { super({ ...opts }) }\n}\nexport { SpreadExpr }\n`
      const full = `${IMPORT}\nexport const FullExpr = class extends BaseSession {\n  constructor(opts = {}) {\n    super({ cwd: opts.cwd, model: 1, permissionMode: 1, skillsDir: 1, repoSkillsDir: 1, maxSkillBytes: 1, chroxyContextHint: 1, streamStallTimeoutMs: 1, resultTimeoutMs: 1, hardTimeoutMs: 1 })\n  }\n}\n`
      const { code, stdout, stderr } = run({ 'spread.js': spread, 'full.js': full, 'good.js': GOOD_EXPR })
      assert.equal(code, 0, `${stdout}\n${stderr}`)
      assert.ok(/OK: 2 session subclass/.test(stdout), stdout)
    })

    // The lint reports the BINDING (`NamedExpr`), the name the rest of the program
    // imports and extends, not the expression's inner name (visible only inside it).
    test('a named class expression is reported by its binding, not its inner name', () => {
      const src = DROPPING_EXPR.replace('class extends', 'class InnerName extends').replace('DroppyExpr', 'NamedExpr')
      const { code, stdout, stderr } = run({ 'named.js': src })
      assert.equal(code, 1, `${stdout}\n${stderr}`)
      assert.ok(/class NamedExpr\b/.test(stderr), stderr)
      assert.ok(!/class InnerName\b/.test(stderr), 'must not report the inner name')
    })

    test('an ignore comment above a class expression statement is honoured', () => {
      const src = DROPPING_EXPR.replace('export const', '// lint-ignore-opt-forwarding: model,permissionMode,skillsDir,repoSkillsDir,maxSkillBytes,chroxyContextHint,streamStallTimeoutMs,resultTimeoutMs,hardTimeoutMs\nexport const')
      const { code, stdout, stderr } = run({ 'ignored.js': src })
      assert.equal(code, 0, `${stdout}\n${stderr}`)
    })

    test('a class-expression intermediate base feeds the closure: the dropping leaf is named', () => {
      const mid = `${IMPORT}\nexport const MidSession = class extends BaseSession {\n  constructor(opts = {}) { super(buildBaseSessionOpts(opts)) }\n}\n`
      const leaf = "import { MidSession } from './mid.js'\nexport class LeafSession extends MidSession {\n  constructor(opts = {}) { super({ cwd: opts.cwd }) }\n}\n"
      const { code, stdout, stderr } = run({ 'mid.js': mid, 'leaf.js': leaf })
      assert.equal(code, 1, `the leaf under a class-expression base was not checked:\n${stdout}\n${stderr}`)
      assert.ok(/class LeafSession/.test(stderr), stderr)
      assert.ok(!/class MidSession/.test(stderr), 'the compliant mid layer must not be reported')
    })

    test('a class-expression LEAF under a declared base is checked too', () => {
      const mid = `${IMPORT}\nexport class MidSession extends BaseSession {\n  constructor(opts = {}) { super(buildBaseSessionOpts(opts)) }\n}\n`
      const leaf = "import { MidSession } from './mid.js'\nexport const LeafExpr = class extends MidSession {\n  constructor(opts = {}) { super({ cwd: opts.cwd }) }\n}\n"
      const { code, stdout, stderr } = run({ 'mid.js': mid, 'leaf.js': leaf })
      assert.equal(code, 1, `${stdout}\n${stderr}`)
      assert.ok(/class LeafExpr/.test(stderr), stderr)
    })

    // --- the AST floor ------------------------------------------------------

    test('floor: an anonymous default-export subclass the matcher cannot spell exits 2 and is named', () => {
      const src = `${IMPORT}\nexport default class extends BaseSession {\n  constructor(opts = {}) { super({ cwd: opts.cwd }) }\n}\n`
      const t0 = Date.now()
      const { code, stdout, stderr } = run({ 'anon.js': src })
      assert.equal(code, 2, `the unreachable class passed:\n${stdout}\n${stderr}`)
      assert.ok(/anon\.js:3/.test(stderr), `must name file:line:\n${stderr}`)
      assert.ok(/<anonymous>/.test(stderr), `must say it is anonymous:\n${stderr}`)
      assert.ok(/never visited/.test(stderr), stderr)
      assert.ok(!/OK:/.test(stdout), 'must not print OK')
      assert.ok(Date.now() - t0 < 10000, 'the floor must fail quickly')
    })

    test('floor: a bare assignment of a class expression exits 2 and names the assignment target', () => {
      const src = `${IMPORT}\nlet Late\nLate = class extends BaseSession {\n  constructor(opts = {}) { super({ cwd: opts.cwd }) }\n}\nexport { Late }\n`
      const { code, stdout, stderr } = run({ 'late.js': src })
      assert.equal(code, 2, `${stdout}\n${stderr}`)
      assert.ok(/class Late extends BaseSession/.test(stderr), stderr)
    })

    test('floor: a subclass of an unreachable class is unreachable too, and named', () => {
      const anon = `${IMPORT}\nlet Late\nLate = class extends BaseSession {\n  constructor(opts = {}) { super(buildBaseSessionOpts(opts)) }\n}\nexport { Late }\n`
      const leaf = "import { Late } from './late.js'\nexport class Under extends Late {\n  constructor(opts = {}) { super({ cwd: opts.cwd }) }\n}\n"
      const { code, stderr } = run({ 'late.js': anon, 'under.js': leaf })
      assert.equal(code, 2, stderr)
      assert.ok(/class Late extends BaseSession/.test(stderr), stderr)
      assert.ok(/class Under extends Late/.test(stderr), stderr)
    })

    test('floor: --dry-run does not soften it', () => {
      const src = `${IMPORT}\nexport default class extends BaseSession {}\n`
      const { code, stderr } = run({ 'good.js': GOOD_EXPR, 'anon.js': src }, ['--dry-run'])
      assert.equal(code, 2)
      assert.ok(/never visited/.test(stderr), `must be the floor's own failure:\n${stderr}`)
    })

    // The reason the roster comes from the AST and not from a text scan (#9556
    // removed a raw scan for failing the lint on exactly this).
    test('a class named only inside comments, strings and templates is not a floor failure', () => {
      const ghosts = [
        '/*\nexport default class extends BaseSession {\n  constructor(opts = {}) { super({ cwd: opts.cwd }) }\n}\n*/',
        '// export default class extends BaseSession {}',
        "const a = 'export default class extends BaseSession { constructor(opts = {}) { super({ cwd: 1 }) } }'",
        'const b = "const GhostExpr = class extends BaseSession {}"',
        'const c = `\nclass GhostDecl extends BaseSession {\n  constructor(opts = {}) { super({ cwd: 1 }) }\n}\n`',
        'const d = <i>class GhostJsx extends BaseSession {}</i>',
      ].join('\n')
      const { code, stdout, stderr } = run({ 'good.js': GOOD_EXPR, 'ghosts.js': `${ghosts}\n` })
      assert.equal(code, 0, `${stdout}\n${stderr}`)
      assert.ok(/OK: 1 session subclass/.test(stdout), stdout)
    })

    // The issue's second shape: strip() read `/*` in JSX text as a comment open and
    // blanked the rest of the file, so DroppySession was never visited and the
    // lint printed OK. strip() is JSX-aware now, so the class is analyzed.
    test('a /* in JSX text above a dropping class does not hide it', () => {
      const src = `${IMPORT}\nconst x = <div>/* hi</div>\nexport class DroppySession extends BaseSession { constructor(opts = {}) { super({ cwd: opts.cwd }) } }\n`
      const { code, stdout, stderr } = run({ 'jsx.js': src })
      assert.notEqual(code, 0, `the hidden class passed:\n${stdout}\n${stderr}`)
      assert.equal(code, 1, `${stdout}\n${stderr}`)
      assert.ok(/class DroppySession/.test(stderr), stderr)
      assert.ok(!/OK:/.test(stdout), 'must not print OK')
    })

    // --- a file that does not parse ------------------------------------------
    // The parse tree of a broken file omits whatever the error swallowed, so BOTH
    // the matcher's AST filter and the floor go blind to a class below it. Main
    // exited 1 naming the class; it must not become an OK.
    // `line` is the line of the parser's FIRST diagnostic, which is what the lint
    // reports. In the fixture below the broken statement is line 6 and the dropping
    // class line 7. TypeScript does not report at line 6 for all of them: an
    // unterminated template is reported at EOF (line 8, the empty line after the
    // final newline), and an unclosed `<div>` / `<T` is first reported where the
    // parser expected more input, on the next line (7). A wrong line must go red.
    for (const [label, broken, line] of [
      ['an unterminated template literal', 'const s = `never closed', 8],
      ['an unclosed JSX tag', 'const x = <div>', 7],
      ['an unclosed JSX opening tag', 'const x = <T', 7],
    ]) {
      test(`a file with ${label} before a dropping class exits 2 naming the file`, () => {
        const src = `${IMPORT}\nexport class Fine extends BaseSession {\n  constructor(opts = {}) { super(buildBaseSessionOpts(opts)) }\n}\n${broken}\nexport class Dr extends BaseSession { constructor(o) { super({ cwd: 1 }) } }\n`
        const { code, stdout, stderr } = run({ 'broken.js': src })
        assert.equal(code, 2, `${label}:\n${stdout}\n${stderr}`)
        assert.ok(/broken\.js/.test(stderr), `must name the file:\n${stderr}`)
        assert.ok(stderr.includes(`broken.js: it does not parse (line ${line}:`), `must say why, at line ${line}:\n${stderr}`)
        assert.ok(!/OK:/.test(stdout), 'must not print OK')
      })
    }

    // --- the roster's name and parent rules ----------------------------------
    test('floor: an assigned named class expression is known by its binding, not its inner name', () => {
      const late = `${IMPORT}\nlet Late\nLate = class Inner extends BaseSession {\n  constructor(opts = {}) { super(buildBaseSessionOpts(opts)) }\n}\nexport { Late }\n`
      const leaf = "import { Late } from './late.js'\nexport class Under extends Late {\n  constructor(opts = {}) { super({ cwd: opts.cwd }) }\n}\n"
      const { code, stderr } = run({ 'late.js': late, 'under.js': leaf })
      assert.equal(code, 2, stderr)
      // `Late` itself is reached (the matcher reads `class Inner extends BaseSession`
      // as a declaration), but `Under` extends the BINDING, which only the roster knows.
      assert.ok(/class Under extends Late/.test(stderr), `the binding must place the subclass:\n${stderr}`)
    })

    test('floor: a subclass of a namespace-qualified session base exits 2 and is named', () => {
      const src = "import * as ns from './base-session.js'\nexport class Qualified extends ns.BaseSession {\n  constructor(opts = {}) { super({ cwd: opts.cwd }) }\n}\n"
      const { code, stdout, stderr } = run({ 'good.js': GOOD_EXPR, 'qual.js': src })
      assert.equal(code, 2, `${stdout}\n${stderr}`)
      assert.ok(/class Qualified extends BaseSession/.test(stderr), stderr)
      assert.ok(/never visited/.test(stderr), stderr)
    })

    test('a non-session class beside a session subclass is not a floor failure', () => {
      const src = "import { EventEmitter } from 'events'\nexport class Emitter extends EventEmitter {}\nexport const Other = class extends EventEmitter {}\n"
      const { code, stdout, stderr } = run({ 'good.js': GOOD_EXPR, 'emitter.js': src })
      assert.equal(code, 0, `${stdout}\n${stderr}`)
      assert.ok(/OK: 1 session subclass/.test(stdout), stdout)
    })

    // The ignore comment and the reported line belong to the START of the
    // statement, not to the `class` keyword two lines down.
    describe('a class expression split across lines', () => {
      const KEYS = 'model,permissionMode,skillsDir,repoSkillsDir,maxSkillBytes,chroxyContextHint,streamStallTimeoutMs,resultTimeoutMs,hardTimeoutMs'
      const SPLIT = `${IMPORT}\nexport const SplitExpr =\n  class extends BaseSession {\n    constructor(opts = {}) { super({ cwd: opts.cwd }) }\n  }\n`
      test('an ignore comment above the export line is honoured', () => {
        const src = SPLIT.replace('export const SplitExpr', `// lint-ignore-opt-forwarding: ${KEYS}\nexport const SplitExpr`)
        const { code, stdout, stderr } = run({ 'split.js': src })
        assert.equal(code, 0, `${stdout}\n${stderr}`)
      })
      test('without it the report names the statement line, not the keyword line', () => {
        const { code, stderr } = run({ 'split.js': SPLIT })
        assert.equal(code, 1, stderr)
        assert.ok(/split\.js:3\s+class SplitExpr/.test(stderr), stderr)
      })
    })
  })

})
