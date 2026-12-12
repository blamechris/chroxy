/**
 * The verdict a hand-rolled harness reaches from its own counters — extracted so
 * it can be TESTED WITHOUT the harness's dependencies (#7657).
 *
 * `tests/smoke-test.mjs` is the sixteen-plus-one of #7654: it counts its own
 * cases and exited on `failed > 0`, so a run in which NO case executed reported
 * success. `.github/workflows/ci.yml`'s `Dashboard Smoke (Playwright)` job
 * invokes it directly, so nothing but those counters decides the verdict.
 *
 * WHAT THIS FLOOR CAN AND CANNOT DO, stated so nobody reads it as a merge gate:
 * `Dashboard Smoke (Playwright)` is NOT a required status check. CONTRIBUTING.md
 * records that deliberately — the job "has genuine PR-unrelated flake surface;
 * it needs a measured flake baseline before it can gate a merge" — so a red run,
 * including a correctly-reported HARNESS BROKEN, is informational today. This
 * floor makes a collapsed harness VISIBLE; making it BLOCKING is #7639's
 * question, not this one's. Verified against branch protection in review of
 * #7681, because a floor whose blocking power is assumed rather than checked is
 * the same class of claim this module exists to refuse.
 *
 * #7654 could not fold it in for a reason worth preserving: its behavioural
 * proof cannot run where the roster guard runs. That guard lives in
 * `scripts-tests`, which deliberately has no `npm ci` and no browser, while
 * this harness needs Playwright and a live server — so a neutered copy would
 * die for a reason unrelated to its floor, which is exactly the failure the
 * guard's "exactly one floor line" assertion exists to reject.
 *
 * Extracting the verdict is what resolves that. The floor now lives in a pure
 * function with no Playwright, no server and no filesystem, so its red proof
 * runs in the ordinary server suite — `tests/smoke-test-floor.test.js` — rather
 * than only inside the job it guards.
 *
 * A LOWER BOUND, not an equality. In required-IDE mode the calibration is
 * measured rather than assumed: SIXTEEN successful `Dashboard Smoke` runs
 * sampled across 2026-09-05 to 2026-09-10 each recorded exactly 22 cases —
 * 16/16, no variance. Review of
 * #7681 widened the sample from the three this comment first cited, two of
 * which were feature branches rather than main as claimed. The count is
 * not a constant the way the other sixteen are — several checks are explicitly
 * best-effort and record only on the paths they reach ("a missing cr-controls
 * is logged, not failed") — so an equality would go red on a legitimate branch
 * difference. The floor sits below the observed figure with room for that, and
 * far above the zero a broken harness produces.
 *
 * Without required IDE, the healthy base path records 16 cases: the IDE can
 * legitimately add none, and the two Control Room extras are best-effort
 * (#8435). Select the floor from the configured mode, never from which probes
 * happened to record results, so a collapsed required section cannot lower it.
 */
export const SMOKE_MIN_CASES = 18
const SMOKE_MIN_CASES_WITHOUT_IDE = 16

/**
 * The ONE decision for whether the IDE surface is required (#8435).
 * SMOKE_REQUIRE_IDE '1' -> strict; '0' -> lenient (explicit opt-out); anything
 * else (unset, '', 'true', a typo) is treated as unset, so a mistyped flag can
 * never loosen CI: unset is strict when CI is truthy (GitHub Actions always
 * sets CI=true) and lenient otherwise. Deleting the flag from the workflow
 * therefore cannot silently lower the floor.
 * @param {Record<string, string | undefined>} env
 */
export function requireIdeFrom(env) {
  const flag = env.SMOKE_REQUIRE_IDE
  if (flag === '1') return true
  if (flag === '0') return false
  const ci = env.CI
  return Boolean(ci) && ci !== '0' && ci.toLowerCase() !== 'false'
}

/**
 * The scripted-turn section (#8243, tests/helpers/smoke-scripted-turns.mjs) records
 * exactly this many cases when it runs to the end: one per label in its
 * SCRIPTED_CHECK_LABELS (smoke-test-floor.test.js pins the two together). Required
 * mode adds them to the floor, so a run that skipped the section, or lost a check
 * from it, is HARNESS BROKEN rather than a pass.
 */
export const SCRIPTED_MIN_CASES = 8

/**
 * Whether the scripted provider is required, decided exactly as requireIdeFrom decides
 * the IDE: SMOKE_REQUIRE_SCRIPTED '1' -> strict, '0' -> lenient, anything else is
 * unset, and unset is strict when CI is truthy (GitHub Actions always sets CI=true).
 * Dropping the flag from the workflow therefore cannot make the section optional.
 * @param {Record<string, string | undefined>} env
 */
export function requireScriptedFrom(env) {
  const flag = env.SMOKE_REQUIRE_SCRIPTED
  if (flag === '1') return true
  if (flag === '0') return false
  const ci = env.CI
  return Boolean(ci) && ci !== '0' && ci.toLowerCase() !== 'false'
}

/**
 * @param {boolean} [requireIde=false] The same mode used for IDE preconditions.
 * @param {boolean} [requireScripted=false] The same mode used for the scripted provider.
 */
export function smokeMinCases(requireIde = false, requireScripted = false) {
  return (requireIde ? SMOKE_MIN_CASES : SMOKE_MIN_CASES_WITHOUT_IDE) + (requireScripted ? SCRIPTED_MIN_CASES : 0)
}

/**
 * @param {{status: string}[]} results Whatever the harness recorded.
 * @param {number} minCases The floor this harness is held to.
 * @returns {{passed: number, failed: number, total: number, broken: boolean, exitCode: number, summary: string}}
 */
export function harnessVerdict(results, minCases) {
  const passed = results.filter(r => r.status === 'PASS').length
  const failed = results.filter(r => r.status === 'FAIL').length
  const total = results.length
  // The floor is checked BEFORE the failure count, and the order is the whole
  // point: `failed > 0` is false for an empty run, so a harness that stopped
  // executing reports success unless something asks how many cases it ran.
  const broken = total < minCases
  return {
    passed,
    failed,
    total,
    broken,
    exitCode: broken || failed > 0 ? 1 : 0,
    summary: broken
      ? `HARNESS BROKEN: ran ${total} cases, expected at least ${minCases}. A case stopped ` +
        'executing — that is a shrinking suite, not a passing one.'
      : `${passed} passed, ${failed} failed`,
  }
}
