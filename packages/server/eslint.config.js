// The Node globals `src/` and `tests/` share. Hoisted rather than copied: the
// tests block below needs the same set, and a second literal is the copy that
// drifts — this package's own test helpers carry three separate corrections for
// exactly that shape (#7664).
const NODE_GLOBALS = {
  console: 'readonly',
  process: 'readonly',
  setTimeout: 'readonly',
  clearTimeout: 'readonly',
  setInterval: 'readonly',
  clearInterval: 'readonly',
  setImmediate: 'readonly',
  clearImmediate: 'readonly',
  queueMicrotask: 'readonly',
  URL: 'readonly',
  URLSearchParams: 'readonly',
  Buffer: 'readonly',
  AbortController: 'readonly',
  AbortSignal: 'readonly',
  DOMException: 'readonly',
  TextEncoder: 'readonly',
  TextDecoder: 'readonly',
  crypto: 'readonly',
  structuredClone: 'readonly',
  fetch: 'readonly',
  Response: 'readonly',
  Headers: 'readonly',
  EventSource: 'readonly',
  WebSocket: 'readonly',
  Blob: 'readonly',
  FormData: 'readonly',
  performance: 'readonly',
  globalThis: 'readonly',
  // Node's own `global`, used by tests that stub a global for a single case.
  global: 'readonly',
  // NOT `__dirname` / `__filename`. This package is `"type": "module"` and every
  // block here sets `sourceType: 'module'`, where those are NOT globals — Node
  // throws `ReferenceError: __dirname is not defined in ES module scope`. An
  // earlier draft declared them, copied from a throwaway probe config without
  // checking, and that is a HOLE rather than a convenience: it stops `no-undef`
  // catching a bare CJS-style reference, in a package where 8+ files hand-write
  // the `fileURLToPath(import.meta.url)` shim and so could easily forget one.
  // Measured in review of #7679: with them declared, a bare `__dirname` in
  // `src/` lints clean; without them it is an error, as it is on main today.
}

/**
 * The rules `src/` has always had. `tests/` is now held to exactly these — the
 * same severities, so the tree that was unlinted is not held to a DIFFERENT
 * standard than the tree that was.
 */
const SHARED_RULES = {
  // ERROR since #7680, and the promotion is the point of that change rather than
  // a flourish on it. #7664 brought `tests/` under ESLint and left 164 warnings;
  // at `warn` nothing stops that number growing back, and a standing warning on
  // every green run is how a bucket stops being read at all — the same argument
  // `isConstantInitializer` makes in scripts/lint-write-only-ctx-fields.mjs, and
  // the reason THIS count reached 164 unnoticed in the first place.
  //
  // Promoted only once the count was zero, so it reds nothing on landing.
  //
  // The escape hatch is the naming convention, not a suppression comment: a
  // deliberately-unused binding is spelled `_name` and the three ignore patterns
  // below accept it. That is strictly better than an `eslint-disable` line,
  // because it says WHICH binding is intentional and cannot silently widen to
  // cover a second problem on the same line.
  'no-unused-vars': ['error', { argsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
  'no-undef': 'error',
  'no-console': 'off',

  // Enabled in #7706. Each rule below was named by an `eslint-disable` comment while
  // the config never turned it on, so the comment suppressed nothing — twelve of the
  // fourteen dead disables #7680 removed were this shape.
  //
  // `no-sparse-arrays`: a hole in an array literal is almost always a typo. One
  // finding (tests/models-factory.test.js), deliberate and disabled in place.
  'no-sparse-arrays': 'error',
  // `no-new`: `new X()` for its side effect only. 15 findings, all deliberate and
  // disabled in place: 6 construct a RegExp / TextDecoder / Intl.DateTimeFormat purely
  // so the constructor's throw validates the input, 9 are tests constructing an object
  // whose constructor does the work under test.
  'no-new': 'error',

  // DELIBERATELY OFF, with the count each would find (measured with inline config
  // ignored over src/ tests/ scripts/, 2026-12-03), so nobody re-derives it:
  //
  // `no-control-regex` (29): this package drives a PTY and parses/strips ANSI, so a
  // control character in a regex is the purpose of the regex, not a slip. Every one of
  // the 29 is a terminal-escape strip, a control-character sanitiser, or a test
  // asserting that one worked. Enabling it buys 29 suppression comments and no
  // finding. The three disables that named it were dead and are removed.
  //
  // `require-yield` (27): every one is an async-generator stub that throws or never
  // yields, which is how this suite builds a stream that fails mid-turn
  // (`async *[Symbol.asyncIterator]() { throw err }`), plus `idlePrompt` in
  // claude-model-refresh.js, an input stream that deliberately never yields. A
  // generator that should have yielded and does not is not a shape this code has.
  //
  // Not `extends eslint:recommended`: recommended also enables rules (`no-empty`,
  // `no-prototype-builtins`, ...) this package has never been measured against, and
  // the answer to "a hardcoded list beside a growing set" is a measured opt-in per
  // rule here, each with its count, rather than an unmeasured bulk adoption.
}

export default [
  {
    // An `eslint-disable` that suppresses nothing is a defect, not a leftover. That is
    // exactly what a disable naming a rule this config never enabled is (#7706), and
    // ESLint reports both the same way. The default is `warn`, which is the bucket
    // nobody reads; `error` makes the invariant "every disable names an enabled rule
    // and still has a finding to suppress" a gate. Applies to every block below.
    linterOptions: { reportUnusedDisableDirectives: 'error' },
  },
  {
    files: ['src/**/*.js'],
    languageOptions: { ecmaVersion: 2024, sourceType: 'module', globals: NODE_GLOBALS },
    rules: SHARED_RULES,
  },
  {
    // `tests/` was in the ignore list until #7664, so NOTHING linted it — while
    // the CI-guard work of 2026-09 alone added roughly a thousand lines of new
    // logic to `tests/helpers/`. `no-undef` is the rule that earns its place
    // here: in a test file an undefined identifier is a missing import or a
    // typo, and the suite can still pass around it when the line sits in a
    // branch no case reaches.
    files: ['tests/**/*.js', 'tests/**/*.mjs'],
    languageOptions: { ecmaVersion: 2024, sourceType: 'module', globals: NODE_GLOBALS },
    rules: SHARED_RULES,
  },
  {
    // `scripts/` was never linted either, and it is not the lesser half: it holds
    // the custom CI guards (`lint-session-opt-forwarding.mjs`,
    // `lint-tests-state-file-path.mjs`, `lint-entry-point-guard.mjs`, and six
    // more) that CI's Server Lint job runs as its actual gates. Covering
    // `tests/` while leaving those unchecked would be the adjacent-field
    // pattern this repo keeps hitting. It costs 0 errors and 1 warning.
    //
    // Note for anyone tempted by `eslint .` instead: that reports these files as
    // clean 0/0 while applying NO rules to them, because no `files:` block
    // matches — a false clean, which is worse than not scanning them at all.
    files: ['scripts/**/*.js', 'scripts/**/*.mjs'],
    languageOptions: { ecmaVersion: 2024, sourceType: 'module', globals: NODE_GLOBALS },
    rules: SHARED_RULES,
  },
  {
    // `tests/smoke-test.mjs` hands functions to Playwright's `page.evaluate`,
    // which runs them in the BROWSER — `document` there is correct, not a bug.
    // NODE_GLOBALS is spread explicitly. Flat config MERGES `globals` across
    // matching blocks rather than replacing them — measured: this file uses
    // `process`, `console`, `fetch` AND `document` and lints clean either way,
    // and `document` does not leak to a sibling test file. So the spread is not
    // a fix; it means a reader does not have to know that, and the block stays
    // correct if the merge semantics ever change (#7679 review).
    // The scripted-turn section (#8243) keeps its in-page wait function in its own module.
    files: ['tests/smoke-test.mjs', 'tests/helpers/smoke-scripted-turns.mjs'],
    languageOptions: {
      globals: { ...NODE_GLOBALS, document: 'readonly', window: 'readonly', navigator: 'readonly' },
    },
  },
  {
    files: ['src/dashboard/**/*.js'],
    languageOptions: {
      globals: {
        // Browser globals
        window: 'readonly',
        document: 'readonly',
        localStorage: 'readonly',
        WebSocket: 'readonly',
        Notification: 'readonly',
        HTMLElement: 'readonly',
        Element: 'readonly',
        Event: 'readonly',
        KeyboardEvent: 'readonly',
        MutationObserver: 'readonly',
        ResizeObserver: 'readonly',
        navigator: 'readonly',
        Blob: 'readonly',
        // xterm.js globals (loaded via separate script tags)
        Terminal: 'readonly',
        FitAddon: 'readonly',
      },
    },
  },
  {
    // `src/dashboard-next/` is a Vite-built static bundle served by the
    // server; its `dist/assets/*.js` is minified browser code that would
    // otherwise trip every `no-undef` rule for `window`, `document`, etc.
    //
    // `tests/fixtures/` holds files that are DELIBERATELY malformed — the IDE
    // go-to-definition fixture references a symbol that does not exist, on
    // purpose. Linting a fixture asserts the opposite of what it is for.
    ignores: ['node_modules/', 'src/dashboard-next/', 'tests/fixtures/'],
  },
]
