import { sessionRunsIsolated } from './session-isolation.js'
import { realpath } from 'fs/promises'
import { readContainedTextFile } from './utils/regular-file.js'
import { basename, join } from 'path'
import { GIT } from './git.js'
import { sessionGitConfigArgs, assertSessionGitConfig, execFileWithGitConfig } from './git-hardening.js'

const TIMEOUT_MS = 3000

/**
 * Read git and project context for a session's working directory.
 * All operations are read-only with short timeouts. Returns partial
 * results on failure (graceful degradation).
 *
 * @param {string} cwd - Working directory to inspect
 * @param {object} [entry] - Session entry used to determine its execution boundary
 * @returns {Promise<{ gitBranch, gitDirty, gitAhead, projectName }>}
 */
export async function readSessionContext(cwd, entry) {
  if (sessionRunsIsolated(entry)) {
    return { gitBranch: null, gitDirty: 0, gitAhead: 0, projectName: await readProjectName(cwd) }
  }
  const gitConfig = await sessionGitConfigArgs(cwd)
  assertSessionGitConfig(gitConfig)
  const [gitBranch, gitDirty, gitAhead, projectName] = await Promise.all([
    gitCommand(cwd, [...gitConfig.args, 'rev-parse', '--abbrev-ref', 'HEAD']).catch(() => null),
    gitCommand(cwd, [...gitConfig.args, 'status', '--porcelain']).then(
      (out) => out.split('\n').filter(Boolean).length,
      () => 0,
    ),
    gitCommand(cwd, [...gitConfig.args, 'rev-list', '--count', '@{upstream}..HEAD']).then(
      (out) => parseInt(out, 10) || 0,
      () => 0,
    ),
    readProjectName(cwd),
  ])

  return { gitBranch, gitDirty, gitAhead, projectName }
}

async function gitCommand(cwd, args) {
  const { stdout } = await execFileWithGitConfig(GIT, args, { cwd, timeout: TIMEOUT_MS })
  return stdout.trim()
}

async function readProjectName(cwd) {
  try {
    // Pinned, contained in the session directory, size-capped (a link or special
    // file named package.json is not read).
    const real = await realpath(cwd)
    const raw = await readContainedTextFile(join(real, 'package.json'), real, 1024 * 1024)
    if (raw === null) return basename(cwd)
    const pkg = JSON.parse(raw)
    if (typeof pkg.name === 'string' && pkg.name) return pkg.name
  } catch {}
  return basename(cwd)
}
