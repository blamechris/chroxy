/**
 * Locate the claude CLI inside a container (#9003).
 *
 * Newer @anthropic-ai/claude-code releases install a native `claude` binary and
 * no `cli.js`, so assuming the npm `cli.js` path breaks the container spawn.
 * Discovery tries, in order:
 *
 *   1. `command -v claude`: whatever the container's own PATH resolves
 *      (native binary or the npm bin shim);
 *   2. the npm global `cli.js` (`<npm prefix -g>/lib/node_modules/...`);
 *   3. the configured path (an explicitly configured `containerCliPath`, else
 *      the default install location).
 *
 * Every candidate is confirmed to exist before it is accepted. The result is
 * either a native executable or a `.js` file; `remapClaudeSpawn` runs the
 * latter through `node` and executes the former directly.
 *
 * Backend-agnostic: the caller supplies `exec(argv)`, which runs an argv array
 * INSIDE the container and resolves with stdout (rejecting on a nonzero exit).
 * No string is ever interpolated into a shell: the one `sh -c` below is a
 * constant, and every other probe is a plain argv.
 */

export const NPM_CLAUDE_CLI_SUFFIX = 'lib/node_modules/@anthropic-ai/claude-code/cli.js'

// Constant script text: `command -v` is a shell builtin, so it needs `sh -c`.
// `|| exit 1` makes "not found" exit 1 on every shell (dash exits 127 for a
// failed `command -v`, which would read as "tooling missing"); a missing sh
// still surfaces as docker's own 126/127.
const COMMAND_V_ARGV = ['sh', '-c', 'command -v claude || exit 1']

/** An absolute path whose basename is `claude` (or `claude.exe`). */
function isAbsoluteClaudePath(p) {
  if (typeof p !== 'string' || !p.startsWith('/')) return false
  const base = p.split('/').pop()
  return base === 'claude' || base === 'claude.exe'
}

/**
 * Run a probe. `ran` is true only when the command demonstrably executed and
 * answered with exit status 1 ("no"). Anything else (the tooling missing, exit
 * 126/127, a timeout, a docker error) is inconclusive: the probe could not say.
 */
async function probe(exec, argv) {
  try {
    return { ok: true, out: await exec(argv) }
  } catch (err) {
    return { ok: false, code: err?.code, ran: typeof err?.code === 'number' && err.code === 1 }
  }
}

/**
 * @param {Object} opts
 * @param {(argv: string[]) => Promise<string>} opts.exec - run argv in the container
 * @param {string} opts.configuredPath - explicitly configured path, or the default
 * @param {string} [opts.cacheKey] - environment/container id to cache under
 * @param {Map<string,string>} [opts.cache]
 * @returns {Promise<string>} path of the container's claude
 * @throws {Error} naming the locations tried when none exists
 */
export async function discoverContainerClaude({ exec, configuredPath, cacheKey, cache, warn }) {
  if (cache && cacheKey && cache.has(cacheKey)) return cache.get(cacheKey)

  const tried = []
  let found = null
  let inconclusive = false

  const checkFile = async (path) => {
    const r = await probe(exec, ['test', '-f', path])
    if (r.ok) return true
    if (!r.ran) inconclusive = true
    return false
  }

  const pathProbe = await probe(exec, COMMAND_V_ARGV)
  const onPath = pathProbe.ok ? pathProbe.out?.trim().split('\n')[0]?.trim() : null
  if (isAbsoluteClaudePath(onPath)) found = onPath
  else {
    if (!pathProbe.ok && !pathProbe.ran) inconclusive = true
    tried.push('`command -v claude` (PATH)')
  }

  if (!found) {
    const prefixProbe = await probe(exec, ['npm', 'prefix', '-g'])
    const prefix = prefixProbe.ok ? prefixProbe.out?.trim() : null
    // npm rule: a failed `npm prefix -g` counts as a definitive "no npm" only when
    // sh demonstrably ran (so the container can exec) and npm exited 1 or was
    // not found (127). A timeout, docker error, or any failure in a container
    // whose sh did not run is inconclusive and must not contribute to a throw.
    if (!prefixProbe.ok) {
      const shRan = pathProbe.ok || pathProbe.ran
      const noNpm = prefixProbe.code === 1 || prefixProbe.code === 127
      if (!(shRan && noNpm)) inconclusive = true
    }
    if (prefix && prefix.startsWith('/')) {
      const npmCli = `${prefix.replace(/\/+$/, '')}/${NPM_CLAUDE_CLI_SUFFIX}`
      if (await checkFile(npmCli)) found = npmCli
      else tried.push(npmCli)
    } else {
      tried.push(`npm global cli.js (<npm prefix -g>/${NPM_CLAUDE_CLI_SUFFIX}; npm prefix unavailable)`)
    }
  }

  if (!found && configuredPath) {
    if (await checkFile(configuredPath)) found = configuredPath
    else tried.push(configuredPath)
  }

  if (!found) {
    if (inconclusive && configuredPath) {
      // The probe tooling itself could not run (no sh/test in a minimal image,
      // exec timeout, ...): use the configured path unprobed, as before #9003.
      warn?.(`Could not probe container for claude (${tried.join(', ')}); using configured path ${configuredPath}`)
      return configuredPath
    }
    throw new Error(`Claude Code not found in container. Looked in: ${tried.join(', ')}`)
  }
  if (cache && cacheKey) cache.set(cacheKey, found)
  return found
}
