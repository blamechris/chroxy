#!/usr/bin/env node
// Tests for scripts/chromium-missing-libs.mjs (#9487).
//
// The script decides which apt packages the Dashboard Smoke job installs, and
// whether it runs apt AT ALL. Its dangerous failure is the quiet one: "could not
// read Playwright's dependency list" looking like "nothing is missing", which
// would skip the install and let chromium fail later for an unrelated-looking
// reason (docs/false-safety-guards.md, "cannot check this" read as "nothing to
// check"). So the fail-closed cases are asserted at the PROCESS boundary: exit
// code 2 AND an empty stdout, because ci.yml feeds stdout to apt.
//
// Every case below must run. EXPECTED_CASES is asserted equal, not >=, the same
// floor the sibling harnesses use (#7653); harness-case-floor.test.mjs proves it fires.

import { drainStdioAndExit } from '../flush-and-exit.mjs'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  CannotDetermineError, PACKAGE_NAME, distroKey, requiredPackages, missingPackages, dpkgIsInstalled,
} from '../chromium-missing-libs.mjs'

const EXPECTED_CASES = 51

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'chromium-missing-libs.mjs')

let passed = 0
let failed = 0
const results = []
function check(name, cond) {
  if (cond) { passed++; results.push(`  PASS  ${name}`) }
  else { failed++; results.push(`  FAIL  ${name}`) }
}
const throwsCannot = (fn) => { try { fn(); return false } catch (e) { return e instanceof CannotDetermineError } }

const scratch = mkdtempSync(join(tmpdir(), 'chromium-missing-libs-'))
process.on('exit', () => rmSync(scratch, { recursive: true, force: true }))

// Synthetic table, same shape as playwright-core's nativeDeps.js (a CommonJS
// module exporting `deps`). Written fresh, never read from the real install.
const KEY = 'ubuntu24.04-x64'
const DEPS = {
  [KEY]: {
    tools: ['xvfb', 'fonts-liberation', 'xfonts-scalable', 'libfontconfig1', 'libfreetype6'],
    chromium: ['libnss3', 'libgbm1', 'libasound2t64'],
  },
}
const writeDeps = (name, deps) => {
  const p = join(scratch, name)
  writeFileSync(p, `exports.deps = ${JSON.stringify(deps)}\n`)
  return p
}
const goodDeps = writeDeps('good.js', DEPS)
const writeList = (name, pkgs) => {
  const p = join(scratch, name)
  writeFileSync(p, pkgs.join('\n') + '\n')
  return p
}
const cli = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' })

// --- requiredPackages ---------------------------------------------------------
const req = requiredPackages(DEPS, KEY)
check('required = chromium list plus the font-rendering libs', JSON.stringify(req) === JSON.stringify(['libnss3', 'libgbm1', 'libasound2t64', 'libfontconfig1', 'libfreetype6']))
check('font packages and xvfb are never required', !req.some((p) => /^(xvfb|fonts-|xfonts-|ttf-)/.test(p)))
check('unknown distro key throws CannotDetermine', throwsCannot(() => requiredPackages(DEPS, 'ubuntu99.04-x64')))
check('the unknown-distro message names the key', (() => { try { requiredPackages(DEPS, 'ubuntu99.04-x64') } catch (e) { return e.message.includes('ubuntu99.04-x64') } return false })())
check('empty chromium list throws (never "nothing required")', throwsCannot(() => requiredPackages({ [KEY]: { tools: [], chromium: [] } }, KEY)))
check('missing chromium list throws', throwsCannot(() => requiredPackages({ [KEY]: { tools: [] } }, KEY)))
check('non-string chromium entry throws', throwsCannot(() => requiredPackages({ [KEY]: { chromium: ['libnss3', 7] } }, KEY)))
check('no deps table throws', throwsCannot(() => requiredPackages(undefined, KEY)))

// --- missingPackages (the injectable seam) -------------------------------------
check('all installed gives an empty list', missingPackages(req, () => true).length === 0)
check('lists exactly the missing ones, in order', JSON.stringify(missingPackages(req, (p) => p !== 'libgbm1' && p !== 'libfreetype6')) === JSON.stringify(['libgbm1', 'libfreetype6']))
check('none installed lists everything', missingPackages(req, () => false).length === req.length)
check('a seam that cannot answer propagates, not "missing none"', throwsCannot(() => missingPackages(req, () => { throw new CannotDetermineError('x') })))

// --- distroKey -----------------------------------------------------------------
check('os-release plus x64 gives playwright\'s key', distroKey('ID=ubuntu\nVERSION_ID="24.04"\n', 'x64') === 'ubuntu24.04-x64')
check('arm64 maps through', distroKey('ID=debian\nVERSION_ID="12"\n', 'arm64') === 'debian12-arm64')
check('empty os-release throws', throwsCannot(() => distroKey('', 'x64')))
check('unsupported arch throws', throwsCannot(() => distroKey('ID=ubuntu\nVERSION_ID="24.04"\n', 'ia32')))

// --- dpkgIsInstalled (fake runner, no dpkg needed) -----------------------------
const fake = (r) => () => r
let seenArgs = null
const recording = (r) => (cmd, args) => { seenArgs = [cmd, args]; return r }
check('dpkg status "installed" counts', dpkgIsInstalled('p', fake({ status: 0, stdout: 'installed' })) === true)
check('multi-arch: two "installed" lines count as installed', dpkgIsInstalled('p', fake({ status: 0, stdout: 'installed\ninstalled\n' })) === true)
check('multi-arch: one non-installed arch plus one installed counts', dpkgIsInstalled('p', fake({ status: 0, stdout: 'config-files\ninstalled\n' })) === true)
dpkgIsInstalled('libx', recording({ status: 0, stdout: 'installed\n' }))
check('dpkg-query argv is exactly -W, the newline-terminated format, the package', JSON.stringify(seenArgs) === JSON.stringify(['dpkg-query', ['-W', '-f=${db:Status-Status}\n', 'libx']]))
check('dpkg-query format ends in a real newline (multi-arch fix)', seenArgs[1][1].endsWith('\n'))
check('dpkg status "config-files" does not count', dpkgIsInstalled('p', fake({ status: 0, stdout: 'config-files' })) === false)
check('dpkg rc 1 (unknown package) is "missing"', dpkgIsInstalled('p', fake({ status: 1, stdout: '', stderr: 'no packages found' })) === false)
check('dpkg-query not runnable throws, not "missing"', throwsCannot(() => dpkgIsInstalled('p', fake({ error: new Error('ENOENT') }))))
check('dpkg-query crashing (rc 2) throws', throwsCannot(() => dpkgIsInstalled('p', fake({ status: 2, stdout: '', stderr: 'boom' }))))

// --- the CLI, at the process boundary ------------------------------------------
{
  const r = cli('--native-deps', goodDeps, '--distro', KEY, '--installed-list', writeList('all.txt', req))
  check('CLI all present: rc 0 and ONLY the OK 5 marker', r.status === 0 && r.stdout === 'OK 5\n')
}
{
  const r = cli('--native-deps', goodDeps, '--distro', KEY, '--installed-list', writeList('some.txt', ['libnss3', 'libfontconfig1']))
  check('CLI some missing: rc 0 and exactly the missing, one per line', r.status === 0 && r.stdout === 'libgbm1\nlibasound2t64\nlibfreetype6\nOK 5\n')
}
{
  const r = cli('--native-deps', join(scratch, 'nope.js'), '--distro', KEY, '--installed-list', writeList('a.txt', req))
  check('CLI missing nativeDeps.js: rc 2, empty stdout, says so', r.status === 2 && r.stdout === '' && /not found/.test(r.stderr))
}
{
  const r = cli('--native-deps', goodDeps, '--distro', 'ubuntu99.04-x64', '--installed-list', writeList('b.txt', req))
  check('CLI unknown distro: rc 2, empty stdout', r.status === 2 && r.stdout === '' && /no entry/.test(r.stderr))
}
{
  const empty = writeDeps('empty.js', { [KEY]: { tools: ['libfontconfig1'], chromium: [] } })
  const r = cli('--native-deps', empty, '--distro', KEY, '--installed-list', writeList('c.txt', req))
  check('CLI empty chromium list: rc 2, empty stdout (not "nothing missing")', r.status === 2 && r.stdout === '' && /empty or malformed/.test(r.stderr))
}

// Name validation: nothing that is not a Debian package name may reach apt.
for (const [label, bad] of [['leading dash', '-oAPT::Foo=1'], ['embedded whitespace', 'libx y'], ['uppercase', 'LibX'], ['empty string', ''], ['single character', 'a']]) {
  const f = writeDeps(`bad-${label.replace(/ /g, '-')}.js`, { [KEY]: { tools: [], chromium: ['libnss3', bad] } })
  const r = cli('--native-deps', f, '--distro', KEY, '--installed-list', writeList('d.txt', ['libnss3']))
  check(`CLI ${label} package name: rc 2 and empty stdout`, r.status === 2 && r.stdout === '')
}
check('a valid name with an arch suffix is accepted', requiredPackages({ [KEY]: { chromium: ['libnss3:amd64'] } }, KEY).length === 1)
check('a name with a bad arch suffix is rejected', throwsCannot(() => requiredPackages({ [KEY]: { chromium: ['libnss3:A B'] } }, KEY)))

// Grammar parity (#9505): install-chromium-libs.sh re-validates every lister line
// with a bash ERE that is a second spelling of PACKAGE_NAME. ONE table, written
// here by hand, drives both; the expectation is the table's column, never either
// implementation's answer, so neither can drift without a row going red.
const PARITY = [
  ['libasound2t64', true], ['libc6:amd64', true], ['libgtk-3-0', true], ['libstdc++6', true],
  ['libx11.6', true], ['ab', true],
  ['-o', false], ['OK 5', false], ['Lib', false], ['a', false], ['x y', false], ['foo:', false], ['libc6:AMD', false],
  ['', false],
]
const fakeBin = join(scratch, 'fakebin')
mkdirSync(fakeBin)
const aptLog = join(scratch, 'apt.log')
writeFileSync(join(fakeBin, 'sudo'), '#!/bin/sh\necho "sudo $*" >> "$FAKE_LOG"\nexit 0\n')
writeFileSync(join(fakeBin, 'timeout'), '#!/bin/sh\nshift 3\nexec "$@"\n')
chmodSync(join(fakeBin, 'sudo'), 0o755)
chmodSync(join(fakeBin, 'timeout'), 0o755)
const INSTALLER = join(dirname(SCRIPT), 'install-chromium-libs.sh')
PARITY.forEach(([name, valid], i) => {
  // The row sits BETWEEN two valid names so an empty row is a blank line in the
  // middle of the list, not the (separate) empty-list case.
  const data = join(scratch, `parity-${i}.txt`)
  writeFileSync(data, `libgbm1\n${name}\nlibnss3\nOK 3\n`)
  const lister = join(scratch, `parity-${i}.sh`)
  writeFileSync(lister, `#!/bin/sh\ncat '${data}'\n`)
  chmodSync(lister, 0o755)
  rmSync(aptLog, { force: true })
  const r = spawnSync('bash', [INSTALLER], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH}`, FAKE_LOG: aptLog, CHROMIUM_MISSING_LIBS_CMD: lister },
  })
  const installed = r.status === 0 && existsSync(aptLog) && readFileSync(aptLog, 'utf8').includes(` ${name} `)
  const rejected = r.status === 1 && !existsSync(aptLog) && r.stdout.includes('::error::')
  check(`name grammar parity, ${JSON.stringify(name)} is ${valid ? 'valid' : 'invalid'}: PACKAGE_NAME and install-chromium-libs.sh agree`,
    PACKAGE_NAME.test(name) === valid && (valid ? installed : rejected))
})

console.log('\nchromium-missing-libs.mjs')
console.log(results.join('\n'))
console.log(`\nResults: ${passed} passed, ${failed} failed\n`)
const ran = passed + failed
if (ran !== EXPECTED_CASES) {
  console.log(`HARNESS BROKEN: ran ${ran} cases, expected ${EXPECTED_CASES} — a case stopped executing`)
  await drainStdioAndExit(1)
}
await drainStdioAndExit(failed ? 1 : 0)
