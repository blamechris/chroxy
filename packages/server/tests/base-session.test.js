import { describe, it, beforeEach, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, utimesSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  BaseSession,
  DEFAULT_RESULT_TIMEOUT_MS,
  DEFAULT_HARD_TIMEOUT_MS,
  DEFAULT_STREAM_STALL_TIMEOUT_MS,
  BACKGROUND_SHELL_HARD_QUIESCE_MS,
  BASE_SESSION_OPT_KEYS,
  buildBaseSessionOpts,
} from '../src/base-session.js'
import { SkillsTrustStore, sha256Hex } from '../src/skills-trust.js'
import { AGENT_DESCRIPTION_MAX } from '../src/claude-stream-parser.js'
import { MAX_INPUT_CHARS } from '../src/redaction.js'

describe('BaseSession', () => {
  let session
  let emptySkillsDir

  beforeEach(() => {
    // Pin skillsDir + repoSkillsDir to empty temp dirs so the tests don't
    // pick up whatever lives in the developer's real ~/.chroxy/skills/ (#3067).
    // cwd: '/tmp' is also passed repoSkillsDir: null to bypass walk-up.
    emptySkillsDir = mkdtempSync(join(tmpdir(), 'chroxy-base-skills-'))
    session = new BaseSession({
      cwd: '/tmp',
      model: 'test-model',
      permissionMode: 'approve',
      skillsDir: emptySkillsDir,
      repoSkillsDir: null,
    })
  })

  afterEach(() => {
    if (emptySkillsDir) rmSync(emptySkillsDir, { recursive: true, force: true })
    emptySkillsDir = null
  })

  describe('constructor defaults', () => {
    it('sets cwd, model, permissionMode from options', () => {
      assert.equal(session.cwd, '/tmp')
      assert.equal(session.model, 'test-model')
      assert.equal(session.permissionMode, 'approve')
    })

    it('defaults cwd to process.cwd()', () => {
      const s = new BaseSession()
      assert.equal(s.cwd, process.cwd())
    })

    it('initializes state flags', () => {
      assert.equal(session._isBusy, false)
      assert.equal(session._processReady, false)
      assert.equal(session._messageCounter, 0)
      assert.equal(session._currentMessageId, null)
      assert.equal(session._destroying, false)
      assert.equal(session._activeAgents.size, 0)
      assert.equal(session._resultTimeout, null)
    })

    it('generates a 6-hex-char _messageIdPrefix per session (#3700)', () => {
      assert.match(session._messageIdPrefix, /^[0-9a-f]{6}$/, 'matches 6-hex format')
    })

    // #5288 / #5304: the configurable hard-quiesce opt must land in the field,
    // with the constant as default and an explicit 0 preserved (?? not ||).
    it('backgroundShellHardQuiesceMs: defaults to the constant when unset (#5288)', () => {
      const s = new BaseSession()
      assert.equal(s._backgroundShellHardQuiesceMs, BACKGROUND_SHELL_HARD_QUIESCE_MS)
    })

    it('backgroundShellHardQuiesceMs: explicit 0 disables (preserved, not defaulted) (#5288)', () => {
      const s = new BaseSession({ backgroundShellHardQuiesceMs: 0 })
      assert.equal(s._backgroundShellHardQuiesceMs, 0)
    })

    it('backgroundShellHardQuiesceMs: a positive value is applied verbatim (#5288)', () => {
      const s = new BaseSession({ backgroundShellHardQuiesceMs: 6 * 60 * 60 * 1000 })
      assert.equal(s._backgroundShellHardQuiesceMs, 6 * 60 * 60 * 1000)
    })

    it('each new BaseSession draws an independent _messageIdPrefix (#3700)', () => {
      // Each instance MUST call randomBytes(3) at construction so prefixes
      // are independent across server boots. Asserting strict uniqueness
      // would be probabilistic (16⁶ collision space — a 20-instance set
      // has ~1.2e-5 collision odds, low but non-zero — flaky in CI). Test
      // the deterministic invariant instead: every instance has the right
      // format and 20 instances produce >= 18 distinct values (the lower
      // bound passes for any reasonable RNG without ever flaking on a
      // legitimate collision).
      const prefixes = new Set()
      for (let i = 0; i < 20; i++) {
        const p = new BaseSession({ cwd: '/tmp', model: 't', permissionMode: 'approve' })._messageIdPrefix
        assert.match(p, /^[0-9a-f]{6}$/, `instance ${i} has well-formed prefix`)
        prefixes.add(p)
      }
      assert.ok(prefixes.size >= 18, `>= 18 distinct of 20 (got ${prefixes.size})`)
    })
  })

  describe('isRunning', () => {
    it('returns _isBusy', () => {
      assert.equal(session.isRunning, false)
      session._isBusy = true
      assert.equal(session.isRunning, true)
    })
  })

  describe('isReady', () => {
    it('returns true only when process is ready and not busy', () => {
      assert.equal(session.isReady, false)
      session._processReady = true
      assert.equal(session.isReady, true)
      session._isBusy = true
      assert.equal(session.isReady, false)
    })
  })

  describe('intentional-stop flag (#5375 — hoisted from the 3 providers)', () => {
    it('initializes disarmed', () => {
      assert.equal(new BaseSession()._intentionalStop, false)
    })

    it('markIntentionalStop arms it', () => {
      const s = new BaseSession()
      s.markIntentionalStop()
      assert.equal(s._intentionalStop, true)
    })

    it('_consumeIntentionalStop captures-and-clears in one step', () => {
      const s = new BaseSession()
      s.markIntentionalStop()
      // First consume returns the armed state AND disarms.
      assert.equal(s._consumeIntentionalStop(), true)
      assert.equal(s._intentionalStop, false)
      // Second consume sees the cleared state — the next natural exit is not
      // misread as a user stop.
      assert.equal(s._consumeIntentionalStop(), false)
    })

    it('_clearIntentionalStop disarms without reading (kept separate from consume so SDK catch-then-finally stays two-step)', () => {
      const s = new BaseSession()
      s.markIntentionalStop()
      s._clearIntentionalStop()
      assert.equal(s._intentionalStop, false)
      // Idempotent — a finally safety-net after the catch already consumed it.
      s._clearIntentionalStop()
      assert.equal(s._intentionalStop, false)
    })
  })

  describe('setModel', () => {
    it('returns false when busy', () => {
      session._isBusy = true
      assert.equal(session.setModel('new-model'), false)
    })

    it('returns false when model unchanged', () => {
      session.model = null
      assert.equal(session.setModel(null), false)
    })

    it('returns true and updates model when changed', () => {
      session.model = null
      const result = session.setModel('claude-sonnet-4-5-20250514')
      assert.equal(result, true)
      assert.equal(session.model, 'claude-sonnet-4-5-20250514')
    })
  })

  describe('setter hooks (#5374)', () => {
    it('setModel fires _onModelChanged once with the resolved model, only when it changes', () => {
      const s = new BaseSession()
      const calls = []
      s._onModelChanged = (m) => calls.push(m)
      s.model = null
      assert.equal(s.setModel('claude-sonnet-4-5-20250514'), true)
      assert.deepEqual(calls, [s.model], 'hook fired once with the resolved model')
      // No-op set (same model) must NOT fire the hook.
      assert.equal(s.setModel('claude-sonnet-4-5-20250514'), false)
      assert.equal(calls.length, 1, 'hook not fired on a no-op set')
      // Busy guard rejects → hook not fired.
      s._isBusy = true
      assert.equal(s.setModel('claude-opus-4-1-20250805'), false)
      assert.equal(calls.length, 1, 'hook not fired when busy guard rejects')
    })

    it('setPermissionMode fires _onPermissionModeChanged once with the mode, only when it changes', () => {
      const s = new BaseSession()
      const calls = []
      s._onPermissionModeChanged = (m) => calls.push(m)
      s.permissionMode = 'approve'
      assert.equal(s.setPermissionMode('plan'), true)
      assert.deepEqual(calls, ['plan'], 'hook fired once with the new mode')
      // Invalid mode rejected → hook not fired.
      assert.equal(s.setPermissionMode('bogus'), false)
      // No-op (same mode) → hook not fired.
      assert.equal(s.setPermissionMode('plan'), false)
      assert.equal(calls.length, 1, 'hook only fired on the real change')
    })
  })

  // #3185: per-session promptEvaluator toggle. Default is `false` so the
  // auto-evaluator chain (sub-tasks of #3068) is opt-in per session — the
  // manual `evaluate_draft` flow (PR #3089) is the existing behaviour and
  // continues to work regardless of this flag. Tests cover construction,
  // setter behaviour, and rejection of non-boolean inputs.
  describe('promptEvaluator (#3185)', () => {
    it('defaults to false when omitted from constructor opts', () => {
      const s = new BaseSession({
        cwd: '/tmp',
        skillsDir: emptySkillsDir,
        repoSkillsDir: null,
      })
      assert.equal(s.promptEvaluator, false)
    })

    it('coerces truthy / falsy constructor values to a strict boolean', () => {
      const a = new BaseSession({ promptEvaluator: true, skillsDir: emptySkillsDir, repoSkillsDir: null })
      const b = new BaseSession({ promptEvaluator: false, skillsDir: emptySkillsDir, repoSkillsDir: null })
      const c = new BaseSession({ promptEvaluator: 1, skillsDir: emptySkillsDir, repoSkillsDir: null })
      const d = new BaseSession({ promptEvaluator: undefined, skillsDir: emptySkillsDir, repoSkillsDir: null })
      assert.equal(a.promptEvaluator, true)
      assert.equal(b.promptEvaluator, false)
      // Strict boolean — truthy non-bools coerce, but the field is always
      // typeof 'boolean' so dashboard code can rely on JSON.stringify
      // emitting `true`/`false` rather than `1`/`null`.
      assert.equal(c.promptEvaluator, true)
      assert.equal(typeof c.promptEvaluator, 'boolean')
      assert.equal(d.promptEvaluator, false)
    })

    describe('setPromptEvaluator', () => {
      it('accepts boolean true and updates state', () => {
        assert.equal(session.promptEvaluator, false)
        const result = session.setPromptEvaluator(true)
        assert.equal(result, true)
        assert.equal(session.promptEvaluator, true)
      })

      it('accepts boolean false and updates state', () => {
        session.promptEvaluator = true
        const result = session.setPromptEvaluator(false)
        assert.equal(result, true)
        assert.equal(session.promptEvaluator, false)
      })

      it('returns false when value is unchanged (idempotent no-op)', () => {
        assert.equal(session.promptEvaluator, false)
        // Already false — setter reports "no change" so the session manager
        // can skip a state-file write on a redundant toggle.
        assert.equal(session.setPromptEvaluator(false), false)
      })

      it('rejects non-boolean inputs without mutating state', () => {
        // Strings, numbers, objects all fail-closed — defends against a
        // malformed WS payload that would otherwise flip the flag to a
        // truthy value the server can't reason about.
        for (const bad of ['true', 1, 0, null, undefined, {}, []]) {
          assert.equal(session.setPromptEvaluator(bad), false, `expected setPromptEvaluator(${JSON.stringify(bad)}) to return false`)
          assert.equal(session.promptEvaluator, false)
        }
      })
    })
  })

  // #3639: per-session promptEvaluatorSkipPattern. Mirrors the #3185
  // toggle's strict-validation pattern — the setter accepts a string
  // (compiled & verified as a real regex) or null/empty (clear), and
  // returns true when state changed so the WS handler knows whether
  // to broadcast.
  describe('promptEvaluatorSkipPattern (#3639)', () => {
    it('defaults to null when omitted from constructor opts', () => {
      const s = new BaseSession({
        cwd: '/tmp',
        skillsDir: emptySkillsDir,
        repoSkillsDir: null,
      })
      assert.equal(s.promptEvaluatorSkipPattern, null)
    })

    it('accepts a valid regex source from the constructor', () => {
      const s = new BaseSession({
        promptEvaluatorSkipPattern: '^lgtm$',
        skillsDir: emptySkillsDir,
        repoSkillsDir: null,
      })
      assert.equal(s.promptEvaluatorSkipPattern, '^lgtm$')
    })

    it('rejects a malformed regex source from the constructor (falls back to null)', () => {
      // Constructor must not throw on bad input — sessions might be
      // restored from a state file that contains an invalid pattern
      // (operator hand-edit, schema drift). Defaulting to null preserves
      // session creation; the runtime setter is where invalid input
      // surfaces an error to the operator.
      const s = new BaseSession({
        promptEvaluatorSkipPattern: '[unclosed',
        skillsDir: emptySkillsDir,
        repoSkillsDir: null,
      })
      assert.equal(s.promptEvaluatorSkipPattern, null)
    })

    describe('setPromptEvaluatorSkipPattern', () => {
      it('accepts a valid regex source and updates state', () => {
        assert.equal(session.promptEvaluatorSkipPattern, null)
        const result = session.setPromptEvaluatorSkipPattern('^ack$')
        assert.equal(result, true)
        assert.equal(session.promptEvaluatorSkipPattern, '^ack$')
      })

      it('clears when value is empty string', () => {
        session.promptEvaluatorSkipPattern = '^old$'
        const result = session.setPromptEvaluatorSkipPattern('')
        assert.equal(result, true)
        assert.equal(session.promptEvaluatorSkipPattern, null)
      })

      it('clears when value is null', () => {
        session.promptEvaluatorSkipPattern = '^old$'
        const result = session.setPromptEvaluatorSkipPattern(null)
        assert.equal(result, true)
        assert.equal(session.promptEvaluatorSkipPattern, null)
      })

      it('returns false when value is unchanged (idempotent no-op)', () => {
        assert.equal(session.setPromptEvaluatorSkipPattern(null), false)
        session.promptEvaluatorSkipPattern = '^same$'
        assert.equal(session.setPromptEvaluatorSkipPattern('^same$'), false)
      })

      it('rejects non-string non-null inputs without mutating state', () => {
        for (const bad of [42, true, false, {}, []]) {
          assert.equal(session.setPromptEvaluatorSkipPattern(bad), false,
            `expected setPromptEvaluatorSkipPattern(${JSON.stringify(bad)}) to return false`)
          assert.equal(session.promptEvaluatorSkipPattern, null)
        }
      })

      it('rejects malformed regex source without mutating state', () => {
        // Returning false (not throwing) lets the WS handler decide how
        // to surface the error — same pattern setPromptEvaluator uses
        // for non-boolean rejection.
        const result = session.setPromptEvaluatorSkipPattern('[unclosed')
        assert.equal(result, false)
        assert.equal(session.promptEvaluatorSkipPattern, null)
      })
    })
  })

  // #3209: runtime activate/deactivate of manual skills. The WS layer
  // (skill_activate / skill_deactivate handlers) calls these and uses
  // the boolean return to decide whether to broadcast.
  describe('activateSkill / deactivateSkill (#3209)', () => {
    let dir
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'chroxy-base-session-3209-'))
      // One auto skill (always loaded), two manual ones (off by default).
      writeFileSync(join(dir, 'auto-skill.md'), '# Auto\n\nalways on\n')
      writeFileSync(join(dir, 'manual-a.md'), '---\nactivation: manual\n---\n\nmanual A body\n')
      writeFileSync(join(dir, 'manual-b.md'), '---\nactivation: manual\n---\n\nmanual B body\n')
    })
    afterEach(() => {
      rmSync(dir, { recursive: true, force: true })
    })

    it('only auto skills load by default; manual ones stay off', () => {
      const s = new BaseSession({
        cwd: '/tmp',
        skillsDir: dir,
        repoSkillsDir: null,
      })
      const names = s._getSkills().map((sk) => sk.name).sort()
      assert.deepEqual(names, ['auto-skill'])
    })

    it('activateSkill flips a manual skill on and reloads the prompt context', () => {
      const s = new BaseSession({
        cwd: '/tmp',
        skillsDir: dir,
        repoSkillsDir: null,
      })
      const before = s._buildSystemPrompt()
      assert.ok(!before.includes('manual A body'), 'manual skill must not be in prompt before activation')

      const changed = s.activateSkill('manual-a')
      assert.equal(changed, true)
      assert.deepEqual(s.getActiveManualSkills(), ['manual-a'])
      const after = s._buildSystemPrompt()
      assert.ok(after.includes('manual A body'), 'manual skill must be in prompt after activation')
    })

    it('activateSkill is idempotent — second call returns false, no reload churn', () => {
      const s = new BaseSession({ cwd: '/tmp', skillsDir: dir, repoSkillsDir: null })
      assert.equal(s.activateSkill('manual-a'), true)
      assert.equal(s.activateSkill('manual-a'), false, 'second call returns false')
      assert.deepEqual(s.getActiveManualSkills(), ['manual-a'])
    })

    it('deactivateSkill flips a manual skill off and reloads', () => {
      const s = new BaseSession({
        cwd: '/tmp',
        skillsDir: dir,
        repoSkillsDir: null,
        activeManualSkills: ['manual-a'],
      })
      assert.ok(s._buildSystemPrompt().includes('manual A body'))

      const changed = s.deactivateSkill('manual-a')
      assert.equal(changed, true)
      assert.deepEqual(s.getActiveManualSkills(), [])
      assert.ok(!s._buildSystemPrompt().includes('manual A body'),
        'manual skill must be removed from prompt after deactivation')
    })

    it('deactivateSkill is idempotent on a not-currently-active name', () => {
      const s = new BaseSession({ cwd: '/tmp', skillsDir: dir, repoSkillsDir: null })
      assert.equal(s.deactivateSkill('manual-a'), false)
      assert.deepEqual(s.getActiveManualSkills(), [])
    })

    it('rejects empty / non-string names without mutating state', () => {
      const s = new BaseSession({ cwd: '/tmp', skillsDir: dir, repoSkillsDir: null })
      for (const bad of ['', null, undefined, 42, {}, []]) {
        assert.equal(s.activateSkill(bad), false)
        assert.equal(s.deactivateSkill(bad), false)
      }
      assert.deepEqual(s.getActiveManualSkills(), [])
    })

    // #3246: activateSkill must verify the name corresponds to a real
    // `activation: manual` skill on disk. Without this guard, typos
    // would land in `_activeManualSkills` permanently, the loader
    // would silently drop them, and the dashboard checkbox would
    // falsely report success while the model never sees the change.
    it('rejects unknown skill names without mutating state', () => {
      const s = new BaseSession({ cwd: '/tmp', skillsDir: dir, repoSkillsDir: null })
      assert.equal(s.activateSkill('does-not-exist'), false)
      assert.deepEqual(s.getActiveManualSkills(), [])
    })

    it('rejects auto-skill names (only manual ones can be toggled)', () => {
      const s = new BaseSession({ cwd: '/tmp', skillsDir: dir, repoSkillsDir: null })
      // 'auto-skill' exists but is not `activation: manual` — toggling
      // it makes no sense (it's always loaded).
      assert.equal(s.activateSkill('auto-skill'), false)
      assert.deepEqual(s.getActiveManualSkills(), [])
    })

    // #3209/#3246/#9826: the runtime-toggle gate reads the class's advertised
    // `capabilities.skillToggle`; BaseSession advertises none, so it is false.
    // Providers that rebuild the system prompt each turn (SdkSession, the BYOK
    // family) advertise true. Other providers' WS handlers reject the toggle
    // with `SKILL_TOGGLE_UNSUPPORTED`.
    it('supportsRuntimeSkillToggle defaults to false on BaseSession', () => {
      const s = new BaseSession({ cwd: '/tmp', skillsDir: dir, repoSkillsDir: null })
      assert.equal(s.supportsRuntimeSkillToggle(), false)
    })

    // #3253: a layered scan is exactly one `_loadSkills()` call —
    // that's the method that invokes loadActiveSkillsLayered. After
    // the refactor, validation no longer scans (it reads the cached
    // `_manualSkillNames` populated by the most-recent `_loadSkills`).
    // #5376: the layered scan moved to SkillsManager.loadSkills — activate /
    // deactivate now call it on the manager, not via session._loadSkills — so
    // spy there to count the real scans.
    function countScans(s) {
      const counts = { load: 0 }
      const mgr = s._skillsManager
      const origLoad = mgr.loadSkills.bind(mgr)
      mgr.loadSkills = function loadSpy(...args) {
        counts.load++
        return origLoad(...args)
      }
      return counts
    }

    it('activateSkill performs exactly one full layered scan in the success path (#3253)', () => {
      const s = new BaseSession({ cwd: '/tmp', skillsDir: dir, repoSkillsDir: null })
      const counts = countScans(s)

      const ok = s.activateSkill('manual-a')
      assert.equal(ok, true)
      assert.equal(counts.load, 1,
        `expected exactly one _loadSkills call on success — got ${counts.load} (was 2 before #3253: list + reload)`)
    })

    // #3253: deactivateSkill is symmetric — already a single scan
    // pre-fix (no validation step), but we lock that in with a regression
    // guard so a future "add validation symmetry" refactor doesn't
    // regress to two scans.
    it('deactivateSkill performs exactly one full layered scan (#3253)', () => {
      const s = new BaseSession({
        cwd: '/tmp',
        skillsDir: dir,
        repoSkillsDir: null,
        activeManualSkills: ['manual-a'],
      })
      const counts = countScans(s)

      const ok = s.deactivateSkill('manual-a')
      assert.equal(ok, true)
      assert.equal(counts.load, 1,
        `deactivateSkill must stay at one scan — got ${counts.load}`)
    })

    // #3253: invalid input (typo / auto-skill name) is the rare path.
    // The current implementation does ONE rollback scan after the
    // speculative add, so two _loadSkills calls total. This is
    // acceptable per the issue's "at most one in success path"
    // criterion — locked in here so a future "skip rollback" attempt
    // doesn't accidentally leave a bogus name in `_activeManualSkills`.
    it('activateSkill on a bogus name does not pollute the active set (#3253)', () => {
      const s = new BaseSession({ cwd: '/tmp', skillsDir: dir, repoSkillsDir: null })
      assert.equal(s.activateSkill('does-not-exist'), false)
      assert.deepEqual(s.getActiveManualSkills(), [])
      assert.equal(s.activateSkill('auto-skill'), false)
      assert.deepEqual(s.getActiveManualSkills(), [])
      // After a rejected activation, a real one still works — confirms
      // the rollback restored a clean state.
      assert.equal(s.activateSkill('manual-a'), true)
      assert.deepEqual(s.getActiveManualSkills(), ['manual-a'])
    })

    // #3248: mtime-keyed parse cache. activate/deactivate toggles
    // re-run _loadSkills() on every flip; without caching, every
    // file's body is re-read + re-parsed even when nothing on disk
    // changed. The cache stores the parsed result keyed by realpath
    // + mtime so toggles skip readFileSync / parseFrontmatter for
    // unchanged files.
    describe('skills parse cache (#3248)', () => {
      it('populates the parse cache at construction', () => {
        const s = new BaseSession({ cwd: '/tmp', skillsDir: dir, repoSkillsDir: null })
        assert.ok(s._skillsParseCache instanceof Map,
          '_skillsParseCache should be a Map')
        assert.ok(s._skillsParseCache.size >= 3,
          `expected at least 3 cached skills (auto, manual-a, manual-b) — got ${s._skillsParseCache.size}`)
        // Each cache entry should carry mtime + parsed body fields.
        for (const [path, entry] of s._skillsParseCache) {
          assert.equal(typeof entry.mtimeMs, 'number', `entry for ${path} missing mtimeMs`)
          assert.equal(typeof entry.body, 'string', `entry for ${path} missing body`)
          assert.ok('frontmatter' in entry, `entry for ${path} missing frontmatter`)
        }
      })

      it('invalidates cache when file mtime changes', () => {
        const s = new BaseSession({ cwd: '/tmp', skillsDir: dir, repoSkillsDir: null })

        // Bump mtime AHEAD by 5s to defeat any sub-second filesystem
        // mtime resolution. statSync.mtimeMs is in milliseconds, so
        // this is unambiguous across HFS+/APFS/ext4.
        const target = join(dir, 'manual-a.md')
        // Mutate body first so the new content is on disk.
        writeFileSync(target, '---\nactivation: manual\n---\n\nupdated A body\n')
        const future = new Date(Date.now() + 5000)
        utimesSync(target, future, future)

        const ok = s.activateSkill('manual-a')
        assert.equal(ok, true)
        const prompt = s._buildSystemPrompt()
        assert.ok(prompt.includes('updated A body'),
          'cache must invalidate on mtime change so the new body is in the prompt')
      })

      // #3248 acceptance criterion 4: a 100-skill toggle must be served from
      // the parse cache. This used to assert WALL-CLOCK time (`< 50ms`), which
      // failed a required check at 60.8ms on a saturated runner (#7041) and had
      // to be skipped on Windows outright (#7270, measured at 154ms there),
      // while a regression that merely doubled the work would still pass.
      // Assert the WORK instead: instrument the session's own parse-cache Map
      // and require that the steady-state toggle consults it for every skill,
      // hits every time, and re-parses nothing. Measured: 200 lookups, 200
      // hits, 0 re-parses. Deterministic, so it runs on Windows too.
      it('100-skill toggle is served entirely from the parse cache', () => {
        const big = mkdtempSync(join(tmpdir(), 'chroxy-3248-big-'))
        try {
          // Create 100 manual skills (off by default).
          for (let i = 0; i < 100; i++) {
            writeFileSync(
              join(big, `manual-${i}.md`),
              `---\nactivation: manual\n---\n\nSkill ${i} body content for benchmarking.\n`,
            )
          }
          const s = new BaseSession({ cwd: '/tmp', skillsDir: big, repoSkillsDir: null })
          // Warm: the first toggle exercises the hot path once.
          s.activateSkill('manual-0')
          s.deactivateSkill('manual-0')

          const cache = s._skillsParseCache
          let lookups = 0
          let hits = 0
          let reparses = 0
          const realGet = cache.get.bind(cache)
          const realSet = cache.set.bind(cache)
          cache.get = (key) => {
            lookups++
            const entry = realGet(key)
            if (entry) hits++
            return entry
          }
          cache.set = (key, value) => {
            reparses++
            return realSet(key, value)
          }

          s.activateSkill('manual-50')
          s.deactivateSkill('manual-50')

          assert.equal(reparses, 0, 'a steady-state toggle must not re-parse any skill')
          assert.ok(hits >= 100, `every one of the 100 skills must be served from the cache (hits: ${hits})`)
          assert.equal(hits, lookups, `every cache lookup must hit (lookups: ${lookups}, hits: ${hits})`)
        } finally {
          rmSync(big, { recursive: true, force: true })
        }
      })

      it('still records trust hashes correctly when cache is hot', () => {
        const trustDir = mkdtempSync(join(tmpdir(), 'chroxy-3248-trust-'))
        try {
          const trustStore = new SkillsTrustStore({
            filePath: join(trustDir, 'trust.json'),
            mode: 'warn',
          })
          const s = new BaseSession({
            cwd: '/tmp',
            skillsDir: dir,
            repoSkillsDir: null,
            trustStore,
          })

          // Force a cache-hit path by toggling. Trust store should
          // still see verifications (hashes already recorded at
          // construction; subsequent calls are 'verified' not 'recorded').
          s.activateSkill('manual-a')
          s.deactivateSkill('manual-a')

          // Both manual files should be in the trust store after the
          // active toggle (manual-a was active for one cycle).
          const records = trustStore._records
          const recordedSkills = Object.keys(records)
          assert.ok(recordedSkills.length > 0, 'trust store should have recorded hashes')
          for (const path of recordedSkills) {
            assert.ok(records[path].sha256, 'each record must carry a sha256')
            assert.ok(records[path].firstSeen, 'each record must carry firstSeen')
          }
        } finally {
          rmSync(trustDir, { recursive: true, force: true })
        }
      })
    })

    it('multiple toggles compose — A, then B, then A off — all reflected in prompt', () => {
      const s = new BaseSession({ cwd: '/tmp', skillsDir: dir, repoSkillsDir: null })
      s.activateSkill('manual-a')
      s.activateSkill('manual-b')
      let prompt = s._buildSystemPrompt()
      assert.ok(prompt.includes('manual A body'))
      assert.ok(prompt.includes('manual B body'))

      s.deactivateSkill('manual-a')
      prompt = s._buildSystemPrompt()
      assert.ok(!prompt.includes('manual A body'))
      assert.ok(prompt.includes('manual B body'))

      assert.deepEqual(s.getActiveManualSkills(), ['manual-b'])
    })
  })

  // #3252 — public getters for trust store + active manual skills set.
  // The settings handler used to reach into `_trustStore` /
  // `_activeManualSkills` directly. If those internals ever move (e.g.
  // wrapped in a layered manager, hoisted into SessionManager) the
  // direct reach turns into a silent no-op without a type error.
  describe('public getters (#3252)', () => {
    it('getTrustStore returns the wired trust store instance', () => {
      const trustDir = mkdtempSync(join(tmpdir(), 'chroxy-3252-trust-'))
      try {
        const trustStore = new SkillsTrustStore({
          filePath: join(trustDir, 'trust.json'),
          mode: 'warn',
        })
        const s = new BaseSession({
          cwd: '/tmp',
          skillsDir: emptySkillsDir,
          repoSkillsDir: null,
          trustStore,
        })
        assert.equal(s.getTrustStore(), trustStore,
          'getTrustStore should return the same instance passed at construction')
      } finally {
        rmSync(trustDir, { recursive: true, force: true })
      }
    })

    it('getTrustStore returns null when no trust store is wired', () => {
      const s = new BaseSession({
        cwd: '/tmp',
        skillsDir: emptySkillsDir,
        repoSkillsDir: null,
      })
      assert.equal(s.getTrustStore(), null,
        'getTrustStore returns null (not undefined) when trust is disabled')
    })

    it('getActiveManualSkillsRaw returns the underlying Set (not a copy)', () => {
      const s = new BaseSession({
        cwd: '/tmp',
        skillsDir: emptySkillsDir,
        repoSkillsDir: null,
        activeManualSkills: ['preset-a'],
      })
      const raw = s.getActiveManualSkillsRaw()
      assert.ok(raw instanceof Set, 'getActiveManualSkillsRaw must return a Set')
      assert.ok(raw.has('preset-a'))
      // Same identity contract as the issue describes — callers can use
      // `.has()` cheaply without rebuilding from the array form.
      assert.equal(raw, s._activeManualSkills,
        'returns the same Set instance (read-only contract — mutate via activate/deactivateSkill)')
    })

    it('getActiveManualSkillsRaw stays empty Set when no preset skills', () => {
      const s = new BaseSession({
        cwd: '/tmp',
        skillsDir: emptySkillsDir,
        repoSkillsDir: null,
      })
      const raw = s.getActiveManualSkillsRaw()
      assert.ok(raw instanceof Set)
      assert.equal(raw.size, 0)
    })
  })

  describe('setPermissionMode', () => {
    it('returns false for invalid modes', () => {
      assert.equal(session.setPermissionMode('invalid'), false)
    })

    it('rejects non-auto mode change when busy', () => {
      // #3729: only 'auto' is permitted to override the busy guard —
      // it's the panic-button that lets a user staring at a permission
      // prompt declare "approve everything" and have it actually take
      // effect. Other mode changes still defer until the turn settles.
      session._isBusy = true
      assert.equal(session.setPermissionMode('plan'), false)
      assert.equal(session.setPermissionMode('acceptEdits'), false)
    })

    it('allows auto mode change even when busy (panic button, #3729)', () => {
      session._isBusy = true
      session.permissionMode = 'approve'
      assert.equal(session.setPermissionMode('auto'), true)
      assert.equal(session.permissionMode, 'auto')
    })

    it('returns false when unchanged', () => {
      session.permissionMode = 'approve'
      assert.equal(session.setPermissionMode('approve'), false)
    })

    it('returns true and updates when changed', () => {
      assert.equal(session.setPermissionMode('auto'), true)
      assert.equal(session.permissionMode, 'auto')
    })

    it('accepts all valid modes', () => {
      for (const mode of ['approve', 'auto', 'plan', 'acceptEdits']) {
        session.permissionMode = 'other'
        assert.equal(session.setPermissionMode(mode), true)
      }
    })
  })

  describe('_clearMessageState', () => {
    it('resets busy and message state', () => {
      session._isBusy = true
      session._currentMessageId = 'msg-1'
      session._clearMessageState()
      assert.equal(session._isBusy, false)
      assert.equal(session._currentMessageId, null)
    })

    it('emits agent_completed for active agents', () => {
      const completed = []
      session.on('agent_completed', (e) => completed.push(e))
      session._activeAgents.set('a1', { toolUseId: 'a1' })
      session._activeAgents.set('a2', { toolUseId: 'a2' })
      session._clearMessageState()
      assert.equal(completed.length, 2)
      assert.deepEqual(completed.map(c => c.toolUseId), ['a1', 'a2'])
      assert.equal(session._activeAgents.size, 0)
    })

    // #7340 (review, S6): `removeAllListeners()` is the teardown chokepoint
    // every provider reaches (directly or via SessionManager), and the clear
    // added there had no test — deleting the line left the suite green.
    it('drops tracked agents on full teardown via removeAllListeners()', () => {
      session._activeAgents.set('a1', { toolUseId: 'a1' })
      session.removeAllListeners()
      assert.equal(session._activeAgents.size, 0)
    })

    // ...but a TARGETED removeAllListeners('foo') must not drain agent state,
    // for the same reason it must not drain the activity registry. Without
    // this, narrowing the guard to an unconditional clear would pass.
    it('does NOT drop tracked agents on a targeted removeAllListeners(event)', () => {
      session._activeAgents.set('a1', { toolUseId: 'a1' })
      session.removeAllListeners('agent_completed')
      assert.equal(session._activeAgents.size, 1)
    })

    it('clears result timeout', () => {
      session._resultTimeout = setTimeout(() => {}, 10000)
      session._clearMessageState()
      assert.equal(session._resultTimeout, null)
    })

    // #7340 (review): `description` rides out on `agent_spawned` and is
    // rendered by AgentMonitorPanel and the mobile SettingsBar. The tool-input
    // path was clamped by the parser, but `task_started` is a SECOND producer
    // feeding the same field from provider-supplied text, and the wire schema
    // (`description: z.string().optional()`) has no max — so nothing
    // downstream would have caught an unbounded value either. Clamped at the
    // one choke point every producer goes through.
    it('clamps a subagent description to the shared cap, whichever producer supplied it', () => {
      const spawned = []
      session.on('agent_spawned', (e) => spawned.push(e))
      session._trackAgent({ toolUseId: 'a1', description: 'x'.repeat(5000) })
      assert.equal(spawned.length, 1)
      assert.equal(spawned[0].description.length, AGENT_DESCRIPTION_MAX)
      // ...and the record the sweep reads carries the clamped value too, not
      // the raw one — otherwise the cap would be cosmetic at the emit only.
      assert.equal(session._activeAgents.get('a1').description.length, AGENT_DESCRIPTION_MAX)
    })

    it('leaves a short description untouched (the clamp is not a truncate-always)', () => {
      const spawned = []
      session.on('agent_spawned', (e) => spawned.push(e))
      session._trackAgent({ toolUseId: 'a2', description: 'Probe sleep test' })
      assert.equal(spawned[0].description, 'Probe sleep test')
    })

    // #7340: `background` is the best-known value; `backgroundConfirmed` is
    // the one the sweep reads, and only `task_started` (authoritative) may set
    // it. Collapsing the two is what would exempt an agent that has no
    // terminal signal.
    it('records a requested backgrounding without confirming it', () => {
      session._trackAgent({ toolUseId: 'a1', description: 'd', background: true })
      assert.equal(session._activeAgents.get('a1').background, true)
      assert.equal(session._activeAgents.get('a1').backgroundConfirmed, false)
    })

    it('confirms a backgrounding announced by an authoritative signal', () => {
      session._trackAgent({ toolUseId: 'a1', description: 'd', background: true, authoritative: true })
      assert.equal(session._activeAgents.get('a1').backgroundConfirmed, true)
    })

    it('lets an authoritative signal upgrade a record the tool input registered', () => {
      session._trackAgent({ toolUseId: 'a1', description: 'd', background: false })
      session._trackAgent({ toolUseId: 'a1', description: 'd', background: true, authoritative: true })
      assert.equal(session._activeAgents.get('a1').background, true)
      assert.equal(session._activeAgents.get('a1').backgroundConfirmed, true)
    })

    // The direction that matters now the flag is consumed: the model ASKED for
    // a backgrounded subagent, the provider ran it in the foreground. Before
    // #7340 the upgrade was an OR and `false` could never overwrite `true`,
    // which would have exempted a foreground agent from the sweep it needs.
    it('lets an authoritative signal correct a requested backgrounding DOWNWARD', () => {
      session._trackAgent({ toolUseId: 'a1', description: 'd', background: true })
      // `is_backgrounded` is ABSENT on a foreground spawn, so the producer
      // passes `background: false` here.
      session._trackAgent({ toolUseId: 'a1', description: 'd', background: false, authoritative: true })
      assert.equal(session._activeAgents.get('a1').background, false)
      assert.equal(session._activeAgents.get('a1').backgroundConfirmed, false)
    })

    // ...but a NON-authoritative signal still may not undo a confirmation,
    // because the two producers can land in either order and the tool input
    // carries no news when it disagrees.
    it('does not let the tool input undo a confirmed backgrounding', () => {
      session._trackAgent({ toolUseId: 'a1', description: 'd', background: true, authoritative: true })
      session._trackAgent({ toolUseId: 'a1', description: 'd', background: false })
      assert.equal(session._activeAgents.get('a1').background, true)
      assert.equal(session._activeAgents.get('a1').backgroundConfirmed, true)
    })

    it('re-registering never emits a second agent_spawned, whichever order', () => {
      const spawned = []
      session.on('agent_spawned', (e) => spawned.push(e))
      session._trackAgent({ toolUseId: 'a1', description: 'd', background: true, authoritative: true })
      session._trackAgent({ toolUseId: 'a1', description: 'd', background: false })
      assert.equal(spawned.length, 1)
    })

    // #7340: `_completeAgents` is the ONE drain, shared by the turn-end sweep
    // and by the provider-death sites that cannot reach it.
    it('_completeAgents() drains everything — the death-path default', () => {
      const completed = []
      session.on('agent_completed', (e) => completed.push(e))
      session._activeAgents.set('bg', { toolUseId: 'bg', background: true, backgroundConfirmed: true })
      session._activeAgents.set('fg', { toolUseId: 'fg' })
      session._completeAgents()
      assert.deepEqual(completed.map(c => c.toolUseId).sort(), ['bg', 'fg'])
      assert.equal(session._activeAgents.size, 0)
    })

    it('_completeAgents({ exempt }) spares exactly the ids it is given', () => {
      const completed = []
      session.on('agent_completed', (e) => completed.push(e))
      session._activeAgents.set('bg', { toolUseId: 'bg', background: true, backgroundConfirmed: true })
      session._activeAgents.set('fg', { toolUseId: 'fg' })
      session._completeAgents({ exempt: new Set(['bg']) })
      assert.deepEqual(completed.map(c => c.toolUseId), ['fg'])
      assert.deepEqual([...session._activeAgents.keys()], ['bg'])
    })

    // #7340: the drain keys off the MAP KEY, like the sweep it replaced.
    it('_completeAgents() drains by map key even when the record has drifted', () => {
      const completed = []
      session.on('agent_completed', (e) => completed.push(e))
      session._activeAgents.set('key-id', { toolUseId: 'stale-field-id' })
      session._completeAgents()
      assert.deepEqual(completed.map(c => c.toolUseId), ['key-id'])
      assert.equal(session._activeAgents.size, 0)
    })

    // #7340: `getActiveAgents()` re-seeds a client after a history replay
    // wiped its badge list. It must carry the three fields event-normalizer
    // puts on the wire and NOT the server-side bookkeeping, or internal flags
    // start leaking to clients through a path nobody is watching.
    it('getActiveAgents() projects only the wire fields', () => {
      session._trackAgent({ toolUseId: 'a1', description: 'Probe', background: true, authoritative: true, startedAt: 1234 })
      assert.deepEqual(session.getActiveAgents(), [
        { toolUseId: 'a1', description: 'Probe', startedAt: 1234 },
      ])
    })

    it('getActiveAgents() is empty when nothing is tracked', () => {
      assert.deepEqual(session.getActiveAgents(), [])
    })

    // A mixed set, in insertion order — the re-seed replays the whole live list
    // to a reconnecting client, so both the foreground and the backgrounded
    // agent must ride out, and neither may carry the internal flags.
    it('getActiveAgents() projects a mixed set in insertion order', () => {
      session._trackAgent({ toolUseId: 'fg', description: 'Foreground', startedAt: 1 })
      session._trackAgent({ toolUseId: 'bg', description: 'Backgrounded', background: true, authoritative: true, startedAt: 2 })
      assert.deepEqual(session.getActiveAgents(), [
        { toolUseId: 'fg', description: 'Foreground', startedAt: 1 },
        { toolUseId: 'bg', description: 'Backgrounded', startedAt: 2 },
      ])
    })

    // #7340: the sweep is total by DEFAULT and narrowed only by an explicit
    // opt-in, because all but two of this method's call sites are a provider
    // that died. The pair below is the whole contract: one asserts the
    // exemption exists, the other asserts it does not leak to the default.
    // Without the second, deleting the `turnEndedCleanly` guard entirely (so
    // every path exempts) would still pass.
    it('spares a confirmed-backgrounded agent when the provider ended the turn itself', () => {
      const completed = []
      session.on('agent_completed', (e) => completed.push(e))
      session._activeAgents.set('bg', { toolUseId: 'bg', background: true, backgroundConfirmed: true })
      session._activeAgents.set('fg', { toolUseId: 'fg', background: false })
      session._clearMessageState({ turnEndedCleanly: true })
      assert.deepEqual(completed.map(c => c.toolUseId), ['fg'], 'the foreground agent is still an orphan')
      assert.deepEqual([...session._activeAgents.keys()], ['bg'], 'the backgrounded agent outlives its turn')
    })

    it('sweeps a confirmed-backgrounded agent anyway when the provider died', () => {
      const completed = []
      session.on('agent_completed', (e) => completed.push(e))
      session._activeAgents.set('bg', { toolUseId: 'bg', background: true, backgroundConfirmed: true })
      // No opts — the default every death path takes. `task_notification` can
      // never arrive now, so keeping it would pin the session as working for
      // the rest of the daemon's life.
      session._clearMessageState()
      assert.deepEqual(completed.map(c => c.toolUseId), ['bg'])
      assert.equal(session._activeAgents.size, 0)
    })

    // #7340: the model's `run_in_background` is a REQUEST. Only the provider's
    // own `task_started` confirms it — and that same event is the evidence
    // that this build emits task lifecycle messages at all, i.e. that a
    // terminal `task_notification` can ever arrive. An unconfirmed agent has
    // no other finalizer, so exempting it strands it.
    it('does NOT spare an agent whose backgrounding was only requested, not confirmed', () => {
      const completed = []
      session.on('agent_completed', (e) => completed.push(e))
      session._activeAgents.set('req', { toolUseId: 'req', background: true, backgroundConfirmed: false })
      session._clearMessageState({ turnEndedCleanly: true })
      assert.deepEqual(completed.map(c => c.toolUseId), ['req'])
      assert.equal(session._activeAgents.size, 0)
    })

    it('sweeps an agent the model abandoned mid-turn', () => {
      const completed = []
      session.on('agent_completed', (e) => completed.push(e))
      session._activeAgents.set('fg', { toolUseId: 'fg', background: false })
      session._activeAgents.set('legacy', { toolUseId: 'legacy' }) // no flag at all
      session._clearMessageState()
      assert.deepEqual(completed.map(c => c.toolUseId).sort(), ['fg', 'legacy'])
      assert.equal(session._activeAgents.size, 0)
    })

    // A record predating the two flags (or from a provider that never sets
    // them) must not be spared by a clean turn end either — `undefined` is not
    // a confirmation.
    it('sweeps a flagless legacy agent even on a clean turn end', () => {
      const completed = []
      session.on('agent_completed', (e) => completed.push(e))
      session._activeAgents.set('legacy', { toolUseId: 'legacy' })
      session._clearMessageState({ turnEndedCleanly: true })
      assert.deepEqual(completed.map(c => c.toolUseId), ['legacy'])
      assert.equal(session._activeAgents.size, 0)
    })

    it('sweeps foreground and backgrounded agents alike when the provider died', () => {
      const completed = []
      session.on('agent_completed', (e) => completed.push(e))
      session._activeAgents.set('fg', { toolUseId: 'fg', background: false })
      session._activeAgents.set('bg', { toolUseId: 'bg', background: true, backgroundConfirmed: true })
      session._clearMessageState()
      assert.deepEqual(completed.map(c => c.toolUseId).sort(), ['bg', 'fg'])
      assert.equal(session._activeAgents.size, 0)
    })

    // #7340: the surviving set is handed to the activity registry's turn-end
    // reset so the two surfaces cannot disagree. Asserted through the registry
    // rather than by spying on the call, so a change that passes the right set
    // to the wrong place still fails.
    // Driven through `_trackAgent` rather than by poking the maps, because the
    // registry learns "this outlives its turn" from that call — a test that
    // hand-seeds both sides would pass with the notification deleted.
    it('keeps a spared agent\'s Control Room node alive through the turn-end reset', () => {
      session._trackAgent({ toolUseId: 'bg', description: 'probe', background: true, authoritative: true })
      session._trackAgent({ toolUseId: 'fg', description: 'other' })
      session._clearMessageState({ turnEndedCleanly: true })
      assert.ok(session._activity.getEntry('bg'), 'the spared agent keeps its activity node')
      assert.equal(session._activity.getEntry('bg').status, 'running')
      assert.equal(session._activity.getEntry('fg'), null, 'the swept agent does not')
    })

    it('ends a spared agent\'s node when the provider died instead', () => {
      session._trackAgent({ toolUseId: 'bg', description: 'probe', background: true, authoritative: true })
      session._clearMessageState()
      assert.equal(session._activity.getEntry('bg'), null)
    })

    // #7340 (review): the orphan sweep fabricates a `tool_result` with
    // `isError: true` for every unresolved `tool_start`. A backgrounded
    // subagent that has not reported back looks exactly like an orphan — so
    // the client was told it had FAILED while it was running fine, and the
    // synthetic result terminated its activity node on the way past, making
    // the registry carve-out inert.
    it('does not fabricate a failed tool_result for a spared subagent', () => {
      const results = []
      session.on('tool_result', (r) => results.push(r))
      session._trackAgent({ toolUseId: 'bg', description: 'probe', background: true, authoritative: true })
      session._inFlightToolStarts.set('bg', { tool: 'Agent' })
      session._clearMessageState({ turnEndedCleanly: true })
      assert.deepEqual(results, [], 'a running subagent is not an orphan')
      assert.equal(session._inFlightToolStarts.size, 1, 'its tool_start stays in flight')
    })

    it('DOES sweep the same orphan when the provider died', () => {
      const results = []
      session.on('tool_result', (r) => results.push(r))
      session._trackAgent({ toolUseId: 'bg', description: 'probe', background: true, authoritative: true })
      session._inFlightToolStarts.set('bg', { tool: 'Agent' })
      session._clearMessageState()
      assert.equal(results.length, 1)
      assert.equal(results[0].isError, true)
      assert.equal(session._inFlightToolStarts.size, 0)
    })

    // A normal orphan is still swept on a clean turn end — otherwise the
    // exemption above would have disabled #4628 wholesale.
    it('still sweeps a NON-agent orphan tool_start on a clean turn end', () => {
      const results = []
      session.on('tool_result', (r) => results.push(r))
      session._inFlightToolStarts.set('t1', { tool: 'Grep' })
      session._clearMessageState({ turnEndedCleanly: true })
      assert.equal(results.length, 1)
      assert.equal(results[0].toolUseId, 't1')
      assert.equal(session._inFlightToolStarts.size, 0)
    })

    // #7340 (review, N8): the sweep keys off the MAP KEY, not the record's
    // `toolUseId` field. The old code ended in an unconditional `clear()`, so a
    // record whose field had drifted from its key was still removed; an
    // iteration that deletes by the FIELD would leak the entry forever and
    // complete the wrong id.
    it('sweeps by map key even when the record\'s toolUseId field has drifted', () => {
      const completed = []
      session.on('agent_completed', (e) => completed.push(e))
      session._activeAgents.set('key-id', { toolUseId: 'stale-field-id' })
      session._clearMessageState()
      assert.deepEqual(completed.map(c => c.toolUseId), ['key-id'])
      assert.equal(session._activeAgents.size, 0, 'the entry must not survive the sweep')
    })
  })

  describe('EventEmitter', () => {
    it('is an EventEmitter', () => {
      assert.equal(typeof session.on, 'function')
      assert.equal(typeof session.emit, 'function')
    })
  })

  describe('_buildSystemPrompt', () => {
    it('returns empty string when no skills are loaded', () => {
      session._skillsText = ''
      assert.equal(session._buildSystemPrompt(), '')
    })

    it('returns formatted skills text when skills are loaded', () => {
      session._skillsText = '# Skill: foo\n\nbody text'
      const out = session._buildSystemPrompt()
      assert.ok(out.includes('body text'))
    })
  })

  // #3805: opt-in Chroxy context hint. When enabled, a short paragraph
  // telling the model it's running inside Chroxy is prepended to the
  // system prompt so it can adjust output (narrower code blocks, no
  // wide ASCII diagrams) for mobile clients.
  describe('chroxyContextHint (#3805)', () => {
    it('defaults to false when omitted from constructor opts', () => {
      const s = new BaseSession({
        cwd: '/tmp',
        skillsDir: emptySkillsDir,
        repoSkillsDir: null,
      })
      assert.equal(s.chroxyContextHint, false)
    })

    it('coerces truthy / falsy constructor values to a strict boolean', () => {
      const a = new BaseSession({ chroxyContextHint: true, skillsDir: emptySkillsDir, repoSkillsDir: null })
      const b = new BaseSession({ chroxyContextHint: false, skillsDir: emptySkillsDir, repoSkillsDir: null })
      const c = new BaseSession({ chroxyContextHint: 1, skillsDir: emptySkillsDir, repoSkillsDir: null })
      const d = new BaseSession({ chroxyContextHint: undefined, skillsDir: emptySkillsDir, repoSkillsDir: null })
      assert.equal(a.chroxyContextHint, true)
      assert.equal(b.chroxyContextHint, false)
      assert.equal(c.chroxyContextHint, true)
      assert.equal(typeof c.chroxyContextHint, 'boolean')
      assert.equal(d.chroxyContextHint, false)
    })

    describe('_buildSystemPrompt with hint', () => {
      it('returns empty string when hint is OFF and no skills loaded (default OFF — byte-identical to pre-#3805)', () => {
        session._skillsText = ''
        assert.equal(session.chroxyContextHint, false)
        assert.equal(session._buildSystemPrompt(), '')
      })

      it('prepends the Chroxy hint paragraph when flag is ON and no skills loaded', () => {
        session._skillsText = ''
        session.chroxyContextHint = true
        const out = session._buildSystemPrompt()
        assert.ok(out.length > 0, 'hint paragraph is non-empty')
        assert.ok(/Chroxy/.test(out), `expected output to mention "Chroxy": ${out}`)
        assert.ok(/mobile/i.test(out), `expected hint to mention mobile context: ${out}`)
      })

      it('prepends hint BEFORE skills text when both are present (skills not overwritten)', () => {
        session._skillsText = '# Skill: foo\n\nbody text'
        session.chroxyContextHint = true
        const out = session._buildSystemPrompt()
        const hintIdx = out.indexOf('Chroxy')
        const skillsIdx = out.indexOf('body text')
        assert.ok(hintIdx >= 0, 'hint present')
        assert.ok(skillsIdx >= 0, 'skills text still present (not overwritten)')
        assert.ok(hintIdx < skillsIdx, `hint should precede skills text (hint at ${hintIdx}, skills at ${skillsIdx})`)
      })

      it('leaves skills text byte-identical when hint is OFF (no observable change for existing users)', () => {
        session._skillsText = '# Skill: foo\n\nbody text'
        // Compare with the existing pre-#3805 behaviour: skills text only.
        const out = session._buildSystemPrompt()
        assert.equal(out, '# Skill: foo\n\nbody text')
        assert.ok(!out.includes('Chroxy'), 'no Chroxy hint when flag is OFF')
      })
    })

    describe('setChroxyContextHint', () => {
      it('accepts boolean true and updates state', () => {
        assert.equal(session.chroxyContextHint, false)
        const result = session.setChroxyContextHint(true)
        assert.equal(result, true)
        assert.equal(session.chroxyContextHint, true)
      })

      it('accepts boolean false and updates state', () => {
        session.chroxyContextHint = true
        const result = session.setChroxyContextHint(false)
        assert.equal(result, true)
        assert.equal(session.chroxyContextHint, false)
      })

      it('returns false when value is unchanged (idempotent no-op)', () => {
        assert.equal(session.chroxyContextHint, false)
        assert.equal(session.setChroxyContextHint(false), false)
      })

      it('rejects non-boolean inputs without mutating state', () => {
        for (const bad of ['true', 1, 0, null, undefined, {}, []]) {
          assert.equal(session.setChroxyContextHint(bad), false, `expected setChroxyContextHint(${JSON.stringify(bad)}) to return false`)
          assert.equal(session.chroxyContextHint, false)
        }
      })
    })
  })

  // #4660: per-session user-authored preamble. Free-text string prepended
  // to the system prompt every turn so the user can pre-load context
  // (style rules, stack notes, response format) without retyping it.
  describe('sessionPreamble (#4660)', () => {
    it('defaults to empty string when omitted from constructor opts', () => {
      const s = new BaseSession({
        cwd: '/tmp',
        skillsDir: emptySkillsDir,
        repoSkillsDir: null,
      })
      assert.equal(s.sessionPreamble, '')
    })

    it('coerces non-string constructor values to empty string', () => {
      for (const bad of [123, true, null, undefined, {}, []]) {
        const s = new BaseSession({ sessionPreamble: bad, skillsDir: emptySkillsDir, repoSkillsDir: null })
        assert.equal(s.sessionPreamble, '', `expected non-string ${JSON.stringify(bad)} → ''`)
      }
    })

    it('trims whitespace on construction', () => {
      const s = new BaseSession({ sessionPreamble: '   hello world   ', skillsDir: emptySkillsDir, repoSkillsDir: null })
      assert.equal(s.sessionPreamble, 'hello world')
    })

    it('treats whitespace-only as empty string', () => {
      const s = new BaseSession({ sessionPreamble: '   \n\t  ', skillsDir: emptySkillsDir, repoSkillsDir: null })
      assert.equal(s.sessionPreamble, '')
    })

    it('caps over-length input at SESSION_PREAMBLE_MAX_LENGTH (4000 chars)', () => {
      const huge = 'x'.repeat(5000)
      const s = new BaseSession({ sessionPreamble: huge, skillsDir: emptySkillsDir, repoSkillsDir: null })
      assert.equal(s.sessionPreamble.length, 4000)
    })

    describe('_buildSystemPrompt with preamble', () => {
      it('returns empty string when preamble is empty and hint is OFF (byte-identical to pre-#4660)', () => {
        session._skillsText = ''
        assert.equal(session.sessionPreamble, '')
        assert.equal(session.chroxyContextHint, false)
        assert.equal(session._buildSystemPrompt(), '')
      })

      it('returns just the preamble when set and hint is OFF and no skills', () => {
        session._skillsText = ''
        session.sessionPreamble = 'always use bullet points'
        assert.equal(session._buildSystemPrompt(), 'always use bullet points')
      })

      it('puts preamble BEFORE chroxy hint when both are present', () => {
        session._skillsText = ''
        session.sessionPreamble = 'always use bullet points'
        session.chroxyContextHint = true
        const out = session._buildSystemPrompt()
        const preIdx = out.indexOf('always use bullet points')
        const hintIdx = out.indexOf('Chroxy')
        assert.ok(preIdx >= 0 && hintIdx >= 0)
        assert.ok(preIdx < hintIdx, `preamble should precede chroxy hint (preamble at ${preIdx}, hint at ${hintIdx})`)
      })

      it('puts preamble BEFORE skills text when both are present (skills not overwritten)', () => {
        session._skillsText = '# Skill: foo\n\nbody text'
        session.sessionPreamble = 'always use bullet points'
        const out = session._buildSystemPrompt()
        const preIdx = out.indexOf('always use bullet points')
        const skillsIdx = out.indexOf('body text')
        assert.ok(preIdx >= 0 && skillsIdx >= 0)
        assert.ok(preIdx < skillsIdx)
      })

      it('full ordering — preamble, then hint, then skills', () => {
        session._skillsText = '# Skill: foo\n\nbody text'
        session.sessionPreamble = 'always use bullet points'
        session.chroxyContextHint = true
        const out = session._buildSystemPrompt()
        const preIdx = out.indexOf('always use bullet points')
        const hintIdx = out.indexOf('Chroxy')
        const skillsIdx = out.indexOf('body text')
        assert.ok(preIdx < hintIdx && hintIdx < skillsIdx,
          `expected preamble (${preIdx}) < hint (${hintIdx}) < skills (${skillsIdx})`)
      })

      it('byte-identical to pre-#4660 when preamble is empty (skills only)', () => {
        session._skillsText = '# Skill: foo\n\nbody text'
        const out = session._buildSystemPrompt()
        assert.equal(out, '# Skill: foo\n\nbody text')
      })

      it('joins multiple non-empty layers with double-newline', () => {
        session._skillsText = 'SKILL'
        session.sessionPreamble = 'PRE'
        session.chroxyContextHint = false
        assert.equal(session._buildSystemPrompt(), 'PRE\n\nSKILL')
      })
    })

    describe('setSessionPreamble', () => {
      it('accepts a string and updates state', () => {
        assert.equal(session.sessionPreamble, '')
        const result = session.setSessionPreamble('hello')
        assert.equal(result, true)
        assert.equal(session.sessionPreamble, 'hello')
      })

      it('accepts empty string to clear', () => {
        session.sessionPreamble = 'something'
        const result = session.setSessionPreamble('')
        assert.equal(result, true)
        assert.equal(session.sessionPreamble, '')
      })

      it('trims input on set', () => {
        const result = session.setSessionPreamble('   trimmed   ')
        assert.equal(result, true)
        assert.equal(session.sessionPreamble, 'trimmed')
      })

      it('returns false when the trimmed value is unchanged (idempotent no-op)', () => {
        session.sessionPreamble = 'hello'
        assert.equal(session.setSessionPreamble('hello'), false)
        assert.equal(session.setSessionPreamble('  hello  '), false, 'whitespace-only differences should not count as a change')
      })

      it('rejects non-string inputs without mutating state', () => {
        session.sessionPreamble = 'existing'
        for (const bad of [123, true, null, undefined, {}, []]) {
          assert.equal(session.setSessionPreamble(bad), false, `expected setSessionPreamble(${JSON.stringify(bad)}) to return false`)
          assert.equal(session.sessionPreamble, 'existing')
        }
      })

      it('caps over-length input at SESSION_PREAMBLE_MAX_LENGTH', () => {
        const huge = 'y'.repeat(5000)
        const result = session.setSessionPreamble(huge)
        assert.equal(result, true)
        assert.equal(session.sessionPreamble.length, 4000)
      })
    })
  })

  describe('_getSkills', () => {
    it('returns empty array by default (no skills loaded)', () => {
      assert.deepEqual(session._getSkills(), [])
    })

    it('returns cached skills when set', () => {
      // #5376: skills state lives on the manager; set it there (the session
      // exposes `_skills` as a read-through getter).
      session._skillsManager._skills = [{ name: 'a', body: 'x', description: 'x' }]
      const out = session._getSkills()
      assert.equal(out.length, 1)
      assert.equal(out[0].name, 'a')
    })
  })

  // -------------------------------------------------------------------------
  // Skills v2 frontmatter consumers (#3198, #3199, #3200) — wiring through
  // BaseSession's constructor into the loader.
  // -------------------------------------------------------------------------

  describe('provider gating (#3198)', () => {
    let skillsDir
    beforeEach(() => { skillsDir = mkdtempSync(join(tmpdir(), 'chroxy-bs-prov-')) })
    afterEach(() => { rmSync(skillsDir, { recursive: true, force: true }) })

    it('provider id flows from constructor into the skills loader filter', () => {
      writeFileSync(join(skillsDir, 'codex-only.md'), '---\nname: codex-only\nproviders: [codex]\n---\nbody\n')
      writeFileSync(join(skillsDir, 'shared.md'), '# shared\n\nbody\n')

      const sdkSession = new BaseSession({
        cwd: '/tmp',
        provider: 'claude-sdk',
        skillsDir,
        repoSkillsDir: null,
      })
      assert.deepEqual(sdkSession._getSkills().map((s) => s.name), ['shared'])

      const codexSession = new BaseSession({
        cwd: '/tmp',
        provider: 'codex',
        skillsDir,
        repoSkillsDir: null,
      })
      assert.deepEqual(codexSession._getSkills().map((s) => s.name).sort(), ['codex-only', 'shared'])
    })
  })

  describe('manual activation (#3199)', () => {
    let skillsDir
    beforeEach(() => { skillsDir = mkdtempSync(join(tmpdir(), 'chroxy-bs-act-')) })
    afterEach(() => { rmSync(skillsDir, { recursive: true, force: true }) })

    it('manual skills are off by default', () => {
      writeFileSync(join(skillsDir, 'manual.md'), '---\nname: manual\nactivation: manual\n---\nbody\n')
      writeFileSync(join(skillsDir, 'auto.md'), '# auto\n\nbody\n')

      const s = new BaseSession({ cwd: '/tmp', skillsDir, repoSkillsDir: null })
      assert.deepEqual(s._getSkills().map((sk) => sk.name), ['auto'])
    })

    it('activeManualSkills set in the constructor activates manual skills', () => {
      writeFileSync(join(skillsDir, 'manual.md'), '---\nname: manual\nactivation: manual\n---\nbody\n')

      const s = new BaseSession({
        cwd: '/tmp',
        skillsDir,
        repoSkillsDir: null,
        activeManualSkills: new Set(['manual']),
      })
      assert.deepEqual(s._getSkills().map((sk) => sk.name), ['manual'])
    })

    it('activeManualSkills as an array is also accepted', () => {
      writeFileSync(join(skillsDir, 'manual.md'), '---\nname: manual\nactivation: manual\n---\nbody\n')

      const s = new BaseSession({
        cwd: '/tmp',
        skillsDir,
        repoSkillsDir: null,
        activeManualSkills: ['manual'],
      })
      assert.deepEqual(s._getSkills().map((sk) => sk.name), ['manual'])
    })

    it('exposes an _activeManualSkills Set for the future toggle handler (#3209)', () => {
      const s = new BaseSession({
        cwd: '/tmp',
        skillsDir,
        repoSkillsDir: null,
        activeManualSkills: ['x', 'y'],
      })
      assert.ok(s._activeManualSkills instanceof Set)
      assert.ok(s._activeManualSkills.has('x'))
      assert.ok(s._activeManualSkills.has('y'))
    })
  })

  describe('per-skill injection (#3200)', () => {
    let skillsDir
    beforeEach(() => { skillsDir = mkdtempSync(join(tmpdir(), 'chroxy-bs-inj-')) })
    afterEach(() => { rmSync(skillsDir, { recursive: true, force: true }) })

    it('claude-sdk session: append-mode skill goes to system prompt, prepend-mode skill goes to first user message', () => {
      writeFileSync(join(skillsDir, 'sys.md'), '---\nname: sys\ninjection: append\n---\nappend body\n')
      writeFileSync(join(skillsDir, 'pre.md'), '---\nname: pre\ninjection: prepend\n---\nprepend body\n')

      const s = new BaseSession({
        cwd: '/tmp',
        provider: 'claude-sdk',
        skillsDir,
        repoSkillsDir: null,
      })

      const sys = s._buildSystemPrompt()
      const pre = s._buildPrependPrompt()

      assert.ok(sys.includes('append body'), 'append skill should be in the system prompt')
      assert.ok(!sys.includes('prepend body'), 'prepend skill should NOT be in the system prompt')
      assert.ok(pre.includes('prepend body'), 'prepend skill should be in the prepend bucket')
      assert.ok(!pre.includes('append body'), 'append skill should NOT be in the prepend bucket')
    })

    it('codex session: bare skills default to prepend (provider default)', () => {
      writeFileSync(join(skillsDir, 'a.md'), '# a\n\nbody\n')

      const s = new BaseSession({
        cwd: '/tmp',
        provider: 'codex',
        skillsDir,
        repoSkillsDir: null,
      })

      assert.equal(s._buildSystemPrompt(), '', 'no skills in system bucket on codex by default')
      const pre = s._buildPrependPrompt()
      assert.ok(pre.length > 0)
      assert.ok(pre.includes('body'))
    })

    it('claude-sdk session: bare skills default to append (provider default)', () => {
      writeFileSync(join(skillsDir, 'a.md'), '# a\n\nbody\n')

      const s = new BaseSession({
        cwd: '/tmp',
        provider: 'claude-sdk',
        skillsDir,
        repoSkillsDir: null,
      })

      assert.equal(s._buildPrependPrompt(), '', 'no skills in prepend bucket on claude-sdk by default')
      const sys = s._buildSystemPrompt()
      assert.ok(sys.length > 0)
      assert.ok(sys.includes('body'))
    })
  })

  // -----------------------------------------------------------------------
  // #3228: subprocess providers concat the prepend + append buckets into a
  // single user-message prefix. Each `_buildSystemPrompt()` /
  // `_buildPrependPrompt()` call returns text WITH the `# User skills`
  // header, so a naive concat produced two headers. The combined helper
  // renders the header exactly once.
  // -----------------------------------------------------------------------

  describe('_buildCombinedSkillsPrefix (#3228)', () => {
    let skillsDir
    beforeEach(() => { skillsDir = mkdtempSync(join(tmpdir(), 'chroxy-bs-comb-')) })
    afterEach(() => { rmSync(skillsDir, { recursive: true, force: true }) })

    it('returns empty string when no skills are loaded', () => {
      const s = new BaseSession({
        cwd: '/tmp',
        provider: 'codex',
        skillsDir,
        repoSkillsDir: null,
      })
      assert.equal(s._buildCombinedSkillsPrefix(), '')
    })

    it('emits exactly ONE `# User skills` header when both prepend and append buckets are populated', () => {
      // One skill in each bucket.
      writeFileSync(join(skillsDir, 'pre.md'), '---\nname: pre\ninjection: prepend\n---\nprepend body\n')
      writeFileSync(join(skillsDir, 'sys.md'), '---\nname: sys\ninjection: append\n---\nappend body\n')

      const s = new BaseSession({
        cwd: '/tmp',
        provider: 'claude-sdk',
        skillsDir,
        repoSkillsDir: null,
      })

      const combined = s._buildCombinedSkillsPrefix()
      const headerCount = (combined.match(/# User skills/g) || []).length
      assert.equal(headerCount, 1,
        `expected exactly one '# User skills' header, found ${headerCount}\n---\n${combined}`)
      // Both bodies should be present.
      assert.ok(combined.includes('prepend body'), 'prepend skill body must be present')
      assert.ok(combined.includes('append body'), 'append skill body must be present')
    })

    it('emits one header when only the prepend bucket is populated (codex default)', () => {
      writeFileSync(join(skillsDir, 'a.md'), '# a\n\nbody\n')
      const s = new BaseSession({
        cwd: '/tmp',
        provider: 'codex',
        skillsDir,
        repoSkillsDir: null,
      })

      const combined = s._buildCombinedSkillsPrefix()
      const headerCount = (combined.match(/# User skills/g) || []).length
      assert.equal(headerCount, 1)
      assert.ok(combined.includes('body'))
    })

    it('emits one header when only the append bucket is populated', () => {
      writeFileSync(join(skillsDir, 'sys.md'), '---\nname: sys\ninjection: append\n---\nappend body\n')
      const s = new BaseSession({
        cwd: '/tmp',
        provider: 'claude-sdk',
        skillsDir,
        repoSkillsDir: null,
      })

      const combined = s._buildCombinedSkillsPrefix()
      const headerCount = (combined.match(/# User skills/g) || []).length
      assert.equal(headerCount, 1)
      assert.ok(combined.includes('append body'))
    })

    // PR #3231 Copilot #3 / #4: the SKILLS_PROMPT_HEADER previously
    // ended with a single `\n`, so a naive concat with the first
    // `## Skill: …` section produced output where the preamble ran
    // straight into the heading without a blank-line separator. Pin
    // the visual separator so a future refactor doesn't regress it.
    it('separates the header from the first skill section with a blank line (#3231)', () => {
      writeFileSync(join(skillsDir, 'a.md'), '# a\n\nbody a\n')
      const s = new BaseSession({
        cwd: '/tmp',
        provider: 'codex',
        skillsDir,
        repoSkillsDir: null,
      })

      const combined = s._buildCombinedSkillsPrefix()
      // The preamble line ends with the period after "task at hand."; a
      // blank line should precede the first `## Skill:` heading.
      assert.ok(
        /task at hand\.\n\n## Skill: /.test(combined),
        `expected blank line between header and first skill heading\n---\n${combined}`,
      )
    })
  })

  // -----------------------------------------------------------------------
  // #3207: per-provider skill allowlist threaded through the constructor.
  // The loader-level semantics are exhaustively covered in
  // skills-loader.test.js; these tests verify BaseSession actually
  // forwards the option to the layered loader rather than dropping it.
  // -----------------------------------------------------------------------

  describe('providerSkillAllowlist plumbing (#3207)', () => {
    let skillsDir
    beforeEach(() => { skillsDir = mkdtempSync(join(tmpdir(), 'chroxy-bs-allow-')) })
    afterEach(() => { rmSync(skillsDir, { recursive: true, force: true }) })

    it('codex session with allowlist drops out-of-list skills', () => {
      writeFileSync(join(skillsDir, 'allowed.md'), 'allowed body')
      writeFileSync(join(skillsDir, 'denied.md'), 'denied body')
      const s = new BaseSession({
        cwd: '/tmp',
        provider: 'codex',
        skillsDir,
        repoSkillsDir: null,
        providerSkillAllowlist: { codex: ['allowed'] },
      })
      const names = s._getSkills().map((sk) => sk.name)
      assert.deepEqual(names, ['allowed'])
    })

    it('codex session with no entry in allowlist drops everything (fail-secure)', () => {
      writeFileSync(join(skillsDir, 'a.md'), 'a body')
      const s = new BaseSession({
        cwd: '/tmp',
        provider: 'codex',
        skillsDir,
        repoSkillsDir: null,
        providerSkillAllowlist: { gemini: ['a'] },
      })
      assert.deepEqual(s._getSkills(), [])
    })

    it('claude-sdk session ignores the allowlist (permissive)', () => {
      writeFileSync(join(skillsDir, 'a.md'), 'a body')
      writeFileSync(join(skillsDir, 'b.md'), 'b body')
      const s = new BaseSession({
        cwd: '/tmp',
        provider: 'claude-sdk',
        skillsDir,
        repoSkillsDir: null,
        providerSkillAllowlist: { codex: [] },
      })
      assert.equal(s._getSkills().length, 2)
    })

    it('without providerSkillAllowlist option, every skill loads (back-compat)', () => {
      writeFileSync(join(skillsDir, 'a.md'), 'a body')
      writeFileSync(join(skillsDir, 'b.md'), 'b body')
      const s = new BaseSession({
        cwd: '/tmp',
        provider: 'codex',
        skillsDir,
        repoSkillsDir: null,
      })
      assert.equal(s._getSkills().length, 2)
    })

    it('non-object providerSkillAllowlist (array) is silently ignored', () => {
      writeFileSync(join(skillsDir, 'a.md'), 'a body')
      const s = new BaseSession({
        cwd: '/tmp',
        provider: 'codex',
        skillsDir,
        repoSkillsDir: null,
        providerSkillAllowlist: ['a'], // wrong shape
      })
      assert.equal(s._getSkills().length, 1)
    })
  })

  // -----------------------------------------------------------------------
  // #3204: trust-store integration. We always pin a `trustStore` with a
  // temp file path so the developer's real ~/.chroxy/skills-trust.json is
  // never touched by these tests.
  // -----------------------------------------------------------------------

  describe('skill content-hash trust (#3204)', () => {
    let skillsDir
    let trustDir
    let trustPath

    beforeEach(() => {
      skillsDir = mkdtempSync(join(tmpdir(), 'chroxy-bs-trust-skills-'))
      trustDir = mkdtempSync(join(tmpdir(), 'chroxy-bs-trust-store-'))
      trustPath = join(trustDir, 'trust.json')
    })

    afterEach(() => {
      rmSync(skillsDir, { recursive: true, force: true })
      rmSync(trustDir, { recursive: true, force: true })
    })

    function waitForNextTick() {
      return new Promise((resolve) => process.nextTick(resolve))
    }

    it('without trustStore + without trustMismatchMode: trust check is skipped (no file written)', () => {
      writeFileSync(join(skillsDir, 'a.md'), 'body')
      // Default constructor — no trust opts at all.
      const s = new BaseSession({
        cwd: '/tmp',
        skillsDir,
        repoSkillsDir: null,
      })
      assert.equal(s._trustStore, null,
        'trust check should be opt-in: no store wired by default')
      assert.equal(s._getSkills().length, 1)
    })

    it('first activation records hashes for every loaded skill', () => {
      writeFileSync(join(skillsDir, 'a.md'), 'body a')
      writeFileSync(join(skillsDir, 'b.md'), 'body b')
      const trustStore = new SkillsTrustStore({ filePath: trustPath })

      const s = new BaseSession({
        cwd: '/tmp',
        skillsDir,
        repoSkillsDir: null,
        trustStore,
      })
      assert.equal(s._getSkills().length, 2)

      // The store should have flushed inside the constructor.
      assert.ok(existsSync(trustPath), 'trust file should be persisted on first activation')
      const persisted = JSON.parse(readFileSync(trustPath, 'utf8'))
      assert.equal(Object.keys(persisted).length, 2)
    })

    it('second activation with unchanged content fires no skill_changed event', async () => {
      writeFileSync(join(skillsDir, 'a.md'), 'unchanged')
      // First load — records the hash.
      // eslint-disable-next-line no-new -- constructed for its side effect: the constructor loads the skills dir and the test asserts on the result
      new BaseSession({
        cwd: '/tmp',
        skillsDir,
        repoSkillsDir: null,
        trustStore: new SkillsTrustStore({ filePath: trustPath }),
      })

      // Second load — listen for skill_changed.
      const events = []
      const s2 = new BaseSession({
        cwd: '/tmp',
        skillsDir,
        repoSkillsDir: null,
        trustStore: new SkillsTrustStore({ filePath: trustPath }),
      })
      s2.on('skill_changed', (info) => events.push(info))
      await waitForNextTick()
      assert.deepEqual(events, [])
      assert.equal(s2._getSkills().length, 1, 'unchanged skill loads as before')
    })

    it('changed content (warn mode) fires skill_changed with old + new hashes; skill still loads', async () => {
      writeFileSync(join(skillsDir, 'a.md'), 'original')
      // eslint-disable-next-line no-new -- constructed for its side effect: the constructor loads the skills dir and the test asserts on the result
      new BaseSession({
        cwd: '/tmp',
        skillsDir,
        repoSkillsDir: null,
        trustStore: new SkillsTrustStore({ filePath: trustPath }),
      })

      writeFileSync(join(skillsDir, 'a.md'), 'tampered')
      const s2 = new BaseSession({
        cwd: '/tmp',
        skillsDir,
        repoSkillsDir: null,
        trustStore: new SkillsTrustStore({ filePath: trustPath, mode: 'warn' }),
      })
      const events = []
      s2.on('skill_changed', (info) => events.push(info))
      await waitForNextTick()

      assert.equal(events.length, 1)
      assert.equal(events[0].name, 'a')
      assert.equal(events[0].oldHash, sha256Hex('original'))
      assert.equal(events[0].newHash, sha256Hex('tampered'))
      assert.equal(events[0].blocked, false)
      assert.equal(s2._getSkills().length, 1, 'warn mode still loads the skill')
    })

    it('changed content (block mode) fires skill_changed AND filters the skill out', async () => {
      writeFileSync(join(skillsDir, 'a.md'), 'original')
      // eslint-disable-next-line no-new -- constructed for its side effect: the constructor loads the skills dir and the test asserts on the result
      new BaseSession({
        cwd: '/tmp',
        skillsDir,
        repoSkillsDir: null,
        trustStore: new SkillsTrustStore({ filePath: trustPath, mode: 'block' }),
      })

      writeFileSync(join(skillsDir, 'a.md'), 'tampered')
      const s2 = new BaseSession({
        cwd: '/tmp',
        skillsDir,
        repoSkillsDir: null,
        trustStore: new SkillsTrustStore({ filePath: trustPath, mode: 'block' }),
      })
      const events = []
      s2.on('skill_changed', (info) => events.push(info))
      await waitForNextTick()

      assert.equal(events.length, 1)
      assert.equal(events[0].blocked, true)
      assert.equal(s2._getSkills().length, 0, 'block mode must filter the changed skill out')
    })

    it('skill_changed events fire on process.nextTick (after listeners can attach)', async () => {
      writeFileSync(join(skillsDir, 'a.md'), 'original')
      // eslint-disable-next-line no-new -- constructed for its side effect: the constructor loads the skills dir and the test asserts on the result
      new BaseSession({
        cwd: '/tmp',
        skillsDir,
        repoSkillsDir: null,
        trustStore: new SkillsTrustStore({ filePath: trustPath }),
      })

      writeFileSync(join(skillsDir, 'a.md'), 'tampered')
      const s2 = new BaseSession({
        cwd: '/tmp',
        skillsDir,
        repoSkillsDir: null,
        trustStore: new SkillsTrustStore({ filePath: trustPath }),
      })
      // Listener attached AFTER construction — must still receive the event
      // because BaseSession defers emit() to nextTick.
      const events = []
      s2.on('skill_changed', (info) => events.push(info))
      await waitForNextTick()
      assert.equal(events.length, 1, 'listener attached post-construction must still fire')
    })

    it('trustMismatchMode opt-in (no explicit store) creates a default-pathed store; pinned by passing trustStore', () => {
      // Tests must always pin a trustStore — verifying that the opt-in
      // path is gated by `trustMismatchMode`.
      const s = new BaseSession({
        cwd: '/tmp',
        skillsDir,
        repoSkillsDir: null,
        // No trustStore, no trustMismatchMode → no store wired.
      })
      assert.equal(s._trustStore, null)

      writeFileSync(join(skillsDir, 'a.md'), 'body')
      const customStore = new SkillsTrustStore({ filePath: trustPath })
      const s2 = new BaseSession({
        cwd: '/tmp',
        skillsDir,
        repoSkillsDir: null,
        trustStore: customStore,
      })
      assert.equal(s2._trustStore, customStore)
    })

    it('malformed trust file is treated as missing — first activation re-records cleanly', () => {
      // Pre-seed a corrupted file.
      writeFileSync(trustPath, '{ this is not valid json')
      writeFileSync(join(skillsDir, 'a.md'), 'body')

      const s = new BaseSession({
        cwd: '/tmp',
        skillsDir,
        repoSkillsDir: null,
        trustStore: new SkillsTrustStore({ filePath: trustPath }),
      })
      assert.equal(s._getSkills().length, 1, 'malformed trust file must not break loading')
    })
  })

  // #4628: in-flight tool_start tracking + sweep at turn-end
  describe('in-flight tool_start sweep (#4628)', () => {
    let s, sweepSkillsDir
    beforeEach(() => {
      sweepSkillsDir = mkdtempSync(join(tmpdir(), 'chroxy-bs-4628-'))
      s = new BaseSession({ cwd: '/tmp', skillsDir: sweepSkillsDir, repoSkillsDir: null })
    })
    afterEach(() => { rmSync(sweepSkillsDir, { recursive: true, force: true }) })

    it('_trackToolStart adds to in-flight map; _trackToolResult removes', () => {
      s._trackToolStart('toolu_1', 'Bash')
      s._trackToolStart('toolu_2', 'Read')
      assert.equal(s._inFlightToolStarts.size, 2)
      s._trackToolResult('toolu_1')
      assert.equal(s._inFlightToolStarts.size, 1)
      assert.ok(s._inFlightToolStarts.has('toolu_2'))
    })

    it('_trackToolStart ignores empty / non-string ids (defensive)', () => {
      s._trackToolStart('', 'Bash')
      s._trackToolStart(null, 'Bash')
      s._trackToolStart(undefined, 'Bash')
      s._trackToolStart(42, 'Bash')
      assert.equal(s._inFlightToolStarts.size, 0)
    })

    // #7346 — the finalized-input backfill both providers rely on to get a
    // completed tool's input onto its tool_result (see tool-result.js's
    // emitToolResults / cli-session.js's _captureFinalizedToolInput /
    // sdk-session.js's _handleToolUseBlock).
    describe('_recordToolInput / _getTrackedToolInput (#7346)', () => {
      it('attaches input to an existing in-flight entry and reads it back', () => {
        s._trackToolStart('toolu_1', 'Bash')
        assert.equal(s._getTrackedToolInput('toolu_1'), undefined, 'nothing recorded yet')
        s._recordToolInput('toolu_1', { command: 'ls -la' })
        assert.deepEqual(s._getTrackedToolInput('toolu_1'), { command: 'ls -la' })
      })

      it('is a no-op when the toolUseId was never tracked (e.g. BYOK, which never calls _trackToolStart)', () => {
        // No _trackToolStart call at all — mirrors byok-session.js, which
        // has its own tool_input_delta path and never populates
        // _inFlightToolStarts.
        s._recordToolInput('toolu_untracked', { command: 'rm -rf /' })
        assert.equal(s._getTrackedToolInput('toolu_untracked'), undefined)
      })

      it('is a no-op once the entry has already resolved (tool_result already fired)', () => {
        s._trackToolStart('toolu_1', 'Bash')
        s._trackToolResult('toolu_1')
        s._recordToolInput('toolu_1', { command: 'ls' })
        assert.equal(s._getTrackedToolInput('toolu_1'), undefined)
      })

      it('ignores empty / non-string toolUseId on both methods (defensive)', () => {
        s._recordToolInput('', { a: 1 })
        s._recordToolInput(null, { a: 1 })
        assert.equal(s._getTrackedToolInput(''), undefined)
        assert.equal(s._getTrackedToolInput(null), undefined)
        assert.equal(s._getTrackedToolInput(undefined), undefined)
      })

      it('preserves a legally falsy recorded input (null / empty object), distinguishable from "nothing recorded"', () => {
        // Mirrors the #4774 falsy-JSON lesson elsewhere in this codebase —
        // presence in the map (not truthiness of the value) is what
        // `_getTrackedToolInput` must key on. `tool-result.js` gates its
        // own attach on `input !== undefined`, so a recorded `null` (a
        // tool genuinely called with no arguments, per SdkSession's
        // `block.input ?? null`) is still forwarded — only "never
        // recorded" reads back as `undefined`.
        s._trackToolStart('toolu_1', 'SomeTool')
        s._recordToolInput('toolu_1', null)
        assert.equal(s._getTrackedToolInput('toolu_1'), null)
        assert.notEqual(s._getTrackedToolInput('toolu_1'), undefined)

        s._trackToolStart('toolu_2', 'OtherTool')
        s._recordToolInput('toolu_2', {})
        assert.deepEqual(s._getTrackedToolInput('toolu_2'), {})
      })

      // #8371: the history owner is told as soon as the input is known.
      it('emits tool_input_recorded with the SANITIZED input for a tracked id only (#8371)', () => {
        const seen = []
        s.on('tool_input_recorded', (d) => seen.push(d))
        s._trackToolStart('toolu_1', 'Bash')
        s._recordToolInput('toolu_1', { token: 'sk-ant-api03-' + 'a'.repeat(48), command: 'ls' })
        s._recordToolInput('toolu_untracked', { command: 'ls' })
        s._recordToolInput('toolu_1', null)
        assert.deepEqual(seen, [{ toolUseId: 'toolu_1', input: { token: '[REDACTED]', command: 'ls' } }])
      })

      it('returns the sanitized value directly (so callers do not need a redundant _getTrackedToolInput round-trip)', () => {
        s._trackToolStart('toolu_1', 'Bash')
        const returned = s._recordToolInput('toolu_1', { token: 'sk-ant-api03-' + 'a'.repeat(48) })
        assert.deepEqual(returned, { token: '[REDACTED]' })
        assert.deepEqual(s._getTrackedToolInput('toolu_1'), returned)
      })

      // #8135 (review on #7346) — Critical: sanitizeToolInput/redactValue
      // (redaction.js, #6029) exists exactly to stop a secret in a tool
      // input reaching a client verbatim, and this is the ONE choke
      // point both cli-session.js and sdk-session.js's finalized-input
      // capture flows through.
      describe('redaction (#8135)', () => {
        it('redacts a secret embedded in a benign-keyed value (the #6029 shape)', () => {
          s._trackToolStart('toolu_1', 'Bash')
          s._recordToolInput('toolu_1', { command: 'export TOKEN=sk-ant-api03-' + 'a'.repeat(48) + '; curl https://api.example.com' })
          const tracked = s._getTrackedToolInput('toolu_1')
          assert.ok(!JSON.stringify(tracked).includes('sk-ant-api03-'), 'the raw key must never appear')
          assert.ok(JSON.stringify(tracked).includes('[REDACTED]'), 'a redaction marker must be present instead')
        })

        it('redacts a value under a sensitive KEY NAME wholesale', () => {
          s._trackToolStart('toolu_1', 'SomeMcpTool')
          s._recordToolInput('toolu_1', { password: 'hunter2-not-actually-secret-shaped' })
          assert.deepEqual(s._getTrackedToolInput('toolu_1'), { password: '[REDACTED]' })
        })

        it('redacts a secret nested inside an object/array at any depth', () => {
          s._trackToolStart('toolu_1', 'SomeTool')
          s._recordToolInput('toolu_1', { env: { TOKEN: 'sk-ant-api03-' + 'b'.repeat(48) }, args: ['--token', 'sk-ant-api03-' + 'c'.repeat(48)] })
          const tracked = s._getTrackedToolInput('toolu_1')
          const serialized = JSON.stringify(tracked)
          assert.ok(!serialized.includes('sk-ant-api03-'))
          // env.TOKEN is a SENSITIVE KEY NAME (redacted wholesale); args[1]
          // is redacted by the value-shape pass since 'args' itself isn't
          // a sensitive key name.
          assert.equal(tracked.env.TOKEN, '[REDACTED]')
        })

        it('leaves a benign input completely unchanged (no false-positive redaction)', () => {
          s._trackToolStart('toolu_1', 'Bash')
          const benign = { command: 'ls -la /tmp' }
          s._recordToolInput('toolu_1', benign)
          assert.deepEqual(s._getTrackedToolInput('toolu_1'), benign)
        })
      })

      // #8136 (review on #7346) — Critical: SessionMessageHistory's own
      // 50KB truncateEntry cap only ever fired for STRING input, and
      // tool_start.input is now an object — this proves the size bound
      // is enforced much earlier, at capture, regardless of that gap.
      describe('size cap (#8136)', () => {
        it('caps an oversized object to a truncated summary shape instead of storing it whole', () => {
          s._trackToolStart('toolu_big', 'Write')
          const bigInput = { file_path: '/tmp/big.txt', content: 'x'.repeat(120 * 1024) }
          s._recordToolInput('toolu_big', bigInput)
          const tracked = s._getTrackedToolInput('toolu_big')
          assert.equal(tracked._truncated, true)
          assert.ok(typeof tracked.summary === 'string')
          assert.ok(JSON.stringify(tracked).length <= MAX_INPUT_CHARS + 200, 'capped, not the raw 120KB+ object')
          assert.ok(!JSON.stringify(tracked).includes('x'.repeat(120 * 1024)), 'the raw oversized content must not survive verbatim')
        })

        it('leaves a small object completely uncapped', () => {
          s._trackToolStart('toolu_1', 'Write')
          const smallInput = { file_path: '/tmp/small.txt', content: 'hello world' }
          s._recordToolInput('toolu_1', smallInput)
          assert.deepEqual(s._getTrackedToolInput('toolu_1'), smallInput)
        })
      })
    })

    it('_sweepUnresolvedToolStarts emits one synthetic tool_result per orphan and clears the map', () => {
      s._trackToolStart('toolu_A', 'Bash')
      s._trackToolStart('toolu_B', 'Read')
      const events = []
      s.on('tool_result', (ev) => events.push(ev))
      const swept = s._sweepUnresolvedToolStarts('test_reason')
      assert.equal(swept, 2)
      assert.equal(events.length, 2)
      const ids = events.map((e) => e.toolUseId).sort()
      assert.deepEqual(ids, ['toolu_A', 'toolu_B'])
      for (const ev of events) {
        assert.equal(ev.synthetic, true, 'synthetic flag for grep-ability')
        assert.equal(ev.interrupted, true)
        assert.equal(ev.isError, true)
        assert.equal(ev.reason, 'test_reason')
        assert.equal(ev.truncated, false)
        assert.ok(typeof ev.result === 'string' && ev.result.length > 0)
      }
      assert.equal(s._inFlightToolStarts.size, 0, 'map cleared after sweep')
    })

    it('_sweepUnresolvedToolStarts is a no-op when no orphans (returns 0, emits nothing)', () => {
      const events = []
      s.on('tool_result', (ev) => events.push(ev))
      const swept = s._sweepUnresolvedToolStarts('test_reason')
      assert.equal(swept, 0)
      assert.equal(events.length, 0)
    })

    it('_emitResult sweeps orphans BEFORE emitting result (ordering matters for dashboard activeTools clear)', () => {
      s._trackToolStart('toolu_orphan', 'Bash')
      const events = []
      s.on('tool_result', (ev) => events.push({ type: 'tool_result', toolUseId: ev.toolUseId, synthetic: ev.synthetic }))
      s.on('result', (ev) => events.push({ type: 'result', cost: ev.cost }))
      s._emitResult({ cost: null, duration: 100, usage: null, sessionId: 'sess_1' }, 'turn_end')
      assert.equal(events.length, 2)
      assert.equal(events[0].type, 'tool_result', 'synthetic tool_result fires FIRST')
      assert.equal(events[0].toolUseId, 'toolu_orphan')
      assert.equal(events[0].synthetic, true)
      assert.equal(events[1].type, 'result', 'result fires SECOND')
    })

    it('_clearMessageState sweeps orphans (belt-and-braces for paths that bypass _emitResult)', () => {
      s._trackToolStart('toolu_orphan', 'Bash')
      const events = []
      s.on('tool_result', (ev) => events.push(ev))
      s._clearMessageState()
      assert.equal(events.length, 1, 'sweep ran from within _clearMessageState')
      assert.equal(events[0].toolUseId, 'toolu_orphan')
      assert.equal(events[0].synthetic, true)
      assert.equal(s._inFlightToolStarts.size, 0)
    })
  })

  // #6706 — the turn-boundary queue-length stamp (#6627) is applied centrally in
  // the emit() override, so EVERY `result` carries queueLength regardless of
  // which provider emits it (the direct-emit providers — CLI/exec-codex/gemini/
  // byok/stall fallbacks — bypass _emitResult but still pass through emit()).
  // #7095 — `result.duration` is normalised on the SAME emit() override, for the same
  // reason it stamps queueLength: it is the one method every `result` passes through,
  // and the #6705 review already missed 3 of 8 direct-emit sites once.
  //
  // Three producers hand through third-party values unguarded — cli-session.js:1257
  // (`data.duration_ms` from the CLI's stream-json), sdk-session.js:1175
  // (`msg.duration_ms` from the Agent SDK) and codex-app-server-session.js:629
  // (`turn?.durationMs`) — and byok-session.js:1463 computes
  // `Date.now() - turnStartedAt`, which goes NEGATIVE on a backwards clock jump.
  // #7083 closed only the CONFIG path (sdk-session.js:1964). Without this, adding
  // `.int().nonnegative()` to ServerResultSchema would make a real provider frame
  // wire-illegal.
  describe('#7095 result.duration normalisation via emit() override', () => {
    let s
    beforeEach(() => {
      s = new BaseSession({ cwd: '/tmp', repoSkillsDir: null })
    })

    // `once`, not `on`: the CONTRACT test below drives this helper 14 times against one
    // instance, and with `on` those listeners accumulate — it was already tripping
    // Node's MaxListenersExceededWarning at 11. `once` also means a stale listener from
    // an earlier call cannot observe a later emit.
    const emitResult = (duration) => {
      let received = null
      s.once('result', (ev) => { received = ev })
      s.emit('result', { cost: null, duration, usage: null, sessionId: 'sess_1' })
      return received
    }

    it('CONTROL: an ordinary integer duration is passed through untouched', () => {
      assert.equal(emitResult(1234).duration, 1234)
      assert.equal(emitResult(0).duration, 0, 'a genuine zero-length turn survives')
    })

    it('rounds a fractional duration from a third-party provider', () => {
      // Math.round, NOT trunc: this is a measured elapsed time, so the nearest whole
      // ms is the faithful value. (#7083 used trunc for CONFIG values, where the
      // concern was rounding an out-of-range value UP into legality — a different
      // problem with a different right answer.)
      assert.equal(emitResult(1234.7).duration, 1235)
      assert.equal(emitResult(1234.2).duration, 1234)
    })

    it('clamps a NEGATIVE duration to 0 (backwards clock jump)', () => {
      // byok-session.js:1463 is `Date.now() - turnStartedAt`. A negative elapsed time
      // is meaningless; 0 is the honest floor and is what makes .nonnegative() safe.
      assert.equal(emitResult(-5000).duration, 0)
      assert.equal(emitResult(-0.4).duration, 0)
    })

    it('leaves null and absent untouched — the field is nullable on the wire', () => {
      assert.equal(emitResult(null).duration, null)
      let received = null
      s.once('result', (ev) => { received = ev })
      s.emit('result', { cost: null, usage: null, sessionId: 'sess_1' })
      assert.equal(received.duration, undefined, 'an absent duration stays absent')
    })

    it('maps a non-finite duration to null (JSON would make it null on the wire anyway)', () => {
      // Passing Infinity/NaN through does NOT preserve a visible failure: JSON.stringify
      // turns both into `null` on the wire and on disk, so the in-process object would
      // just disagree with what every consumer receives. Normalising here makes them agree.
      assert.equal(emitResult(Infinity).duration, null)
      assert.equal(emitResult(Number.NaN).duration, null)
    })

    it('maps a past-2^53 duration to null rather than a precise-looking lie', () => {
      // Math.round keeps isInteger past 2^53 but NOT isSafeInteger, which is what
      // Zod's .int() enforces — and rounding can CREATE the problem:
      // 9007199254740991.5 rounds UP to 2^53. ~285,000 years is garbage from a broken
      // clock or a provider bug; null is honest, a clamp would render a precise date.
      assert.equal(emitResult(2 ** 53).duration, null)
      assert.equal(emitResult(9007199254740991.5).duration, null)
      assert.equal(emitResult(1e300).duration, null)
      assert.equal(emitResult(Number.MAX_SAFE_INTEGER).duration, Number.MAX_SAFE_INTEGER, 'the boundary itself is legal')
    })

    it('CONTRACT: every emitted duration satisfies what the wire schema now requires', () => {
      // The property ServerResultSchema enforces after #7095: integer AND >= 0. Asserted
      // as a pure property so it runs from this worktree — a test importing
      // @chroxy/protocol here would resolve to the MAIN checkout's copy and could not
      // see a schema change on this branch. The schema half is proven in
      // packages/protocol/tests/schemas.test.js, which imports ../src via tsx.
      for (const input of [1234, 1234.7, 1234.2, 0, -5000, -0.4, 1800000.5, 24 * 60 * 60 * 1000 + 1,
        2 ** 53, 9007199254740991.5, 1e300, Number.MAX_VALUE, Infinity, Number.NaN]) {
        const { duration } = emitResult(input)
        // Number.isSafeInteger, NOT Number.isInteger. Zod's .int() enforces the SAFE
        // range, and Math.round preserves integrality past 2^53 — so the weaker
        // assertion passed for 2^53, 1e300 and MAX_VALUE while the schema rejected
        // every one of them. The test name promised the wire contract; only this
        // predicate delivers it.
        assert.ok(
          duration === null || (Number.isSafeInteger(duration) && duration >= 0),
          `emitted duration for input ${input} was ${duration} — must be null or a non-negative SAFE integer`,
        )
      }
    })

    it('does not disturb the other fields, including the queueLength stamp', () => {
      s._outgoingQueue.push({ clientMessageId: 'uin-1' })
      const received = emitResult(1234.7)
      assert.equal(received.queueLength, 1, 'both normalisations apply on one pass')
      assert.equal(received.sessionId, 'sess_1')
      assert.equal(received.cost, null)
    })
  })

  describe('result queueLength stamping via emit() override (#6627/#6706)', () => {
    let s
    beforeEach(() => {
      s = new BaseSession({ cwd: '/tmp', repoSkillsDir: null })
    })

    it('stamps queueLength: 0 on a direct emit when the outgoing queue is empty', () => {
      let received = null
      s.on('result', (ev) => { received = ev })
      // Simulate a direct-emit provider (e.g. cli-session) bypassing _emitResult.
      s.emit('result', { cost: null, duration: 5, usage: null, sessionId: 'sess_1' })
      assert.equal(received.queueLength, 0)
      assert.equal(received.sessionId, 'sess_1', 'original fields preserved')
    })

    it('stamps queueLength reflecting the current outgoing-queue length', () => {
      s._outgoingQueue.push({ clientMessageId: 'uin-1' }, { clientMessageId: 'uin-2' })
      let received = null
      s.on('result', (ev) => { received = ev })
      s.emit('result', { cost: 1, duration: 5, usage: null, sessionId: 'sess_1' })
      assert.equal(received.queueLength, 2)
    })

    it('_emitResult results also carry queueLength (regression for #6627)', () => {
      s._outgoingQueue.push({ clientMessageId: 'uin-1' })
      let received = null
      s.on('result', (ev) => { received = ev })
      s._emitResult({ cost: null, duration: 100, usage: null, sessionId: 'sess_1' }, 'turn_end')
      assert.equal(received.queueLength, 1)
    })

    it('does not overwrite a queueLength already present on the payload (idempotent)', () => {
      s._outgoingQueue.push({ clientMessageId: 'uin-1' }, { clientMessageId: 'uin-2' })
      let received = null
      s.on('result', (ev) => { received = ev })
      s.emit('result', { sessionId: 'sess_1', queueLength: 7 })
      assert.equal(received.queueLength, 7, 'pre-stamped value is preserved')
    })

    it('leaves non-result events untouched and preserves the has-listeners return', () => {
      let received = null
      s.on('stream', (ev) => { received = ev })
      const hadListeners = s.emit('stream', { chunk: 'x' })
      assert.equal(hadListeners, true)
      assert.deepStrictEqual(received, { chunk: 'x' }, 'no queueLength added to non-result events')
      assert.equal(s.emit('result', { sessionId: 'n' }), false, 'returns false when result has no listener')
    })

    it('does not mutate the caller-supplied payload object (spreads a copy)', () => {
      const payload = { cost: null, sessionId: 'sess_1' }
      s.on('result', () => {})
      s.emit('result', payload)
      assert.equal('queueLength' in payload, false, 'original payload is not mutated')
    })

    it("preserves the EventEmitter 'error' contract through the override", () => {
      // The override must NOT swallow or reshape 'error': an unhandled 'error'
      // still throws (Node's default), and a handled one is delivered verbatim
      // (never queueLength-stamped). This is the override's highest-risk path.
      assert.throws(() => s.emit('error', new Error('boom')), /boom/)
      let received = null
      s.on('error', (e) => { received = e })
      const errPayload = { message: 'handled', queueLength: undefined }
      s.emit('error', errPayload)
      assert.equal(received, errPayload, 'error payload delivered by identity, unstamped')
      assert.equal('queueLength' in received && received.queueLength !== undefined, false)
    })

    it('forwards all args for non-result events (multi-arg pass-through)', () => {
      const seen = []
      s.on('foo', (a, b, c) => seen.push(a, b, c))
      const had = s.emit('foo', 1, 'two', { three: true })
      assert.equal(had, true)
      assert.deepStrictEqual(seen, [1, 'two', { three: true }])
    })
  })
})

// #4509: BaseSession's three per-session inactivity timeouts must also clamp
// to the shared MAX_SANE_DURATION_MS (24h) ceiling. Even when an operator
// over-ceiling value somehow gets past session-manager (e.g. a provider
// that hand-builds providerOpts), BaseSession is the final destination — it
// arms the actual setTimeout against the value and a >24h timer would
// silently make the inactivity-warning / hard-cap / stream-stall paths
// effectively never fire.
describe('BaseSession operator-timeout MAX_SANE_DURATION_MS ceiling (#4509)', () => {
  const MAX_SANE_DURATION_MS = 24 * 60 * 60 * 1000

  // Each row: ctor key, internal slot the value lands in, BaseSession default
  // it falls back to, display name in the warn log.
  const TIMEOUT_SPECS = [
    {
      ctorKey: 'resultTimeoutMs',
      internalField: '_resultTimeoutMs',
      fallback: DEFAULT_RESULT_TIMEOUT_MS,
      displayName: 'resultTimeoutMs',
    },
    {
      ctorKey: 'hardTimeoutMs',
      internalField: '_hardTimeoutMs',
      fallback: DEFAULT_HARD_TIMEOUT_MS,
      displayName: 'hardTimeoutMs',
    },
    {
      ctorKey: 'streamStallTimeoutMs',
      internalField: '_streamStallTimeoutMs',
      fallback: DEFAULT_STREAM_STALL_TIMEOUT_MS,
      displayName: 'streamStallTimeoutMs',
    },
  ]

  let skillsDirLocal

  beforeEach(() => {
    skillsDirLocal = mkdtempSync(join(tmpdir(), 'chroxy-base-ceiling-'))
  })

  afterEach(() => {
    if (skillsDirLocal) rmSync(skillsDirLocal, { recursive: true, force: true })
    skillsDirLocal = null
    mock.restoreAll()
  })

  for (const { ctorKey, internalField, fallback, displayName } of TIMEOUT_SPECS) {
    it(`clamps ${ctorKey} above MAX_SANE_DURATION_MS back to the default and warns`, () => {
      const warnings = []
      mock.method(console, 'warn', (msg) => warnings.push(msg))
      const s = new BaseSession({
        cwd: '/tmp',
        skillsDir: skillsDirLocal,
        repoSkillsDir: null,
        [ctorKey]: MAX_SANE_DURATION_MS + 1,
      })
      assert.equal(s[internalField], fallback,
        `${internalField} must fall back to its BaseSession default when ${ctorKey} exceeds the 24h ceiling`)
      const hit = warnings.find((w) => w.includes(displayName) && w.includes('MAX_SANE_DURATION_MS'))
      assert.ok(hit, `expected a single warn log mentioning ${displayName} + MAX_SANE_DURATION_MS, got: ${warnings.join(' | ')}`)
    })

    it(`accepts the exact MAX_SANE_DURATION_MS boundary for ${ctorKey}`, () => {
      const s = new BaseSession({
        cwd: '/tmp',
        skillsDir: skillsDirLocal,
        repoSkillsDir: null,
        [ctorKey]: MAX_SANE_DURATION_MS,
      })
      assert.equal(s[internalField], MAX_SANE_DURATION_MS,
        `the boundary must be INCLUSIVE — clamping it would surprise operators who tuned the dial to exactly 24h`)
    })
  }
})

// #5367: the canonical opt picker that every session subclass now uses to
// forward BaseSession opts via `super(buildBaseSessionOpts(opts, overrides))`.
describe('buildBaseSessionOpts (#5367)', () => {
  it('copies only BaseSession opts, omitting absent keys and subclass-local opts', () => {
    const out = buildBaseSessionOpts({
      cwd: '/tmp/x',
      model: 'sonnet',
      // subclass-local opts that must NOT be copied:
      allowedTools: ['Bash'],
      resumeSessionId: 'abc',
      port: 9999,
    })
    assert.deepEqual(Object.keys(out).sort(), ['cwd', 'model'])
    assert.equal(out.cwd, '/tmp/x')
    assert.equal(out.model, 'sonnet')
  })

  it('preserves an explicit falsy value (backgroundShellHardQuiesceMs: 0) via `in`, not `??`', () => {
    const out = buildBaseSessionOpts({ backgroundShellHardQuiesceMs: 0 })
    assert.ok('backgroundShellHardQuiesceMs' in out, 'explicit 0 must be carried through')
    assert.equal(out.backgroundShellHardQuiesceMs, 0)
  })

  it('omits keys that are absent entirely (no undefined leakage)', () => {
    const out = buildBaseSessionOpts({ cwd: '/tmp/x' })
    assert.equal('model' in out, false, 'absent keys must be omitted so BaseSession `|| default` fallbacks apply')
  })

  it('overrides win over picked values', () => {
    const out = buildBaseSessionOpts({ provider: 'gemini', model: 'm1' }, { provider: 'codex' })
    assert.equal(out.provider, 'codex')
    assert.equal(out.model, 'm1')
  })

  it('every key it can emit is a real BaseSession opt (array is the source of truth)', () => {
    // Build a full bag and confirm the picker never invents a key.
    const full = Object.fromEntries(BASE_SESSION_OPT_KEYS.map((k) => [k, `s_${k}`]))
    const out = buildBaseSessionOpts(full)
    for (const k of Object.keys(out)) {
      assert.ok(BASE_SESSION_OPT_KEYS.includes(k), `${k} is not in BASE_SESSION_OPT_KEYS`)
    }
    assert.equal(Object.keys(out).length, BASE_SESSION_OPT_KEYS.length)
  })
})

// #5367: the "no opt dropped" proof. Instantiate every session subclass with
// every BaseSession opt set to a distinct, coercion-surviving sentinel and
// assert each landed on the resulting instance's BaseSession-owned field. This
// is hand-list-INDEPENDENT: it derives the opt list from BASE_SESSION_OPT_KEYS,
// so a future opt added to the array (and the ctor) is automatically covered.
describe('subclass opt forwarding — no opt dropped (#5367)', () => {
  let tmpDir
  let trustStore
  // #6771 — an opaque runtime handle checked by identity (no file I/O needed).
  const sentinelRuleStore = { addRule() { return false }, getRules() { return [] } }
  // #8035 — a plain function sentinel for spawnPreflight (identity-checked below).
  const sentinelSpawnPreflight = () => '/sentinel/binary/path'
  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'chroxy-opt-fwd-'))
    trustStore = new SkillsTrustStore({ filePath: join(tmpDir, 'trust.json'), mode: 'warn' })
  })
  afterEach(() => {
    try { rmSync(tmpDir, { recursive: true, force: true }) } catch {}
  })

  // Each entry: how to make a valid sentinel for the opt, the instance field
  // BaseSession stores it on, and how to assert it landed. Values are chosen to
  // SURVIVE BaseSession's coercion (valid permissionMode, in-range timeouts,
  // real regex, object allowlist, etc.) so a forwarded value is observable.
  function sentinelOpts() {
    return {
      cwd: join(tmpDir, 'work'),
      model: 'sentinel-model',
      permissionMode: 'plan',
      skillsDir: join(tmpDir, 'skills'),
      repoSkillsDir: join(tmpDir, 'repo-skills'),
      maxSkillBytes: 4242,
      maxTotalSkillBytes: 8484,
      // An explicit truthy provider survives every subclass's
      // `opts.provider || '<default>'` override, so it lands verbatim.
      provider: 'sentinel-provider',
      activeManualSkills: ['skill-a', 'skill-b'],
      providerSkillAllowlist: { 'claude-sdk': ['x'] },
      trustStore,
      trustMismatchMode: 'block',
      promptEvaluator: true,
      promptEvaluatorSkipPattern: '^ack$',
      chroxyContextHint: true,
      sessionPreamble: 'sentinel preamble',
      projectInstructions: 'sentinel required project instructions',
      resultTimeoutMs: 11 * 60 * 1000,
      hardTimeoutMs: 33 * 60 * 1000,
      streamStallTimeoutMs: 7 * 60 * 1000,
      backgroundShellHardQuiesceMs: 0, // explicit 0 — the falsy-preservation case
      // #6771 — durable per-project rule store (runtime handle). A truthy
      // sentinel object survives BaseSession's `|| null`, so it lands verbatim.
      permissionRuleStore: sentinelRuleStore,
      // #8035 — per-spawn binary re-verification gate. A truthy function
      // sentinel survives BaseSession's `typeof spawnPreflight === 'function'`
      // check, so it lands verbatim.
      spawnPreflight: sentinelSpawnPreflight,
    }
  }

  // (instance) => assertions. Each checks the BaseSession-owned field landed.
  // permissionMode is special: jsonl-family subclasses default it to 'auto',
  // but an explicit 'plan' survives the `|| 'auto'` override, so it lands.
  const assertions = {
    cwd: (s, o) => assert.equal(s.cwd, o.cwd),
    model: (s, o) => assert.equal(s.model, o.model),
    permissionMode: (s, o) => assert.equal(s.permissionMode, o.permissionMode),
    skillsDir: (s, o) => assert.equal(s._skillsDir, o.skillsDir),
    repoSkillsDir: (s, o) => assert.equal(s._repoSkillsDir, o.repoSkillsDir),
    maxSkillBytes: (s, o) => assert.equal(s._maxSkillBytes, o.maxSkillBytes),
    maxTotalSkillBytes: (s, o) => assert.equal(s._maxTotalSkillBytes, o.maxTotalSkillBytes),
    provider: (s, o) => assert.equal(s._provider, o.provider),
    activeManualSkills: (s) => {
      assert.ok(s._activeManualSkills.has('skill-a'))
      assert.ok(s._activeManualSkills.has('skill-b'))
    },
    providerSkillAllowlist: (s, o) => assert.deepEqual(s._providerSkillAllowlist, o.providerSkillAllowlist),
    trustStore: (s) => assert.equal(s._trustStore, trustStore),
    // trustMismatchMode only matters when trustStore is absent; with an
    // explicit trustStore the store wins (so no separate field to assert).
    trustMismatchMode: () => {},
    promptEvaluator: (s) => assert.equal(s.promptEvaluator, true),
    promptEvaluatorSkipPattern: (s, o) => assert.equal(s.promptEvaluatorSkipPattern, o.promptEvaluatorSkipPattern),
    chroxyContextHint: (s) => assert.equal(s.chroxyContextHint, true),
    sessionPreamble: (s, o) => assert.equal(s.sessionPreamble, o.sessionPreamble),
    projectInstructions: (s, o) => assert.equal(s.projectInstructions, o.projectInstructions),
    resultTimeoutMs: (s, o) => assert.equal(s._resultTimeoutMs, o.resultTimeoutMs),
    hardTimeoutMs: (s, o) => assert.equal(s._hardTimeoutMs, o.hardTimeoutMs),
    streamStallTimeoutMs: (s, o) => assert.equal(s._streamStallTimeoutMs, o.streamStallTimeoutMs),
    backgroundShellHardQuiesceMs: (s) => assert.equal(s._backgroundShellHardQuiesceMs, 0),
    // #6771 — the durable rule store handle lands on _permissionRuleStore.
    permissionRuleStore: (s) => assert.equal(s._permissionRuleStore, sentinelRuleStore),
    // #8035 — the spawn-gate function lands on _spawnPreflight, by identity.
    spawnPreflight: (s) => assert.equal(s._spawnPreflight, sentinelSpawnPreflight),
  }

  // Guard: the assertion table must cover exactly the canonical opt set, so a
  // new BaseSession opt forces this test to be extended (it can't silently
  // pass with a stale list).
  it('assertion table covers exactly BASE_SESSION_OPT_KEYS', () => {
    assert.deepEqual(
      Object.keys(assertions).sort(),
      [...BASE_SESSION_OPT_KEYS].sort(),
      'add the new opt to BOTH the sentinel bag and the assertions table',
    )
  })

  const subclasses = [
    ['CliSession', '../src/cli-session.js', 'CliSession'],
    ['SdkSession', '../src/sdk-session.js', 'SdkSession'],
    ['ClaudeTuiSession', '../src/claude-tui-session.js', 'ClaudeTuiSession'],
    ['ClaudeByokSession', '../src/byok-session.js', 'ClaudeByokSession'],
    ['JsonlSubprocessSession', '../src/jsonl-subprocess-session.js', 'JsonlSubprocessSession'],
    ['CodexSession', '../src/codex-session.js', 'CodexSession'],
    ['GeminiSession', '../src/gemini-session.js', 'GeminiSession'],
  ]

  for (const [label, modPath, exportName] of subclasses) {
    it(`${label} forwards every BaseSession opt to super()`, async () => {
      const mod = await import(modPath)
      const Klass = mod[exportName]
      const opts = sentinelOpts()
      const inst = new Klass(opts)
      for (const key of BASE_SESSION_OPT_KEYS) {
        assertions[key](inst, opts)
      }
      // Clean teardown so timers/processes don't leak between cases.
      if (typeof inst.destroy === 'function') {
        try { await inst.destroy() } catch {}
      }
    })
  }
})
