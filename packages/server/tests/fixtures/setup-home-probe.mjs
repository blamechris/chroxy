// Child process for setup-isolated-home.test.js (#9922).
//
// Run as `node --import <tests/_setup.mjs> setup-home-probe.mjs <dir>...` with
// whatever HOME / CHROXY_TEST_REAL_HOME the case needs. Importing _setup.mjs by
// the same URL returns the instance --import already evaluated, so this reports
// the home that setup chose and whether its fs write guard blocks a write into
// `<dir>/.claude` for each directory named on the command line. Nothing is
// written: `isProtected` only matches the path.
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const setupUrl = pathToFileURL(join(import.meta.dirname, '..', '_setup.mjs')).href
const setup = await import(setupUrl)

// setup-isolated-home.test.js reads the line that starts with this prefix.
const REPORT_PREFIX = 'SETUP_HOME_PROBE_REPORT '

const report = {
  testHome: setup.TEST_HOME,
  realHome: setup.SPAWN_HOME_REAL ?? null,
  realHomes: setup.SPAWN_HOME_REALS,
  envRealHome: process.env.CHROXY_TEST_REAL_HOME ?? null,
  guarded: Object.fromEntries(process.argv.slice(2).map((dir) => [dir, setup.SANDBOX_IS_PROTECTED(join(dir, '.claude', 'probe'))])),
}
process.stdout.write(`${REPORT_PREFIX}${JSON.stringify(report)}\n`)
