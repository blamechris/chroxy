/**
 * chroxy deploy — Validate and restart the running server
 */
import { existsSync, mkdirSync, writeFileSync, readFileSync, statSync, unlinkSync } from 'fs'
import { join } from 'path'
import { get } from 'node:http'
import { configDir } from './shared.js'
import { isWindows } from '../platform.js'
import { isGitShaRef } from '../utils/argv-safety.js'
import { readBoundedJson, writeFileAtomic } from '../utils/small-file.js'
import { execFileWithGitConfigSync } from '../git-hardening.js'

const SERVER_SRC_PATHSPEC = 'packages/server/src/'
// The answer lists the sessions, so it grows with them.
const MAX_RUNNING_REPLY_BYTES = 1024 * 1024
const RAN_WELL_MS = 60_000

function resolveCommit(ref) {
  if (!isGitShaRef(ref)) return null
  try {
    return execFileWithGitConfigSync('git', ['rev-parse', '--verify', `${ref}^{commit}`], {
      encoding: 'utf-8', timeout: 5000, stdio: 'pipe',
    }).trim()
  } catch {
    return null
  }
}

// Stay on loopback, never follow redirects, and bound the whole response.
async function runningServer(supervisorPid) {
  const record = readBoundedJson(join(configDir(), 'connection.json'))
  if (record.state !== 'ok') return null
  const { pid, port, apiToken } = record.value
  if (pid !== supervisorPid || !Number.isInteger(port) || port < 1 || port > 65535 ||
      typeof apiToken !== 'string' || !apiToken) return null

  try {
    return await new Promise((resolve) => {
      const request = get({
        hostname: '127.0.0.1', port, path: '/api/daemon/idle',
        headers: { Authorization: `Bearer ${apiToken}` },
        signal: AbortSignal.timeout(5000),
      }, (response) => {
        if (response.statusCode !== 200) {
          response.destroy()
          resolve(null)
          return
        }
        let bytes = 0
        const chunks = []
        response.on('data', (chunk) => {
          bytes += chunk.length
          if (bytes > MAX_RUNNING_REPLY_BYTES) {
            response.destroy()
            resolve(null)
          } else chunks.push(chunk)
        })
        response.on('error', () => resolve(null))
        response.on('end', () => {
          try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch { resolve(null) }
        })
      })
      request.on('error', () => resolve(null))
    })
  } catch {
    return null
  }
}

function discoveryStamp() {
  try {
    const { ino, mtimeMs, size } = statSync(join(configDir(), 'connection.json'))
    return `${ino}:${mtimeMs}:${size}`
  } catch {
    return null
  }
}

function knownGoodTags() {
  return execFileWithGitConfigSync('git', ['tag', '--list', 'known-good-*', '--sort=-creatordate'], {
    encoding: 'utf-8', timeout: 5000, stdio: 'pipe',
  }).trim().split('\n').filter(Boolean)
}

// Null when the tag doesn't name a commit.
function tagCommit(tag) {
  try {
    return execFileWithGitConfigSync('git', ['rev-parse', '--verify', `${tag}^{commit}`], {
      encoding: 'utf-8', timeout: 5000, stdio: 'pipe',
    }).trim()
  } catch {
    return null
  }
}

async function recordRunningCommit(supervisorPid, knownGoodFile) {
  let recorded = null
  let why = 'the running server did not answer'
  try {
    // The commit the server started from, in its own checkout; HEAD may have moved since.
    const running = await runningServer(supervisorPid)
    if (running) {
      const age = Date.now() - Date.parse(running.startedAt)
      if (age >= RAN_WELL_MS) {
        recorded = resolveCommit(running.commit)
        why = isGitShaRef(running.commit) ? 'git could not find or check its commit here' : 'it did not report its commit'
      } else why = Number.isNaN(age) ? 'it did not report when it started' : 'it has not been up for 60 seconds'
    }
    if (recorded) {
      why = 'git or the config folder refused the write'
      let tagName = knownGoodTags().find(tag => tagCommit(tag) === recorded)
      if (!tagName) {
        tagName = `known-good-${Date.now()}`
        execFileWithGitConfigSync('git', ['tag', '--no-sign', tagName, recorded], { stdio: 'pipe', timeout: 5000 })
      }
      writeFileAtomic(knownGoodFile, recorded)
      console.log(`[deploy] Recorded running version ${recorded.slice(0, 8)} as ${tagName}`)
    }
  } catch {
    recorded = null
  }

  if (!recorded) {
    let earlier = null
    try {
      const ref = existsSync(knownGoodFile) ? readFileSync(knownGoodFile, 'utf-8').trim() : null
      const commit = resolveCommit(ref)
      const head = execFileWithGitConfigSync('git', ['rev-parse', '--verify', 'HEAD^{commit}'], { encoding: 'utf-8', timeout: 5000, stdio: 'pipe' }).trim()
      if (commit && commit !== head && knownGoodTags().some(tag => tagCommit(tag) === commit)) earlier = commit
    } catch { /* An unverifiable record cannot promise a rollback. */ }
    console.log(earlier
      ? `[deploy] Could not record the running version: ${why}. A rollback would try ${earlier.slice(0, 8)}, the last version on record.`
      : `[deploy] Could not record the running version: ${why}. There is no earlier working version to go back to.`)
    return
  }

  try {
    // One tag for each of the last five versions, the recorded one always among them.
    const tags = knownGoodTags().map(tag => ({ tag, commit: tagCommit(tag) })).filter(({ commit }) => commit)
    const current = tags.filter(({ commit }) => commit === recorded)
    const others = tags.filter(({ commit }) => commit !== recorded)
    const kept = new Set()
    for (const { tag, commit } of [...current, ...others]) {
      if (!kept.has(commit) && kept.size < 5) {
        kept.add(commit)
        continue
      }
      execFileWithGitConfigSync('git', ['tag', '-d', tag], { stdio: 'pipe', timeout: 5000 })
    }
  } catch {
    console.warn('[deploy] Warning: could not prune old known-good tags.')
  }
}

/**
 * #7296 — the git argv that lists the server sources to syntax-check.
 *
 * `knownGoodRef` is read from `<config dir>/known-good-ref` and used to sit in
 * a REVISION slot: `['diff', '--name-only', ref, '--', …]`. The `--` there is
 * inert for this defect — it ends option parsing at its OWN position and
 * cannot retroactively protect a value that precedes it (measured on git
 * 2.54.0 while fixing #7290: `git diff --stat --` still applies `--stat`).
 *
 * The datum is always a SHA that `chroxy deploy` wrote itself, so the guard is
 * fix shape (1), REJECT, using the same predicate the supervisor's rollback
 * path applies to the same file. On refusal we fall back to the `git ls-files`
 * branch — the same conservative widening `getDiff` does when it cannot
 * resolve a base — rather than failing the deploy: a validated-out ref means
 * "check everything", never "check nothing".
 *
 * @param {unknown} knownGoodRef - contents of the known-good-ref file, or null.
 * @returns {string[]} argv for `git`, never containing an unvalidated ref.
 */
export function gitChangedServerFilesArgv(knownGoodRef) {
  if (isGitShaRef(knownGoodRef)) {
    return ['diff', '--name-only', knownGoodRef, '--', SERVER_SRC_PATHSPEC]
  }
  return ['ls-files', '--', SERVER_SRC_PATHSPEC]
}

export function registerDeployCommand(program) {
  program
    .command('deploy')
    .description('Validate and restart the running Chroxy server')
    .option('--dry-run', 'Validate only, do not restart')
    .option('--skip-tests', 'Skip running server tests')
    .action(async (options) => {
      const { execFileSync } = await import('child_process')

      const PID_FILE = join(configDir(), 'supervisor.pid')
      const LOCK_FILE = join(configDir(), 'update.lock')
      const KNOWN_GOOD_FILE = join(configDir(), 'known-good-ref')

      let lockAcquired = false
      try {
        // 1. Pre-checks
        console.log('\n[deploy] Pre-checks...')

        const gitStatus = execFileSync('git', ['status', '--porcelain'], { encoding: 'utf-8' }).trim()
        if (gitStatus) {
          console.error('[deploy] Working tree is not clean. Commit or stash changes first.')
          console.error(gitStatus)
          process.exitCode = 1
          return
        }

        if (existsSync(LOCK_FILE)) {
          const lockPid = readFileSync(LOCK_FILE, 'utf-8').trim()
          try {
            process.kill(parseInt(lockPid, 10), 0)
            console.error(`[deploy] Another deploy is in progress (pid: ${lockPid})`)
            process.exitCode = 1
            return
          } catch {
            unlinkSync(LOCK_FILE)
          }
        }

        if (!existsSync(configDir())) mkdirSync(configDir(), { recursive: true })
        writeFileSync(LOCK_FILE, String(process.pid))
        lockAcquired = true

        // 2. Validate JS files
        console.log('[deploy] Validating JavaScript files...')
        const knownGoodRef = existsSync(KNOWN_GOOD_FILE)
          ? readFileSync(KNOWN_GOOD_FILE, 'utf-8').trim()
          : null

        // #7296 — the fallback widens the check, so it is safe, but a SILENT
        // widening hides a corrupted known-good-ref file: the supervisor's
        // rollback path logs its refusal of the same file and deploy must not
        // be the quiet one. `null` is the ordinary "never deployed yet" case
        // and is not worth a warning.
        if (knownGoodRef && !isGitShaRef(knownGoodRef)) {
          console.warn(`[deploy] Ignoring malformed known-good ref ${JSON.stringify(knownGoodRef.slice(0, 64))} in ${KNOWN_GOOD_FILE} — syntax-checking all server sources instead.`)
        }

        const jsFiles = execFileSync('git', gitChangedServerFilesArgv(knownGoodRef), { encoding: 'utf-8' })
          .trim().split('\n').filter((f) => f.endsWith('.js'))

        let validationErrors = 0
        for (const file of jsFiles) {
          if (!file) continue
          const fullPath = join(process.cwd(), file)
          if (!existsSync(fullPath)) continue
          try {
            execFileSync('node', ['--check', fullPath], { stdio: 'pipe' })
          } catch (err) {
            console.error(`[deploy] Syntax error in ${file}:`)
            console.error(err.stderr?.toString() || err.message)
            validationErrors++
          }
        }

        if (validationErrors > 0) {
          console.error(`[deploy] ${validationErrors} file(s) failed validation`)
          process.exitCode = 1
          return
        }
        console.log(`[deploy] ${jsFiles.filter(Boolean).length || 0} file(s) validated`)

        // 3. Run tests
        if (!options.skipTests) {
          const testDir = join(process.cwd(), 'packages', 'server', 'tests')
          if (existsSync(testDir)) {
            console.log('[deploy] Running server tests...')
            try {
              execFileSync('node', ['--test', testDir], {
                stdio: 'inherit',
                timeout: 120000,
              })
              console.log('[deploy] Tests passed')
            } catch {
              console.error('[deploy] Tests failed')
              process.exitCode = 1
              return
            }
          }
        } else {
          console.log('[deploy] Skipping tests (--skip-tests)')
        }

        if (options.dryRun) {
          console.log('[deploy] Dry run complete. No restart performed.')
          return
        }

        const protocol = execFileSync('git', ['ls-tree', '--full-tree', '--name-only', 'HEAD', '--', 'packages/server/state-lock-protocol'], { encoding: 'utf-8' }).trim()
        if (protocol) {
          const connection = readBoundedJson(join(configDir(), 'connection.json'))
          const pid = existsSync(PID_FILE) ? Number(readFileSync(PID_FILE, 'utf-8').trim()) : NaN
          if (connection.state !== 'ok' || connection.value.supervisorRollbackFloor !== 1 ||
              !Number.isSafeInteger(pid) || pid <= 0 || connection.value.pid !== pid) {
            console.error('This update needs a full restart. Stop Chroxy and start it again instead of using `chroxy deploy`.')
            process.exitCode = 1
            return
          }
        }

        // 5. Signal supervisor
        if (!existsSync(PID_FILE)) {
          console.error('[deploy] Supervisor PID file not found. Is chroxy running with supervisor mode?')
          process.exitCode = 1
          return
        }

        const supervisorPid = Number(readFileSync(PID_FILE, 'utf-8').trim())
        if (!Number.isSafeInteger(supervisorPid) || supervisorPid <= 0) {
          console.error('[deploy] Invalid supervisor PID')
          process.exitCode = 1
          return
        }

        try {
          process.kill(supervisorPid, 0)
        } catch {
          console.error(`[deploy] Supervisor (pid ${supervisorPid}) is not running`)
          process.exitCode = 1
          return
        }

        if (isWindows) {
          console.error('[deploy] Deploy restart via SIGUSR2 is not supported on Windows.')
          console.error('   Restart the server manually: chroxy start')
          process.exitCode = 1
          return
        }

        // Record only a running version, after restart prerequisites pass.
        const before = discoveryStamp()
        await recordRunningCommit(supervisorPid, KNOWN_GOOD_FILE)
        // The supervisor rewrites or removes this record when its server restarts. A restart
        // signal sent then could be ignored, or miss a replacement that already started.
        if (before && discoveryStamp() !== before) {
          console.error('[deploy] Chroxy restarted while this deploy was getting ready. Wait until it is running, then deploy again.')
          process.exitCode = 1
          return
        }

        console.log(`[deploy] Signaling supervisor (pid ${supervisorPid}) to restart...`)
        process.kill(supervisorPid, 'SIGUSR2')
        console.log('[deploy] Deploy restart requested.')
        console.log('The supervisor checks the Node.js runtime before it restarts; if it refuses, the reason is in its log.\n')

      } finally {
        if (lockAcquired) {
          try { unlinkSync(LOCK_FILE) } catch {}
        }
      }
    })
}
