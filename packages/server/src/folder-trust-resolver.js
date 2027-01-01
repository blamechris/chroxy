/** Shared trust decision. D3: a launch check, not a monitor of later file reads. */
import { FOLDER_TRUST_WARNING_PREFIX } from '@chroxy/protocol/folder-trust-warnings'
import { scanFolderSettings, incompleteScan, loadFolderTrustRecords, resolveRealPath } from './folder-trust.js'
import { copyIO } from './folder-trust-copy-io.js'
import { proveWorktree, mightBeWorktree, hasWorktreeDeny } from './folder-trust-worktree.js'
import { scanCopySet, compareCopySet } from './folder-trust-copy-walk.js'
import { copyPolicy } from './folder-trust-copy-policy.js'
import { recordsKey } from './folder-trust-copy-records.js'

export function decideWithoutScan(cwd, { allowCopy = true } = {}) {
  try {
    if (typeof cwd !== 'string' || !cwd) return false
    const real = resolveRealPath(cwd)
    if (real.error) return false
    if (loadFolderTrustRecords().some((r) => r.v === 2 && r.path === real.path)) return null
    return allowCopy && mightBeWorktree(real.path) ? null : false
  } catch { return false }
}

const mismatch = (reason, details = {}) => ({ status: 'untrusted', copyMismatch: { reason, files: [], count: 0, ...details } })

// Both copy walks and their verification share this deadline, below the 5 s worker
// timeout. It is independent of the unchanged direct scanner's launch budget.
export const COPY_SCAN_BUDGET_MS = 3000

/** Why a copy cannot be trusted, from the approval store and the worktree proof alone. */
function refuseWithoutScan(records, path, proof) {
  if (hasWorktreeDeny(records, path, proof)) return mismatch('denied')
  if (records.some((r) => r.v === 2 && r.path === path)) return null
  if (!proof) return mismatch('not_a_worktree')
  const approved = records.find((r) => r.v === 2 && r.path === proof.main)
  if (!approved) return mismatch('main_untrusted')
  const sibling = records.find((r) => r.kind === 'copyset' && r.path === proof.main)
  if (!sibling || sibling.copyPolicy !== copyPolicy) return mismatch('policy_old')
  return sibling.directDigest === approved.digest ? null : mismatch('approval_stale')
}

/** Runs inside the scan worker (or bounded in-thread fallback). No process runs here.
 * `purpose`: `display` always builds the review; `launch` walks only when that decides;
 * `direct` never walks and answers for a direct approval only. */
export function scanFolderTrust(cwd, limits = {}, { platform = process.platform, purpose = 'display', walk = scanCopySet } = {}) {
  const records = loadFolderTrustRecords()
  const path = resolveRealPath(cwd).path
  const copyLimits = { ...limits, nestedBudgetMs: Math.min(limits.nestedBudgetMs ?? COPY_SCAN_BUDGET_MS, COPY_SCAN_BUDGET_MS) }
  const proof = proveWorktree(cwd, { io: copyIO(copyLimits), platform })
  const direct = records.find((r) => r.v === 2 && r.path === path)
  let decision = refuseWithoutScan(records, path, proof)
  // A launch already refused needs no look at the folder's contents, whatever their size.
  const skip = purpose === 'launch' && decision
  const scan = skip ? incompleteScan(cwd, FOLDER_TRUST_WARNING_PREFIX.notTrusted, false) : scanFolderSettings(cwd, limits)
  scan.proof = proof
  scan.recordsKey = recordsKey(records)
  if (!decision && direct) decision = { status: !scan.hardIncomplete && direct.digest === scan.digest ? 'trusted' : 'untrusted', via: 'direct' }
  else if (!decision && (scan.hardIncomplete || purpose === 'direct')) decision = mismatch('scan_error')

  // Display still collects the review, but that cannot alter a direct result.
  if (purpose === 'display' || !decision) {
    const approved = proof && records.find((r) => r.v === 2 && r.path === proof.main)
    const sibling = proof && records.find((r) => r.kind === 'copyset' && r.path === proof.main)
    try {
      // The proof is repeated in this snapshot, which is verified again after the walks.
      const io = copyIO(copyLimits)
      if (proveWorktree(cwd, { io, platform })?.worktreeId !== proof?.worktreeId) throw new Error('worktree changed')
      const mainScan = proof ? scanFolderSettings(proof.main, copyLimits) : null
      io.check()
      const liveMain = proof ? walk(proof.main, { io, platform }) : null
      const own = walk(cwd, { main: proof?.main ?? cwd, isCopy: !!proof, io, platform, ancestorMainSet: liveMain?.copySet })
      io.verify()
      scan.copyReview = own
      if (proof) scan.mainReview = {
        path: proof.main, digest: mainScan.digest, copyDigest: liveMain.copySet.digest,
        summary: mainScan.summary, copySummary: { counts: liveMain.counts, copyRefusals: liveMain.copyRefusals },
      }
      // Approving main again cannot help while main itself is refused: show that reason.
      if (decision?.copyMismatch?.reason === 'policy_old' && liveMain.copyRefusals.length) decision = mismatch(liveMain.copyRefusals[0].reason)
      if (!decision) {
        const stale = compareCopySet(liveMain.copySet, sibling.copySet, { exact: true })
        if (mainScan.hardIncomplete || liveMain.copyRefusals.some((r) => r.reason === 'scan_error')) decision = mismatch('scan_error')
        else if (mainScan.digest !== approved.digest || stale.count) decision = mismatch('approval_stale', stale)
        else if (liveMain.copyRefusals.length) decision = mismatch(liveMain.copyRefusals[0].reason)
        else if (own.copyRefusals.length) decision = mismatch(own.copyRefusals[0].reason)
        else {
          const difference = compareCopySet(own.copySet, sibling.copySet)
          decision = difference.count ? mismatch('copy_differs', difference) : { status: 'trusted', via: 'copy', approvedAt: approved.trustedAt }
        }
      }
    } catch {
      // No partial copy review is approvable. Keep the direct digest/summary/status.
      decision ??= mismatch('scan_error')
    }
  }
  // Carry the main even on a refusal so changes fan out to dependent sessions.
  scan.copyDecision = { ...decision, ...(proof ? { copyOf: proof.main } : {}) }
  return scan
}

/** One resolver for launch, display, cached/reply states, and status-line direct checks. */
export function resolveFolderTrust(cwd, { purpose = 'display', scan, records = loadFolderTrustRecords() } = {}) {
  try {
    scan ??= scanFolderTrust(cwd, {}, { purpose })
    const base = { realPath: scan.realPath, digest: scan.digest, summary: scan.summary }
    const direct = records.find((r) => r.v === 2 && r.path === scan.realPath)
    const decision = scan.copyDecision
    const denied = hasWorktreeDeny(records, scan.realPath, scan.proof)
    let result
    if (denied) result = mismatch('denied')
    else if (direct) result = { status: !scan.hardIncomplete && direct.digest === scan.digest ? 'trusted' : 'untrusted', via: 'direct' }
    else if (purpose === 'statusline' || purpose === 'web') result = { status: 'untrusted' }
    else if (scan.recordsKey !== recordsKey(records)) result = mismatch('scan_error')
    else result = decision ?? mismatch('scan_error')
    const review = scan.copyReview
    return {
      ...base, ...result,
      ...(decision?.copyOf ? { copyOf: decision.copyOf } : {}),
      ...(scan.mainReview ? { mainReview: scan.mainReview } : {}),
      ...(review ? { copyDigest: review.copySet.digest, copyPolicy: review.copyPolicy, copySummary: { counts: review.counts, copyRefusals: review.copyRefusals } } : {}),
      ...(scan.timedOut ? { timedOut: true } : {}),
    }
  } catch { return { status: 'untrusted', ...mismatch('scan_error') } }
}
