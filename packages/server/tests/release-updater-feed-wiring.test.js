import { before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { readWorkflows, stepInput, stepRun } from './helpers/workflow-reader.js'
import { isPublishingJob, jobIf, stepPublishesImage, stepWithInput, transitiveNeeds } from './helpers/release-publish.js'

/**
 * release.yml: the updater feed is built, re-signed and verified correctly
 * (#8906, #8917).
 *
 * The scripts have their own tests (scripts/__tests__/updater-feed.test.mjs);
 * what nothing else pins is the WIRING, which is where this class of bug lives.
 * Two layers:
 *
 *  1. ORDER (structural): Sign MSI < re-sign < write-feed < upload on Windows,
 *     native signature checks before either upload, and merge < verify <
 *     upload in the job that gates both publication jobs. Ref guards keep
 *     branch rehearsals out of publication.
 *  2. BEHAVIOUR (executed): each updater step's `run:` block is extracted with
 *     the workflow reader and EXECUTED in bash against stub `cargo` / `node`
 *     commands that record their argv. A substring check cannot tell
 *     `--require-platform windows-x86_64` from a comment mentioning it, nor
 *     `exit 1` from `exit 0`; running the block can.
 *
 * `issuesFor(jobs)` returns every problem found, so the same checks that gate
 * the real workflow are shown to go RED on mutated copies of it below.
 *
 * Bash runs with `-e` (as GitHub's `shell: bash` does) and must stay runnable on
 * macOS bash 3.2 and Linux. Skipped on win32 (stub scripts are POSIX shell).
 */

const STEP_NAMES = {
  detect: 'Detect signed-version support (tauri signer)',
  sign: 'Sign MSI (Azure Trusted Signing)',
  resign: 'Re-sign MSI for the updater (after Authenticode)',
  winFeed: 'Write and verify updater feed (Windows)',
  macFeed: 'Write and verify updater feed (macOS)',
  macSignature: 'Verify macOS Developer ID signature and notarization',
  winSignature: 'Verify Windows Authenticode signature',
  upload: 'Upload artifact',
  fetchMac: 'Download macOS artifact',
  fetchWin: 'Download Windows artifact',
  uploadVerified: 'Upload verified updater feed',
  fetchVerified: 'Download verified updater feed',
  login: 'Log in to GHCR',
  inventory: 'Verify release asset inventory',
  merge: 'Merge Tauri updater feeds',
  verify: 'Verify merged updater feed',
  release: 'Create GitHub Release',
  releaseBare: 'Create GitHub Release (installers only)',
  mode: 'Decide updater feed mode',
}

const REPO = 'octo/chroxy'
const TAG_ONLY = "startsWith(github.ref, 'refs/tags/v')"
const FEED_SIGNED = `${TAG_ONLY} && steps.mode.outputs.signed == 'true'`
const MAC_DIR = 'packages/desktop/src-tauri/target/universal-apple-darwin/release/bundle/macos'
const WIN_REL = 'src-tauri/target/x86_64-pc-windows-msvc/release/bundle/msi'
const WIN_DIR = `packages/desktop/${WIN_REL}`

const names = (job) => job.steps.map((s) => stepInput(s, 'name'))
const at = (job, name) => names(job).indexOf(name)
const stepNamed = (job, name) => job.steps[at(job, name)]

// ---------------------------------------------------------------- stubs

const NODE_STUB = `#!/bin/bash
if [ "$1" = "-p" ]; then printf '%s\\n' "$STUB_VERSION"; exit 0; fi
{ echo "---"; for a in "$@"; do printf '%s\\n' "$a"; done; } >> "$REC"
exit "\${STUB_NODE_EXIT:-0}"
`

// Prints a clap-like --help. Like clap's \`env =\`, it echoes the CURRENT value of the
// signing variables; STUB_HELP_MODE picks where the option declaration / trap goes.
const CARGO_STUB = `#!/bin/bash
if [ "$1 $2 $3 $4" = "tauri signer sign --help" ]; then
  echo "Sign a file"
  echo "Options:"
  echo "  -p, --password <PASSWORD>"
  echo "          Set private key password when signing [env: TAURI_SIGNING_PRIVATE_KEY_PASSWORD=\${TAURI_SIGNING_PRIVATE_KEY_PASSWORD}]"
  # a value wrapped onto its own line, as a long env value can be
  if [ -n "\${TAURI_SIGNING_PRIVATE_KEY_PASSWORD:-}" ]; then echo "          \${TAURI_SIGNING_PRIVATE_KEY_PASSWORD}"; fi
  if [ "$STUB_HELP_MODE" = "mention" ]; then
    echo "          Older CLIs: pass --app-version to a newer signer."
  fi
  if [ "$STUB_HELP_MODE" = "declared" ]; then
    echo "      --app-version <APP_VERSION>"
    echo "          Bind the signature to this app version."
  fi
  echo "  -h, --help"
  exit 0
fi
{ echo "---"; for a in "$@"; do printf '%s\\n' "$a"; done; } >> "$REC"
`

/** A scratch repo layout with stub commands on PATH. */
function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'release-wiring-'))
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  for (const [name, body] of [['node', NODE_STUB], ['cargo', CARGO_STUB]]) {
    writeFileSync(join(bin, name), body)
    chmodSync(join(bin, name), 0o755)
  }
  const touch = (rel, text = 'x') => {
    const full = join(dir, rel)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, text)
  }
  return { dir, bin, touch, rec: join(dir, 'rec.txt'), ghEnv: join(dir, 'github_env.txt'), ghOut: join(dir, 'github_output.txt') }
}

/** Execute a step's run block. Returns {status, stdout, stderr, calls, ghEnv}. */
function exec(step, sb, { cwd = '.', env = {} } = {}) {
  const run = stepRun(step)
  assert.ok(run, 'step has a run block')
  writeFileSync(sb.rec, '')
  writeFileSync(sb.ghEnv, '')
  writeFileSync(sb.ghOut, '')
  const r = spawnSync('bash', ['-e', '-c', run], {
    cwd: join(sb.dir, cwd),
    encoding: 'utf8',
    timeout: 30000,
    env: {
      PATH: `${sb.bin}:/usr/bin:/bin`,
      HOME: sb.dir,
      REC: sb.rec,
      GITHUB_ENV: sb.ghEnv,
      GITHUB_OUTPUT: sb.ghOut,
      GITHUB_REPOSITORY: REPO,
      STUB_VERSION: '1.2.3',
      ...env,
    },
  })
  const calls = readFileSync(sb.rec, 'utf8').split('---\n').filter(Boolean).map((c) => c.split('\n').filter((l) => l !== ''))
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, calls, ghEnv: readFileSync(sb.ghEnv, 'utf8'), ghOut: readFileSync(sb.ghOut, 'utf8') }
}

const hasPair = (args, flag, value) => args.some((a, i) => a === flag && args[i + 1] === value)

// ----------------------------------------------------------------- rules

/** Pure rule over parsed release jobs: returns a list of problems (empty = correct). */
export function issuesFor(jobs) {
  const issues = []
  const byId = new Map(jobs.map((job) => [job.id, job]))
  const win = byId.get('desktop-windows')
  const mac = byId.get('desktop-macos')
  const gate = byId.get('verify-updater')
  const docker = byId.get('docker')
  const rel = byId.get('github-release')
  for (const [id, job] of Object.entries({ 'desktop-windows': win, 'desktop-macos': mac, 'verify-updater': gate, docker, 'github-release': rel })) {
    if (!job) issues.push(`job ${id} not found`)
  }
  if (issues.length) return issues

  // ---- order
  const order = (j, label, ...stepNames) => {
    const idx = stepNames.map((n) => at(j, n))
    stepNames.forEach((n, i) => { if (idx[i] === -1) issues.push(`${label}: step "${n}" not found`) })
    if (idx.includes(-1)) return
    for (let i = 1; i < idx.length; i++) {
      if (!(idx[i - 1] < idx[i])) issues.push(`${label}: "${stepNames[i - 1]}" must come before "${stepNames[i]}"`)
    }
  }
  order(win, win.id, STEP_NAMES.sign, STEP_NAMES.winSignature, STEP_NAMES.resign, STEP_NAMES.winFeed, STEP_NAMES.upload)
  order(mac, mac.id, 'Build Tauri app (universal)', STEP_NAMES.macSignature, STEP_NAMES.macFeed, STEP_NAMES.upload)
  order(gate, gate.id, STEP_NAMES.mode, STEP_NAMES.inventory, STEP_NAMES.merge, STEP_NAMES.verify, STEP_NAMES.uploadVerified)
  order(rel, rel.id, STEP_NAMES.fetchVerified, STEP_NAMES.release)
  if (issues.length) return issues

  // ---- guards
  const guard = (j, label, name, ...needles) => {
    const cond = stepInput(stepNamed(j, name), 'if') || ''
    for (const n of needles) if (!cond.includes(n)) issues.push(`${label}: "${name}" must be guarded by ${n} (got "${cond}")`)
  }
  guard(win, 'desktop-windows', STEP_NAMES.resign, "env.UPDATER_SIGN_ENABLED == 'true'", "env.SIGN_ENABLED == 'true'")
  guard(win, 'desktop-windows', STEP_NAMES.winFeed, "env.UPDATER_SIGN_ENABLED == 'true'")
  guard(mac, 'desktop-macos', STEP_NAMES.macFeed, "env.UPDATER_SIGN_ENABLED == 'true'")

  const requireTagCondition = (job, name, condition) => {
    if (condition !== TAG_ONLY) issues.push(`${job.id}: "${name}" must run only for release tags`)
  }
  for (const [job, stepNames] of [
    [mac, [STEP_NAMES.macSignature]],
    [gate, [STEP_NAMES.mode, STEP_NAMES.fetchMac, STEP_NAMES.fetchWin]],
    [docker, [STEP_NAMES.login]],
  ]) {
    for (const name of stepNames) {
      const step = stepNamed(job, name)
      requireTagCondition(job, name, step && stepInput(step, 'if'))
      const ignoreErrors = step && stepInput(step, 'continue-on-error')
      if (ignoreErrors && ignoreErrors !== 'false') issues.push(`${job.id}: "${name}" must fail the job on error`)
    }
  }
  // The Authenticode check runs for tags only, and only when signing is configured:
  // with no Azure secrets the MSI is intentionally unsigned (docs/release-signing.md).
  {
    const step = stepNamed(win, STEP_NAMES.winSignature)
    const condition = step && stepInput(step, 'if')
    if (condition !== `${TAG_ONLY} && env.SIGN_ENABLED == 'true'`) {
      issues.push(`${win.id}: "${STEP_NAMES.winSignature}" must run only for release tags when Authenticode signing is enabled (got "${condition}")`)
    }
    const ignoreErrors = step && stepInput(step, 'continue-on-error')
    if (ignoreErrors && ignoreErrors !== 'false') issues.push(`${win.id}: "${STEP_NAMES.winSignature}" must fail the job on error`)
  }
  // The feed checks are mandatory whenever updater signing is on in both desktop builds,
  // and only then: with it off in both, the release ships the installers alone.
  for (const name of [STEP_NAMES.inventory, STEP_NAMES.merge, STEP_NAMES.verify, STEP_NAMES.uploadVerified]) {
    const step = stepNamed(gate, name)
    if ((step && stepInput(step, 'if')) !== FEED_SIGNED) issues.push(`${gate.id}: "${name}" must run only for release tags when the updater feed is signed`)
    const ignoreErrors = step && stepInput(step, 'continue-on-error')
    if (ignoreErrors && ignoreErrors !== 'false') issues.push(`${gate.id}: "${name}" must fail the job on error`)
  }
  for (const [name, want] of [[STEP_NAMES.fetchVerified, 'true'], [STEP_NAMES.release, 'true'], [STEP_NAMES.releaseBare, 'false']]) {
    const step = stepNamed(rel, name)
    if ((step && stepInput(step, 'if')) !== `needs.${gate.id}.outputs.signed == '${want}'`) {
      issues.push(`${rel.id}: "${name}" must run only when the updater feed signed output is '${want}'`)
    }
  }
  if (stepWithInput(stepNamed(rel, STEP_NAMES.releaseBare), 'files') !== 'artifacts/macos/dmg/*.dmg\nartifacts/windows/msi/*.msi') {
    issues.push(`${rel.id}: "${STEP_NAMES.releaseBare}" must attach exactly the DMG and MSI`)
  }
  // Without these exact wirings the mode step would read empty values, and a missing
  // verify-updater output would skip BOTH release steps without failing anything.
  for (const [label, j] of [['desktop-macos', mac], ['desktop-windows', win]]) {
    if (!j.body.some((line) => line.trim() === 'updater_signed: ${{ steps.signing_env.outputs.updater }}')) {
      issues.push(`${label}: must expose updater_signed from the signing env step`)
    }
  }
  if (!gate.body.some((line) => line.trim() === 'signed: ${{ steps.mode.outputs.signed }}')) {
    issues.push(`${gate.id}: must expose the mode step's signed output`)
  }
  {
    const step = stepNamed(gate, STEP_NAMES.mode)
    for (const want of ['MAC_SIGNED: ${{ needs.desktop-macos.outputs.updater_signed }}', 'WIN_SIGNED: ${{ needs.desktop-windows.outputs.updater_signed }}']) {
      if (!step.some((line) => line.trim() === want)) issues.push(`${gate.id}: "${STEP_NAMES.mode}" must read ${want}`)
    }
  }
  {
    const step = stepNamed(gate, STEP_NAMES.mode)
    const mode = (mac, win) => {
      const sb = sandbox()
      try {
        return exec(step, sb, { env: { MAC_SIGNED: mac, WIN_SIGNED: win } })
      } finally {
        rmSync(sb.dir, { recursive: true, force: true })
      }
    }
    for (const [mac, win, status, out] of [['true', 'true', 0, 'signed=true\n'], ['false', 'false', 0, 'signed=false\n'], ['true', 'false', 1, ''], ['false', 'true', 1, ''], ['', '', 1, ''], ['true', '', 1, '']]) {
      const r = mode(mac, win)
      if (r.status !== status || r.ghOut !== out) issues.push(`${gate.id} mode (mac='${mac}', win='${win}'): exit ${r.status} wrote ${JSON.stringify(r.ghOut)}, want exit ${status} ${JSON.stringify(out)}`)
    }
  }
  const imagePushes = docker.steps.filter(stepPublishesImage)
  if (imagePushes.length === 0) issues.push('docker: no publishing step found')
  for (const step of imagePushes) requireTagCondition(docker, stepInput(step, 'name'), stepInput(step, 'if'))
  requireTagCondition(rel, 'GitHub Release job', jobIf(rel.body))

  for (const desktop of [mac, win]) {
    if (!transitiveNeeds(byId, gate.id).has(desktop.id)) issues.push(`${gate.id} must need ${desktop.id}`)
  }
  for (const publisher of jobs.filter(isPublishingJob)) {
    if (!transitiveNeeds(byId, publisher.id).has(gate.id)) issues.push(`${publisher.id} must need ${gate.id}`)
  }

  for (const [job, stepNames] of [
    [gate, [STEP_NAMES.fetchMac, STEP_NAMES.fetchWin]],
    [rel, [STEP_NAMES.fetchMac, STEP_NAMES.fetchWin, STEP_NAMES.fetchVerified]],
  ]) {
    for (const name of stepNames) {
      const step = stepNamed(job, name)
      if (!step || stepInput(step, 'uses') !== 'actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333' ||
          stepInput(step, 'digest-mismatch') !== 'error') {
        issues.push(`${job.id}: "${name}" must fail on an artifact digest mismatch`)
      }
    }
  }

  const feedUpload = stepNamed(gate, STEP_NAMES.uploadVerified)
  const feedDownload = stepNamed(rel, STEP_NAMES.fetchVerified)
  if (!feedUpload.some((line) => line.trim() === 'name: chroxy-updater') ||
      stepInput(feedUpload, 'path') !== 'artifacts/updater/latest.json' ||
      stepInput(feedUpload, 'if-no-files-found') !== 'error' ||
      !feedDownload.some((line) => line.trim() === 'name: chroxy-updater') ||
      stepInput(feedDownload, 'path') !== 'artifacts/updater') {
    issues.push('the release must consume the verified updater artifact')
  }

  // ---- detect (both jobs)
  for (const [label, j] of [['desktop-windows', win], ['desktop-macos', mac]]) {
    if (at(j, STEP_NAMES.detect) === -1) { issues.push(`${label}: step "${STEP_NAMES.detect}" not found`); continue }
    if (at(j, STEP_NAMES.detect) > Math.min(...['Build Tauri app (MSI)', 'Build Tauri app (universal)'].map((n) => at(j, n)).filter((i) => i !== -1))) {
      issues.push(`${label}: detect step must run before the build`)
    }
    const step = stepNamed(j, STEP_NAMES.detect)
    const probe = (mode, extraEnv) => {
      const sb = sandbox()
      try {
        return exec(step, sb, { env: { STUB_HELP_MODE: mode, ...extraEnv } })
      } finally {
        rmSync(sb.dir, { recursive: true, force: true })
      }
    }
    const expect = (r, want, what) => {
      if (r.status !== 0) issues.push(`${label} detect (${what}): exited ${r.status}: ${r.stderr}`)
      else if (r.ghEnv !== `SIGNED_VERSION_SUPPORTED=${want}\n`) issues.push(`${label} detect (${what}): wrote ${JSON.stringify(r.ghEnv)}, want SIGNED_VERSION_SUPPORTED=${want}`)
    }
    expect(probe('declared', {}), 'true', 'option declared')
    expect(probe('absent', {}), 'false', 'option absent')
    expect(probe('mention', {}), 'false', 'flag only mentioned inside prose')
    // clap echoes env values: a password containing the flag must not flip the probe
    expect(probe('absent', { TAURI_SIGNING_PRIVATE_KEY_PASSWORD: 'x --app-version y' }), 'false', 'flag inside a printed env value')
    expect(probe('absent', { TAURI_SIGNING_PRIVATE_KEY_PASSWORD: '--app-version' }), 'false', 'env value wrapped onto its own line')
    expect(probe('declared', { TAURI_SIGNING_PRIVATE_KEY_PASSWORD: 'hunter2' }), 'true', 'option declared, password set')
  }

  // ---- Windows re-sign
  {
    const step = stepNamed(win, STEP_NAMES.resign)
    const msi = `${WIN_REL}/Chroxy_1.2.3_x64_en-US.msi`
    for (const supported of ['true', 'false']) {
      const sb = sandbox()
      try {
        sb.touch(`packages/desktop/${msi}`)
        const r = exec(step, sb, { cwd: 'packages/desktop', env: { SIGNED_VERSION_SUPPORTED: supported } })
        const want = supported === 'true' ? ['tauri', 'signer', 'sign', '--app-version', '1.2.3', msi] : ['tauri', 'signer', 'sign', msi]
        if (r.status !== 0) issues.push(`re-sign (supported=${supported}) exited ${r.status}: ${r.stderr}`)
        else if (r.calls.length !== 1 || JSON.stringify(r.calls[0]) !== JSON.stringify(want)) {
          issues.push(`re-sign (supported=${supported}) ran cargo with ${JSON.stringify(r.calls)}, want ${JSON.stringify(want)}`)
        }
      } finally {
        rmSync(sb.dir, { recursive: true, force: true })
      }
    }
    for (const [what, files] of [['two msi', ['a.msi', 'b.msi']], ['no msi', []]]) {
      const sb = sandbox()
      try {
        mkdirSync(join(sb.dir, 'packages/desktop', WIN_REL), { recursive: true })
        for (const f of files) sb.touch(`packages/desktop/${WIN_REL}/${f}`)
        const r = exec(step, sb, { cwd: 'packages/desktop', env: { SIGNED_VERSION_SUPPORTED: 'true' } })
        if (r.status === 0) issues.push(`re-sign with ${what} must fail`)
        if (r.calls.length !== 0) issues.push(`re-sign with ${what} must not call cargo`)
      } finally {
        rmSync(sb.dir, { recursive: true, force: true })
      }
    }
  }

  // ---- in-job feed steps
  const feedCases = [
    ['desktop-macos', mac, STEP_NAMES.macFeed, MAC_DIR, 'Chroxy.app.tar.gz', ['darwin-aarch64', 'darwin-x86_64']],
    ['desktop-windows', win, STEP_NAMES.winFeed, WIN_DIR, 'Chroxy_1.2.3_x64_en-US.msi', ['windows-x86_64']],
  ]
  for (const [label, j, name, dirRel, file, platforms] of feedCases) {
    const step = stepNamed(j, name)
    for (const supported of ['true', 'false']) {
      const sb = sandbox()
      try {
        sb.touch(`${dirRel}/${file}`)
        const r = exec(step, sb, { env: { SIGNED_VERSION_SUPPORTED: supported } })
        if (r.status !== 0) { issues.push(`${label} feed step (supported=${supported}) exited ${r.status}: ${r.stderr}`); continue }
        const build = r.calls.find((c) => c[0].endsWith('build-updater-feed.mjs'))
        const verify = r.calls.find((c) => c[0].endsWith('verify-updater-feed.mjs'))
        if (!build || !verify) { issues.push(`${label} feed step did not run both build-updater-feed and verify-updater-feed (${JSON.stringify(r.calls)})`); continue }
        const base = `https://github.com/${REPO}/releases/download/v1.2.3`
        if (!hasPair(build, '--version', '1.2.3')) issues.push(`${label} build step: missing --version 1.2.3`)
        if (!hasPair(build, '--base-url', base)) issues.push(`${label} build step: wrong --base-url ${JSON.stringify(build)}`)
        for (const p of platforms) {
          if (!hasPair(build, '--platform', `${p}=${dirRel}/${file}`)) issues.push(`${label} build step: missing --platform ${p}`)
        }
        if (!hasPair(verify, '--expect-url-prefix', `${base}/`)) issues.push(`${label} verify step: missing/incorrect --expect-url-prefix ${JSON.stringify(verify)}`)
        if (!hasPair(verify, '--expect-version', '1.2.3')) issues.push(`${label} verify step: missing --expect-version 1.2.3`)
        if (!hasPair(verify, '--pubkey-from', 'packages/desktop/src-tauri/tauri.conf.json')) issues.push(`${label} verify step: missing --pubkey-from`)
        const requiresSigned = verify.includes('--require-signed-version')
        if (requiresSigned !== (supported === 'true')) {
          issues.push(`${label} verify step (supported=${supported}): --require-signed-version present=${requiresSigned}`)
        }
      } finally {
        rmSync(sb.dir, { recursive: true, force: true })
      }
    }
    // exactly one payload
    for (const [what, files] of [['two payloads', [file, `other-${file}`]], ['no payload', []]]) {
      const sb = sandbox()
      try {
        mkdirSync(join(sb.dir, dirRel), { recursive: true })
        for (const f of files) sb.touch(`${dirRel}/${f}`)
        const r = exec(step, sb, { env: { SIGNED_VERSION_SUPPORTED: 'true' } })
        if (r.status === 0) issues.push(`${label} feed step with ${what} must fail`)
        if (r.calls.length !== 0) issues.push(`${label} feed step with ${what} must not call node`)
      } finally {
        rmSync(sb.dir, { recursive: true, force: true })
      }
    }
  }

  // ---- downloaded fragments
  {
    const step = stepNamed(gate, STEP_NAMES.merge)
    const macFeed = 'artifacts/macos/macos/latest.json'
    const windowsFeed = 'artifacts/windows/msi/latest.json'
    const merge = (paths) => {
      const sb = sandbox()
      try {
        for (const platform of ['macos', 'windows']) mkdirSync(join(sb.dir, 'artifacts', platform), { recursive: true })
        for (const path of paths) sb.touch(path)
        return exec(step, sb)
      } finally {
        rmSync(sb.dir, { recursive: true, force: true })
      }
    }
    const both = merge([macFeed, windowsFeed])
    if (both.status !== 0 || JSON.stringify(both.calls) !== JSON.stringify([
      ['scripts/merge-updater-feeds.mjs', '--output', 'artifacts/updater/latest.json', macFeed, windowsFeed],
    ])) issues.push('updater merge must read the two platform fragments')
    for (const paths of [[], [macFeed], [windowsFeed], [macFeed, windowsFeed, 'artifacts/macos/duplicate/latest.json']]) {
      const failed = merge(paths)
      if (failed.status === 0 || failed.calls.length !== 0) issues.push('updater merge must fail unless each platform supplied exactly one fragment')
    }
  }

  // ---- merged feed verification
  {
    const step = stepNamed(gate, STEP_NAMES.verify)
    const run = (nodeExit = '0') => {
      const sb = sandbox()
      try {
        sb.touch('artifacts/updater/latest.json', '{}')
        return exec(step, sb, { env: { GITHUB_REF_NAME: 'v1.2.3', STUB_NODE_EXIT: nodeExit } })
      } finally {
        rmSync(sb.dir, { recursive: true, force: true })
      }
    }
    const ok = run()
    if (ok.status !== 0) issues.push(`release verify: feed exited ${ok.status}: ${ok.stderr}`)
    const v = ok.calls.find((c) => c[0].endsWith('verify-updater-feed.mjs'))
    if (!v) issues.push('release verify: did not run verify-updater-feed.mjs')
    else {
      for (const k of ['darwin-aarch64', 'darwin-x86_64', 'windows-x86_64']) {
        if (!hasPair(v, '--require-platform', k)) issues.push(`release verify: missing --require-platform ${k}`)
      }
      if (!hasPair(v, '--expect-url-prefix', `https://github.com/${REPO}/releases/download/v1.2.3/`)) issues.push('release verify: wrong --expect-url-prefix')
      if (!hasPair(v, '--expect-version', '1.2.3')) issues.push('release verify: missing --expect-version 1.2.3')
      if (!hasPair(v, '--feed', 'artifacts/updater/latest.json')) issues.push('release verify: wrong --feed')
      if (!hasPair(v, '--assets', 'artifacts')) issues.push('release verify: wrong --assets')
      if (!hasPair(v, '--pubkey-from', 'packages/desktop/src-tauri/tauri.conf.json')) issues.push('release verify: wrong --pubkey-from')
    }
    if (v?.includes('--require-signed-version')) {
      issues.push('release verify: desktop jobs enforce the signed version when supported')
    }
    if (run('1').status === 0) issues.push('release verify: a failing verifier must fail the step')
  }
  return issues
}

// -------------------------------------------------------------- the tests

describe('release.yml updater feed wiring (#8906, #8917)', { skip: process.platform === 'win32' }, () => {
  let jobs
  let yml
  before(async () => {
    const release = (await readWorkflows()).find((w) => w.name === 'release.yml')
    assert.ok(release, 'release.yml should exist')
    jobs = release.jobs
    yml = release.text
  })

  it('is wired correctly: order, guards, and every executed step behaves', () => {
    assert.deepEqual(issuesFor(jobs), [])
  })

  it('uses only the committed public key to verify the merged feed', () => {
    const gate = jobs.find((job) => job.id === 'verify-updater')
    assert.ok(!gate.body.some((line) => /secrets\./.test(line)), 'feed verification must not read signing secrets')
  })


  it('verifies the macOS app and the downloadable disk image', () => {
    const job = jobs.find((entry) => entry.id === 'desktop-macos')
    const step = stepNamed(job, STEP_NAMES.macSignature)
    const sb = sandbox()
    try {
      sb.touch(`${MAC_DIR}/Chroxy.app/Contents/Info.plist`)
      sb.touch(`${MAC_DIR}/../dmg/Chroxy Universal.dmg`)
      const codesign = `#!/bin/bash
[ "$1" = --verify ] || exit 1
for arg; do
  last="$arg"
  case "$arg" in
    "=anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists") requirement=developer-id ;;
  esac
done
case "$last" in
  *.app) signature="$APP_SIGNATURE" ;;
  *.dmg) signature="$DMG_SIGNATURE" ;;
  *) exit 1 ;;
esac
[ "$signature" != invalid ] || exit 1
if [ "$requirement" = developer-id ]; then
  [ "$signature" = valid ] || exit 1
fi
`
      writeFileSync(join(sb.bin, 'codesign'), codesign, { mode: 0o755 })
      writeFileSync(join(sb.bin, 'xcrun'), '#!/bin/bash\n[ "$*" = "stapler validate $APP_PATH" ] && [ "$NOTARIZATION" = yes ]\n', { mode: 0o755 })
      const run = ({ app = 'valid', dmg = 'valid', notarized = 'yes' } = {}) => exec(step, sb, {
        cwd: 'packages/desktop',
        env: {
          APP_SIGNATURE: app,
          DMG_SIGNATURE: dmg,
          NOTARIZATION: notarized,
          APP_PATH: 'src-tauri/target/universal-apple-darwin/release/bundle/macos/Chroxy.app',
        },
      })
      assert.equal(run().status, 0)
      for (const signature of ['invalid', 'adhoc']) {
        assert.equal(run({ app: signature }).status, 1, `app signature: ${signature}`)
        assert.equal(run({ dmg: signature }).status, 1, `DMG signature: ${signature}`)
      }
      assert.equal(run({ notarized: 'no' }).status, 1)
    } finally {
      rmSync(sb.dir, { recursive: true, force: true })
    }
  })

  it('requires an Authenticode-valid MSI when PowerShell is available', (t) => {
    const job = jobs.find((entry) => entry.id === 'desktop-windows')
    const step = stepNamed(job, STEP_NAMES.winSignature)
    const sb = sandbox()
    try {
      sb.touch(`${WIN_DIR}/Chroxy [fixture].msi`)
      const check = join(sb.dir, 'verify-msi.ps1')
      const fixture = `$ErrorActionPreference = 'Stop'
function Get-AuthenticodeSignature {
  param([string]$LiteralPath)
  if (!(Test-Path -LiteralPath $LiteralPath -PathType Leaf)) { throw 'Missing MSI' }
  [pscustomobject]@{ Status = $env:FIXTURE_SIGNATURE }
}
`
      writeFileSync(check, fixture + stepRun(step))
      const run = (status) => spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', check], {
        cwd: join(sb.dir, 'packages', 'desktop'),
        encoding: 'utf8',
        // PowerShell can take well over ten seconds to start on a busy runner.
        timeout: 60000,
        env: { PATH: process.env.PATH, HOME: sb.dir, FIXTURE_SIGNATURE: status },
      })
      const signed = run('Valid')
      if (signed.error?.code === 'ENOENT') {
        t.skip('PowerShell is unavailable on this test host')
        return
      }
      assert.ifError(signed.error)
      assert.equal(signed.status, 0, signed.stderr)
      const unsigned = run('NotSigned')
      assert.ifError(unsigned.error)
      assert.equal(unsigned.status, 1)
      sb.touch(`${WIN_DIR}/duplicate.msi`)
      const duplicate = run('Valid')
      assert.ifError(duplicate.error)
      assert.equal(duplicate.status, 1)
    } finally {
      rmSync(sb.dir, { recursive: true, force: true })
    }
  })

  it('requires both signed updater payloads and the downloadable DMG', () => {
    const gate = jobs.find((entry) => entry.id === 'verify-updater')
    const expected = [
      'artifacts/macos/dmg/Chroxy Universal.dmg',
      'artifacts/macos/macos/Chroxy.app.tar.gz',
      'artifacts/macos/macos/Chroxy.app.tar.gz.sig',
      'artifacts/windows/msi/Chroxy.msi',
      'artifacts/windows/msi/Chroxy.msi.sig',
    ]
    const run = (paths) => {
      const sb = sandbox()
      try {
        for (const file of paths) sb.touch(file)
        return exec(stepNamed(gate, STEP_NAMES.inventory), sb)
      } finally {
        rmSync(sb.dir, { recursive: true, force: true })
      }
    }
    assert.equal(run(expected).status, 0)
    for (const missing of expected) assert.equal(run(expected.filter((file) => file !== missing)).status, 1, missing)
    assert.equal(run([...expected, 'artifacts/macos/dmg/Another.dmg']).status, 1)
    assert.equal(run([...expected, 'artifacts/macos/macos/Extra.app.tar.gz.sig']).status, 1)
    const nestedDmg = 'artifacts/macos/macos/Chroxy.app/Contents/Resources/Another.dmg'
    assert.equal(run([...expected, nestedDmg]).status, 0)
    assert.equal(run([...expected.slice(1), nestedDmg]).status, 1)
    const release = jobs.find((entry) => entry.id === 'github-release')
    assert.equal(stepWithInput(stepNamed(release, STEP_NAMES.release), 'files'), [
      'artifacts/macos/dmg/*.dmg',
      'artifacts/macos/macos/*.app.tar.gz',
      'artifacts/macos/macos/*.app.tar.gz.sig',
      'artifacts/windows/msi/*.msi',
      'artifacts/windows/msi/*.msi.sig',
      'artifacts/updater/latest.json',
    ].join('\n'))
  })

  const issuesAfter = async (mutate) => {
    const dir = mkdtempSync(join(tmpdir(), 'release-wiring-wf-'))
    try {
      const out = mutate(yml)
      assert.notEqual(out, yml, 'mutation must change the workflow')
      writeFileSync(join(dir, 'release.yml'), out)
      const wf = (await readWorkflows(pathToFileURL(`${dir}/`))).find((w) => w.name === 'release.yml')
      return issuesFor(wf.jobs)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // Replace the FIRST occurrence of `from` that lies after `after` (a marker in the text).
  const replaceAfter = (text, after, from, to) => {
    const base = text.indexOf(after)
    assert.notEqual(base, -1, `marker ${after} present`)
    const i = text.indexOf(from, base)
    assert.notEqual(i, -1, `${from} present after marker`)
    return text.slice(0, i) + to + text.slice(i + from.length)
  }
  const inVerifyStep = (text, from, to) => replaceAfter(text, `- name: ${STEP_NAMES.verify}`, from, to)
  const inResign = (text, from, to) => replaceAfter(text, `- name: ${STEP_NAMES.resign}`, from, to)
  const inDetect = (text, from, to) => replaceAfter(text, `- name: ${STEP_NAMES.detect}`, from, to)

  // Move block `a` after block `b` (both whole steps, b after a, within one job).
  const swapSteps = (text, nameA, nameB) => {
    const lines = text.split('\n')
    const startOf = (n, from = 0) => {
      const i = lines.slice(from).findIndex((l) => l.includes(`- name: ${n}`))
      return i === -1 ? -1 : i + from
    }
    const a = startOf(nameA)
    const b = a === -1 ? -1 : startOf(nameB, a + 1)
    assert.ok(a !== -1 && b !== -1, 'steps to swap exist in order')
    const nextStep = (from) => {
      const indent = /^(\s*)/.exec(lines[from])[1].length
      for (let i = from + 1; i < lines.length; i++) {
        const m = /^(\s*)- /.exec(lines[i])
        if (m && m[1].length === indent) return i
        if (/^ {0,2}\S/.test(lines[i])) return i
      }
      return lines.length
    }
    const aEnd = nextStep(a)
    const bEnd = nextStep(b)
    return [...lines.slice(0, a), ...lines.slice(b, bEnd), ...lines.slice(aEnd, b), ...lines.slice(a, aEnd), ...lines.slice(bEnd)].join('\n')
  }

  // [label, mutate(text), regex that at least one reported issue must match]
  const MUTATIONS = [
    ['drops --require-platform windows-x86_64 from the release verify', (t) => inVerifyStep(t, '--require-platform windows-x86_64', '--require-platform wrong-platform'), /--require-platform windows-x86_64/],
    ['the merge accepts missing or duplicate fragments', (t) => replaceAfter(t, '- name: Merge Tauri updater feeds', 'exit 1', 'exit 0'), /updater merge must fail unless each platform/],
    ['docker can publish without waiting for verification', (t) => replaceAfter(t, '  docker:', ', verify-updater]', ']'), /docker must need verify-updater/],
    ['the verifier can be skipped for tags', (t) => inVerifyStep(t, TAG_ONLY, 'false'), /Verify merged updater feed.*must run only for release tags/],
    ['the verifier can swallow failure', (t) => inVerifyStep(t, '            --require-platform windows-x86_64', '            --require-platform windows-x86_64 || true'), /a failing verifier must fail the step/],
    ['final release downloads can ignore a digest mismatch', (t) => replaceAfter(t, '  github-release:', 'digest-mismatch: error', 'digest-mismatch: warn'), /github-release:.*must fail on an artifact digest mismatch/],
    ['the image push runs on branch rehearsals', (t) => replaceAfter(t, '- name: Push the smoked image', TAG_ONLY, 'true'), /Push the smoked image.*must run only for release tags/],
    ['re-sign step guard replaced by if: false', (t) => inResign(t, "if: env.UPDATER_SIGN_ENABLED == 'true' && env.SIGN_ENABLED == 'true'", 'if: false'), /must be guarded by/],
    ['--app-version removed from the re-sign', (t) => inResign(t, 'SIGN_ARGS+=(--app-version "$VERSION")', ': keep'), /re-sign \(supported=true\)/],
    ['detect marks support false even when declared', (t) => inDetect(t, '--app-version|--app-version\\ *|--app-version=*) SUPPORTED=true', '--app-version|--app-version\\ *|--app-version=*) SUPPORTED=false'), /option declared/],
    ['detect matches the flag anywhere in the help', (t) => inDetect(t, '--app-version|--app-version\\ *|--app-version=*)', '*--app-version*)'), /flag only mentioned inside prose/],
    ['detect probe no longer unsets the signing variables', (t) => inDetect(t, 'unset TAURI_SIGNING_PRIVATE_KEY TAURI_SIGNING_PRIVATE_KEY_PASSWORD TAURI_SIGNING_PRIVATE_KEY_PATH; ', ''), /wrapped onto its own line/],
    ['github-release prefix points at /download/main/', (t) => inVerifyStep(t, 'releases/download/${GITHUB_REF_NAME}/', 'releases/download/main/'), /wrong --expect-url-prefix/],
    ['verifier invoked through echo instead of node', (t) => inVerifyStep(t, 'node scripts/verify-updater-feed.mjs', 'echo scripts/verify-updater-feed.mjs'), /did not run verify-updater-feed/],
    ['release verify drops --expect-version', (t) => inVerifyStep(t, '            --expect-version "${GITHUB_REF_NAME#v}" \\\n', ''), /missing --expect-version/],
    ['Windows feed step requires a signed version unconditionally', (t) => replaceAfter(t, `- name: ${STEP_NAMES.winFeed}`, 'if [ "${SIGNED_VERSION_SUPPORTED:-false}" = "true" ]; then', 'if true; then'), /--require-signed-version present=true/],
    ['macOS feed step drops the url prefix', (t) => replaceAfter(t, `- name: ${STEP_NAMES.macFeed}`, '            --expect-url-prefix "${BASE_URL}/" \\\n', ''), /desktop-macos verify step: missing\/incorrect --expect-url-prefix/],
    ['updater re-sign moved before Sign MSI', (t) => swapSteps(t, STEP_NAMES.sign, STEP_NAMES.resign), /must come before/],
    ['feed written after the artifact upload', (t) => swapSteps(t, STEP_NAMES.winFeed, STEP_NAMES.upload), /must come before/],
    ['verified feed uploaded before the verifier', (t) => swapSteps(t, STEP_NAMES.verify, STEP_NAMES.uploadVerified), /must come before/],
    ['the Windows signature check is disabled for tags', (t) => replaceAfter(t, `- name: ${STEP_NAMES.winSignature}`, TAG_ONLY, 'false'), /Verify Windows Authenticode signature.*must run only for release tags/],
    ['the Windows signature check runs without signing enabled', (t) => replaceAfter(t, `- name: ${STEP_NAMES.winSignature}`, " && env.SIGN_ENABLED == 'true'", ''), /Verify Windows Authenticode signature.*must run only for release tags when Authenticode signing is enabled/],
    ['the Windows signature check always passes', (t) => replaceAfter(t, `- name: ${STEP_NAMES.winSignature}`, "        shell: pwsh", "        continue-on-error: true\n        shell: pwsh"), /Verify Windows Authenticode signature.*must fail the job on error/],
    ['the signed-feed verifier no longer depends on the mode', (t) => inVerifyStep(t, " && steps.mode.outputs.signed == 'true'", ''), /Verify merged updater feed.*must run only for release tags when the updater feed is signed/],
    ['mixed updater signing is accepted', (t) => replaceAfter(t, '            echo "::error::Updater signing differs', 'exit 1', 'exit 0'), /mode \(mac='true', win='false'\)/],
    ['an unsigned release still requires the feed download', (t) => replaceAfter(t, `- name: ${STEP_NAMES.fetchVerified}`, "if: needs.verify-updater.outputs.signed == 'true'", "if: startsWith(github.ref, 'refs/tags/v')"), /Download verified updater feed.*must run only when the updater feed signed output is 'true'/],
    ['the installers-only release also publishes on a signed feed', (t) => replaceAfter(t, `- name: ${STEP_NAMES.releaseBare}`, "signed == 'false'", "signed != 'x'"), /installers only.*must run only when the updater feed signed output is 'false'/],
    ['verify-updater stops exposing the mode', (t) => replaceAfter(t, '    outputs:\n      signed:', 'steps.mode.outputs.signed', 'steps.mode.outputs.other'), /must expose the mode step's signed output/],
    ['the mode step reads the wrong desktop output', (t) => replaceAfter(t, 'WIN_SIGNED:', 'needs.desktop-windows.outputs.updater_signed', 'needs.desktop-macos.outputs.updater_signed'), /must read WIN_SIGNED/],
    ['a desktop job stops exposing updater_signed', (t) => replaceAfter(t, '    outputs:\n      updater_signed:', 'steps.signing_env.outputs.updater', 'steps.signing_env.outputs.x'), /must expose updater_signed/],
    ['verify step renamed away', (t) => t.replace(`- name: ${STEP_NAMES.resign}`, '- name: Something else'), /not found/],
  ]

  for (const [label, mutate, expected] of MUTATIONS) {
    it(`goes red when: ${label}`, async () => {
      const issues = await issuesAfter(mutate)
      assert.ok(issues.length > 0, 'mutation was not detected')
      assert.ok(issues.some((i) => expected.test(i)), `expected an issue matching ${expected}, got:\n${issues.join('\n')}`)
    })
  }
})
