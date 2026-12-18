#!/usr/bin/env node
/**
 * build-agent-control-bundle.mjs — build a pinned, self-describing bundle of
 * the agent-control MCP server.
 *
 * A host config that points at a frozen bundle keeps running that code however
 * far the daemon moves on. This script stamps the build identity (commit and
 * server version) into the bundle so the running adapter can compare itself to
 * the daemon it connects to and warn when it is stale. It never edits any MCP
 * host's config: it prints the output path, and you point the host at it.
 *
 * Usage:
 *   node scripts/build-agent-control-bundle.mjs [--out-dir DIR] [--allow-dirty]
 *
 * Writes <out-dir>/agent-control-<12-char commit>.mjs and a sibling .json
 * manifest (commit, sha256, serverVersion, builtAt, entry), both mode 0600.
 * Default out-dir: ~/.local/share/chroxy-agent-control. Refuses to build from
 * a dirty packages/ tree unless --allow-dirty, since the stamped commit would
 * then not describe the code in the bundle.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ENTRY = 'packages/server/src/agent-control/mcp-server.js'

function fail(msg) {
  process.stderr.write(`error: ${msg}\n`)
  process.exit(1)
}

// esbuild is the repo's own (hoisted from vite and tsx); import lazily so a
// missing install gives an actionable message instead of a stack trace.
async function loadBuild() {
  try {
    return (await import('esbuild')).build
  } catch {
    return fail('esbuild is not installed; run `npm ci` in the repository first')
  }
}

function git(...args) {
  return execFileSync('git', ['-C', repoRoot, ...args], { encoding: 'utf8' }).trim()
}

const { values } = parseArgs({
  options: {
    'out-dir': { type: 'string' },
    'allow-dirty': { type: 'boolean' },
  },
})

let commit
try {
  commit = git('rev-parse', 'HEAD')
} catch {
  fail('could not read the git commit; build from a git checkout of the repository')
}
if (!/^[0-9a-f]{40}$/.test(commit)) fail('unexpected git commit format')

if (!values['allow-dirty']) {
  const dirty = git('status', '--porcelain', '--', 'packages/')
  if (dirty) fail('packages/ has uncommitted changes, so the stamped commit would not describe this bundle. Commit or stash them, or pass --allow-dirty.')
}

const serverVersion = JSON.parse(readFileSync(join(repoRoot, 'packages/server/package.json'), 'utf8')).version
const builtAt = new Date().toISOString()
const outDir = resolve(values['out-dir'] || join(homedir(), '.local/share/chroxy-agent-control'))
const outFile = join(outDir, `agent-control-${commit.slice(0, 12)}.mjs`)
const manifestFile = outFile.replace(/\.mjs$/, '.json')

mkdirSync(outDir, { recursive: true, mode: 0o700 })

const build = await loadBuild()
await build({
  entryPoints: [join(repoRoot, ENTRY)],
  outfile: outFile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  // Bundled CJS dependencies call require(); ESM has none, so provide one.
  banner: { js: "import { createRequire as __chroxyCreateRequire } from 'node:module'; const require = __chroxyCreateRequire(import.meta.url);" },
  define: { __CHROXY_AGENT_CONTROL_BUILD__: JSON.stringify({ commit, serverVersion, builtAt }) },
  logLevel: 'warning',
})

const sha256 = createHash('sha256').update(readFileSync(outFile)).digest('hex')
writeFileSync(manifestFile, JSON.stringify({ commit, sha256, serverVersion, builtAt, entry: ENTRY }, null, 2) + '\n', { mode: 0o600 })
chmodSync(outFile, 0o600)
// (manifest is created 0600 by writeFileSync; no window where it is wider)

process.stdout.write(`${outFile}\n`)
