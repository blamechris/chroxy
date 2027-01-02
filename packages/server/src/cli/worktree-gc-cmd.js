// `chroxy worktree gc` — reclaim orphaned, dead-pid-locked agent worktrees (#5158).
//
// Dry-run by DEFAULT: it reports what it would reclaim and changes nothing.
// Pass --apply to actually unlock + remove (clean trees only, never --force).
//
// Scans the resolved repo set (config.repos ∪ auto-discover under the
// configured root, default ~/Projects) — or a single repo via --repo — and,
// per the safety contract in worktree-gc.js, only reclaims worktrees that are
// locked by a verified-dead pid AND clean, plus stale dir-gone admin refs.

import { existsSync, lstatSync, opendirSync, readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { resolve, basename, dirname, join } from 'node:path'
import { configDir, configFile } from './shared.js'
import { resolveRepoSet } from '../control-room/repo-set.js'
import { planRepoGc, applyPlan } from '../worktree-gc.js'

/** Read config.json best-effort for repos + discovery root (never throws/exits). */
function readConfigSoft(configPath, deps = {}) {
  const { exists = existsSync, read = readFileSync } = deps
  try {
    if (!exists(configPath)) return {}
    return JSON.parse(read(configPath, 'utf-8')) || {}
  } catch {
    return {}
  }
}

/** Best-effort directory size in KiB via `du -sk`; null when unavailable. */
function dirSizeKib(path, deps = {}) {
  const { exec = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8' }) } = deps
  try {
    const out = exec('du', ['-sk', path])
    const kib = parseInt(String(out).split(/\s+/)[0], 10)
    return Number.isFinite(kib) ? kib : null
  } catch {
    return null
  }
}

function humanSize(kib) {
  if (kib == null) return ''
  if (kib < 1024) return `${kib} KiB`
  const mib = kib / 1024
  if (mib < 1024) return `${mib.toFixed(1)} MiB`
  return `${(mib / 1024).toFixed(2)} GiB`
}

// Session checkouts have no writer lock. A .keep- marker records intent,
// not a completed close. Never feed these rows to the repo planner or du.
const SESSION_ENTRY_LIMIT = 1000

function sessionListing({ lstat = lstatSync, opendir = opendirSync, now = Date.now }) {
  const report = {
    apply: false, listing: 'unknown', sessions: [], interruptedRemovals: [],
    repository: 'unknown', sessionState: 'unknown', writers: 'unknown', sizeKib: null,
    strictChecks: 'unknown', localOnlyCommits: 'unknown',
  }
  function evidence(path, kind) {
    try {
      const stat = lstat(path)
      if (kind === 'folder') return { state: stat.isDirectory() ? 'present' : 'unknown' }
      return stat.isFile() ? { state: 'present', mtimeMs: stat.mtimeMs } : { state: 'unknown' }
    } catch (err) {
      return { state: err?.code === 'ENOENT' ? 'absent' : 'unknown' }
    }
  }
  const worktreeBase = join(configDir(), 'worktrees')
  // Check the configured root without a trailing separator as well as its
  // worktrees child. Never open a linked directory or enter a session folder.
  for (const path of [dirname(worktreeBase), worktreeBase]) {
    const { state } = evidence(path, 'folder')
    if (state !== 'present') return { ...report, listing: state }
  }

  const ids = new Set()
  let dir
  try {
    dir = opendir(worktreeBase)
    // Bound unrelated entries too. A single lookahead distinguishes a full
    // listing at the limit from one that was truncated.
    for (let n = 0; ; n++) {
      const entry = dir.readSync()
      if (!entry) { report.listing = 'complete'; break }
      if (n === SESSION_ENTRY_LIMIT) { report.listing = 'partial'; break }
      if (/^\.removing-[a-f0-9]{32}$/.test(entry.name)) report.interruptedRemovals.push(`worktrees/${entry.name}`)
      const match = /^(?:\.keep-)?([a-f0-9]{32})$/.exec(entry.name)
      if (match) ids.add(match[1])
    }
  } catch {
    report.listing = ids.size ? 'partial' : 'unknown'
  } finally {
    try { dir?.closeSync() } catch { report.listing = 'unknown' }
  }
  const observedAt = now()
  for (const id of [...ids].sort()) {
    const folder = evidence(join(worktreeBase, id), 'folder')
    const marker = evidence(join(worktreeBase, `.keep-${id}`), 'marker')
    // Compare before dropping fractional milliseconds so a future mtime
    // cannot look like a marker written just now.
    const { mtimeMs } = marker
    const modified = Number.isFinite(mtimeMs) && mtimeMs > 0 && mtimeMs <= observedAt
      ? Math.trunc(mtimeMs) : null
    report.sessions.push({
      path: `worktrees/${id}`,
      folder: folder.state,
      marker: marker.state,
      markerModifiedAt: modified === null ? null : new Date(modified).toISOString(),
      markerAgeMs: modified === null ? null : observedAt - modified,
    })
  }
  return report
}

function markerTime({ markerModifiedAt, markerAgeMs }) {
  if (markerModifiedAt === null) return 'marker time unknown'
  const seconds = Math.floor(markerAgeMs / 1000)
  const age = seconds >= 86400 ? `${Math.floor(seconds / 86400)}d`
    : seconds >= 3600 ? `${Math.floor(seconds / 3600)}h`
      : seconds >= 60 ? `${Math.floor(seconds / 60)}m` : `${seconds}s`
  return `marker modified ${markerModifiedAt} (age ${age})`
}

function printSessions(report) {
  const status = report.listing === 'partial' ? 'partial (entry limit or read error)' : report.listing
  return [
    `Session worktrees (listing only) — ${status}`,
    'Paths are relative to the Chroxy data directory. A marker indicates retention was requested.',
    'A missing marker does not mean a folder is unused.',
    'Age is measured from marker modification. Last use is unknown.',
    'Repository, session state, writers, disk size, strict checks and local-only commits are unknown.',
    ...report.interruptedRemovals.map(path => `  ${path}  interrupted removal; manual recovery required`),
    ...report.sessions.map(row => `  ${row.path}  folder ${row.folder}, marker ${row.marker}  ${markerTime(row)}`),
  ].join('\n')
}

/**
 * Build the GC report across all target repos. Returns a structured object
 * (also what --json prints). Pure aside from injected seams.
 */
export function collectWorktreeGc(options = {}, deps = {}) {
  if (options.sessions) {
    if (options.apply || options.repo != null) throw new Error('--sessions cannot be combined with --apply or --repo')
    return sessionListing(deps)
  }
  const {
    configPath = configFile(),
    plan = planRepoGc,
    sizeOf = (p) => dirSizeKib(p, deps),
    withSizes = true,
  } = deps

  // #5706: read config up front so manual `chroxy worktree gc` honors the same
  // age-fallback setting as the auto-reaper (otherwise an operator who set
  // maxLockAgeMs would find the CLI ignored it). Soft-read → {} when absent.
  const cfg = readConfigSoft(configPath, deps)
  const cliMaxAge = cfg.worktreeGc?.maxLockAgeMs
  const planDeps = {
    ...(Number.isFinite(cliMaxAge) && cliMaxAge >= 0 ? { maxLockAgeMs: cliMaxAge } : {}),
    ...(deps.planDeps || {}),
  }

  let repos
  if (options.repo) {
    const p = resolve(options.repo)
    repos = [{ name: basename(p), path: p }]
  } else {
    repos = resolveRepoSet({
      repos: cfg.repos,
      root: cfg.controlRoomRoot,
      ...(deps.repoSetSeams || {}),
    })
  }

  const reposOut = []
  let reclaimableCount = 0
  let reclaimableKib = 0
  let skippedCount = 0

  for (const r of repos) {
    const p = plan(r.path, planDeps)
    const reclaimable = p.items.filter((it) => it.action === 'remove' || it.action === 'prune')
    const skipped = p.items.filter((it) => it.action === 'skip')
    if (withSizes) {
      for (const it of reclaimable) {
        if (it.action === 'remove') {
          it.sizeKib = sizeOf(it.path)
          if (it.sizeKib != null) reclaimableKib += it.sizeKib
        }
      }
    }
    reclaimableCount += reclaimable.length
    skippedCount += skipped.length
    reposOut.push({ name: r.name, path: r.path, error: p.error, reclaimable, skipped })
  }

  return {
    apply: !!options.apply,
    repoCount: repos.length,
    reclaimableCount,
    reclaimableKib,
    skippedCount,
    repos: reposOut,
  }
}

function printHuman(report, applied) {
  const lines = []
  const mode = report.apply ? 'apply' : 'dry-run'
  lines.push(`Worktree GC (${mode}) — scanned ${report.repoCount} repo${report.repoCount === 1 ? '' : 's'}`)
  lines.push('')

  let any = false
  for (const repo of report.repos) {
    const reclaimable = repo.reclaimable
    if (repo.error) {
      lines.push(`  ${repo.name}  —  error: ${repo.error}`)
      any = true
      continue
    }
    if (reclaimable.length === 0) continue
    any = true
    lines.push(`  ${repo.name}  (${repo.path})`)
    for (const it of reclaimable) {
      const size = it.sizeKib != null ? `  [${humanSize(it.sizeKib)}]` : ''
      const verb = it.action === 'prune' ? 'prune' : 'remove'
      const why = it.reason ? ` — ${it.reason}` : ''
      let status = ''
      if (applied) {
        const res = applied.find((a) => a.path === it.path)
        status = res ? (res.ok ? '  ✓ done' : `  ✗ failed: ${res.error}`) : ''
      }
      lines.push(`    ${verb}  ${it.path}${size}${why}${status}`)
    }
    lines.push('')
  }

  if (!any) {
    lines.push('  Nothing to reclaim — no dead-pid-locked or stale worktrees found.')
    lines.push('')
  }

  const sz = report.reclaimableKib ? ` (~${humanSize(report.reclaimableKib)})` : ''
  lines.push(`Summary: ${report.reclaimableCount} reclaimable${sz}, ${report.skippedCount} skipped (live/dirty/unknown — preserved).`)
  if (!report.apply && report.reclaimableCount > 0) {
    lines.push('Re-run with --apply to reclaim them (clean trees only; never --force).')
  }
  return lines.join('\n')
}

export async function runWorktreeGc(options = {}, deps = {}) {
  const out = deps.write || console.log
  const report = collectWorktreeGc(options, deps)
  if (options.sessions) {
    out(options.json ? JSON.stringify({ ...report, applied: null }, null, 2) : printSessions(report))
    return { report, applied: null }
  }

  let applied = null
  if (options.apply) {
    applied = []
    for (const repo of report.repos) {
      if (repo.error || repo.reclaimable.length === 0) continue
      const res = applyPlan(repo.path, { items: repo.reclaimable }, deps.planDeps || {})
      applied.push(...res)
    }
  }

  if (options.json) {
    out(JSON.stringify({ ...report, applied }, null, 2))
  } else {
    out(printHuman(report, applied))
  }
  return { report, applied }
}

export function registerWorktreeCommand(program, deps = {}) {
  const wt = program
    .command('worktree')
    .description('Manage chroxy/agent git worktrees')

  wt.command('reclaim [id]')
    .description('List session folders, or confirm removal of one folder through the running server')
    .option('--json', 'List as JSON (cannot remove)')
    .action(async (id, options) => {
      const { runWorktreeReclaim } = await import('./worktree-reclaim-cmd.js')
      const result = await runWorktreeReclaim(id, options, deps)
      if (!result.ok) process.exitCode = 1
    })

  wt
    .command('gc')
    .description('Reclaim orphaned worktrees locked by dead agent processes (dry-run by default)')
    .option('--repo <path>', 'Scan a single repo instead of the configured/discovered set')
    .addOption(wt.createOption('--sessions', 'List session folders and retention markers only (no cleanup)').conflicts(['apply', 'repo']))
    .option('--apply', 'Actually unlock + remove reclaimable worktrees (default: dry-run report only)')
    .option('--json', 'Output machine-readable JSON')
    .action(async (options) => {
      await runWorktreeGc(options, deps)
    })
}
