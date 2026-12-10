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
const COMMAND_V_ARGV = ['sh', '-c', 'command -v claude']

/** An absolute path whose basename is `claude` (or `claude.exe`). */
function isAbsoluteClaudePath(p) {
  if (typeof p !== 'string' || !p.startsWith('/')) return false
  const base = p.split('/').pop()
  return base === 'claude' || base === 'claude.exe'
}

async function tryExec(exec, argv) {
  try {
    return await exec(argv)
  } catch {
    return null
  }
}

async function fileExists(exec, path) {
  return (await tryExec(exec, ['test', '-f', path])) !== null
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
export async function discoverContainerClaude({ exec, configuredPath, cacheKey, cache }) {
  if (cache && cacheKey && cache.has(cacheKey)) return cache.get(cacheKey)

  const tried = []
  let found = null

  const onPath = (await tryExec(exec, COMMAND_V_ARGV))?.trim().split('\n')[0]?.trim()
  if (isAbsoluteClaudePath(onPath)) found = onPath
  else tried.push('`command -v claude` (PATH)')

  if (!found) {
    const prefix = (await tryExec(exec, ['npm', 'prefix', '-g']))?.trim()
    if (prefix && prefix.startsWith('/')) {
      const npmCli = `${prefix.replace(/\/+$/, '')}/${NPM_CLAUDE_CLI_SUFFIX}`
      if (await fileExists(exec, npmCli)) found = npmCli
      else tried.push(npmCli)
    } else {
      tried.push(`npm global cli.js (<npm prefix -g>/${NPM_CLAUDE_CLI_SUFFIX}; npm prefix unavailable)`)
    }
  }

  if (!found && configuredPath) {
    if (await fileExists(exec, configuredPath)) found = configuredPath
    else tried.push(configuredPath)
  }

  if (!found) {
    throw new Error(`Claude Code not found in container. Looked in: ${tried.join(', ')}`)
  }
  if (cache && cacheKey) cache.set(cacheKey, found)
  return found
}
