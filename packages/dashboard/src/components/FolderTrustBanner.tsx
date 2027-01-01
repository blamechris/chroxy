/**
 * FolderTrustBanner — per-folder trust for project settings.
 *
 * A session folder can carry settings that make Claude run commands (MCP
 * servers, hooks, a status line, plugins, agents, skills, commands). They are
 * not loaded until the owner trusts the folder. This is the per-session surface
 * for that decision, driven by the daemon's `folder_trust_state`:
 *
 *   - `untrusted` → a banner with Review, which opens a dialog that lists what
 *     would run and offers "Trust this folder". When the owner cannot trust from here the
 *     banner offers "See why" instead, and the dialog says why (an incomplete review, or a
 *     session-bound client) and what to do, with the inventory tucked in a closed details area.
 *   - `trusted`   → a small indicator with "Stop trusting".
 *
 * A linked git worktree can be trusted because it matches its main folder's approval:
 * the indicator then says "Trusted: matches <main>" and offers to stop trusting the
 * worktree or the main folder. An untrusted worktree says why (and offers the actions that
 * can help) when the daemon proved its main folder; otherwise, and with an older daemon, the
 * text and actions are exactly the plain folder's. The review is of one TARGET: this folder, or
 * its main folder, and approval sends the digests of exactly the review on screen.
 *   - no state yet, or a provider that does not run claude → nothing.
 *
 * Every folder starts untrusted, including one with nothing command-bearing (trusting
 * it loads its CLAUDE.md and other project settings). Trust is offered only for a
 * reviewable snapshot: with no summary and digest (a session-bound client) or an
 * incomplete scan, the dialog is read-only.
 *
 * The component only displays and forwards the two actions; the daemon decides
 * (primary token on an unbound connection) and says so in `error`.
 */
import { useEffect, useState, type CSSProperties } from 'react'
import { Modal } from './Modal'
import {
  canTrustFolderSnapshot,
  folderTrustReadOnlyReason,
  folderTrustSplitWarnings,
  folderTrustTooLargeOnly,
  folderTrustAppliesFromText,
  folderTrustCountsText,
  folderTrustHasFileCounts,
  folderTrustMcpCommandLine,
  folderTrustCopyTrustedText,
  folderTrustCopyUntrustLabels,
  folderTrustCopyNotice,
  folderTrustReviewEntry,
  folderTrustReviewChanged,
  folderTrustApprovalOf,
  folderTrustMainGoneText,
  folderTrustReviewText,
  folderTrustReviewFiles,
  folderTrustCopyCoverage,
  folderTrustCopyRunsCommands,
  type FolderTrustReviewTarget,
  type FolderTrustRequestOptions,
} from '@chroxy/store-core'
import type { FolderTrustEntry } from '../store/types'

// The summary can be long (absolute paths, many servers and hooks). It scrolls
// inside the dialog so the title, warning and buttons always stay on screen. It is a
// Tab stop (tabIndex 0) so a keyboard user can scroll it in every engine, as the
// agent detail dialog's system prompt block is (#9766).
const SUMMARY_SCROLL_STYLE: CSSProperties = { maxHeight: 'min(50vh, 420px)', overflowY: 'auto', overflowWrap: 'anywhere' }

export interface FolderTrustBannerProps {
  entry: FolderTrustEntry | undefined
  /** A trust change for this session is in flight. */
  pending?: boolean
  /** Why the last trust change failed, or null. */
  error?: string | null
  /**
   * Called with the digest of the SNAPSHOT the owner reviewed, never the latest one, and (when that
   * review has them) its copy digest and the `main` target. Plain folders get the digest alone.
   */
  onTrust: (digest: string, options?: FolderTrustRequestOptions) => void
  /** No scope for a plain folder; a trusted worktree can stop trusting itself (`copy`) or its main folder (`main`). */
  onUntrust: (scope?: 'copy' | 'main') => void
  /** What the last trust change leaves to say (worktrees that keep their own approval, one per line), or null. */
  notice?: string | null
  /** The session this banner is for: an open review is closed when it changes. */
  sessionId?: string | null
  /** The session's own folder: lets the main folder's name be told apart from it when both end the same. */
  folderPath?: string
}

const BUTTON_STYLE: CSSProperties = {
  marginLeft: 12,
  minHeight: 44,
  minWidth: 44,
  background: 'transparent',
  border: '1px solid currentColor',
  color: 'inherit',
  padding: '2px 14px',
  borderRadius: 4,
  cursor: 'pointer',
  fontSize: '0.85em',
}

// In the wrapping banner the row gap spaces the buttons, not a left margin, and a long label wraps.
const CHIP_BUTTON_STYLE: CSSProperties = { ...BUTTON_STYLE, marginLeft: 0, maxWidth: '100%', overflowWrap: 'anywhere' }

// display: list-item keeps the browser's disclosure triangle (flex would remove it); the
// 44px floor comes from minHeight plus a matching line height.
const DETAILS_TOGGLE_STYLE: CSSProperties = { display: 'list-item', cursor: 'pointer', minHeight: 44, lineHeight: '44px' }

const LIST_STYLE: CSSProperties = { margin: '4px 0 12px', paddingLeft: 20, overflowWrap: 'anywhere' }
const CODE_STYLE: CSSProperties = { fontFamily: 'monospace', fontSize: '0.9em' }

/** What the copy digest covers: the compared set by group, and what keeps worktrees from sharing the approval. */
function CopyCoverage({ coverage }: { coverage: NonNullable<ReturnType<typeof folderTrustCopyCoverage>> }) {
  return (
    <section data-testid="folder-trust-copy-coverage">
      {coverage.counts && <p data-testid="folder-trust-copy-counts">{coverage.counts}</p>}
      {coverage.refusals.length > 0 && (
        <ul style={LIST_STYLE} data-testid="folder-trust-copy-refusal-list">
          {coverage.refusals.map((r, i) => <li key={i} data-testid="folder-trust-copy-refusal">{r}</li>)}
        </ul>
      )}
      {coverage.note && <p data-testid="folder-trust-copy-refusals">{coverage.note}</p>}
    </section>
  )
}

/** The files that make a worktree differ from (or main differ from its approval), with a count of the rest. */
function CopyFiles({ files }: { files: NonNullable<ReturnType<typeof folderTrustReviewFiles>> }) {
  return (
    <section data-testid="folder-trust-copy-files">
      <h4>{files.heading}</h4>
      <ul style={LIST_STYLE}>
        {files.lines.map((l, i) => <li key={i} data-testid="folder-trust-copy-file"><code style={CODE_STYLE}>{l}</code></li>)}
        {files.more > 0 && <li data-testid="folder-trust-copy-files-more">and {files.more} more</li>}
      </ul>
    </section>
  )
}

function SummaryList({ entry }: { entry: FolderTrustEntry }) {
  const summary = entry.summary
  if (!summary) return null
  const { mcpServers, hooks, statusLine, enabledPlugins, counts, files } = summary
  // The reasons a review is incomplete are shown up front by the dialog, not as a note at the bottom.
  const warnings = folderTrustSplitWarnings(summary).notes
  return (
    <div data-testid="folder-trust-summary">
      {!summary.hasCommandBearingFiles && !folderTrustCopyRunsCommands(entry) && (
        <p data-testid="folder-trust-no-commands">
          {summary.untrustable
            // An incomplete review may have missed a file: do not claim the folder holds no commands,
            // and do not talk about trusting in a dialog that cannot trust.
            ? 'No commands found in the files that could be read.'
            : "No commands found; trusting loads this folder's CLAUDE.md, rules and other project settings."}
        </p>
      )}
      {mcpServers.length > 0 && (
        <section>
          <h4>MCP servers</h4>
          <ul style={LIST_STYLE}>
            {mcpServers.map((s, i) => (
              <li key={`${s.file}:${s.name}:${i}`} data-testid="folder-trust-mcp-server">
                <strong>{s.name}</strong>{' '}
                <code style={CODE_STYLE}>{folderTrustMcpCommandLine(s)}</code>
                {s.envKeys && s.envKeys.length > 0 && <> (sets environment: {s.envKeys.join(', ')})</>}
              </li>
            ))}
          </ul>
        </section>
      )}
      {hooks.length > 0 && (
        <section>
          <h4>Hooks</h4>
          <ul style={LIST_STYLE}>
            {hooks.map((h, i) => (
              <li key={`${h.file}:${h.event}:${i}`} data-testid="folder-trust-hook">
                <strong>{h.event}</strong>{' '}
                {h.commands.map((c, j) => <code key={j} style={CODE_STYLE}>{c} </code>)}
              </li>
            ))}
          </ul>
        </section>
      )}
      {statusLine.length > 0 && (
        <section>
          <h4>Status line</h4>
          <ul style={LIST_STYLE}>
            {statusLine.map((s, i) => <li key={i} data-testid="folder-trust-status-line"><code style={CODE_STYLE}>{s.command}</code></li>)}
          </ul>
        </section>
      )}
      {enabledPlugins.length > 0 && (
        <section>
          <h4>Plugins</h4>
          <ul style={LIST_STYLE}>
            {enabledPlugins.map((p, i) => <li key={i} data-testid="folder-trust-plugin">{p.plugin}</li>)}
          </ul>
        </section>
      )}
      {folderTrustHasFileCounts(counts) && (
        <section>
          <h4>Files</h4>
          <p data-testid="folder-trust-counts">
            {folderTrustCountsText(counts)}
          </p>
        </section>
      )}
      {files.length > 0 && (
        <section>
          <h4>Settings files</h4>
          <ul style={LIST_STYLE}>
            {files.map((f) => (
              <li key={f.path} data-testid="folder-trust-file">
                <code style={CODE_STYLE}>{f.path}</code>
                {f.linkTarget && <> <span data-testid="folder-trust-link">→ <code style={CODE_STYLE}>{f.linkTarget}</code></span></>}
              </li>
            ))}
          </ul>
        </section>
      )}
      {warnings.length > 0 && (
        <section>
          <h4>Notes</h4>
          <ul style={LIST_STYLE} data-testid="folder-trust-warnings">
            {warnings.map((w, i) => <li key={i}>{w}</li>)}
          </ul>
        </section>
      )}
    </div>
  )
}

export function FolderTrustBanner({ entry, pending = false, error = null, onTrust, onUntrust, notice = null, sessionId = null, folderPath }: FolderTrustBannerProps) {
  // What the owner is looking at: the state when Review was clicked. The dialog renders
  // from it, and Trust sends ITS digest, whatever newer state has arrived since.
  // `target` says whose review it is: this folder's, or its main folder's (from a worktree).
  const [review, setReview] = useState<{ entry: FolderTrustEntry; target: FolderTrustReviewTarget } | null>(null)
  const status = entry?.status
  const applies = entry ? folderTrustAppliesFromText(entry.appliesFrom) : null
  const copyTrusted = entry ? folderTrustCopyTrustedText(entry, folderPath) : null
  const copyLabels = entry ? folderTrustCopyUntrustLabels(entry, folderPath) : null
  // A review belongs to one session: switching session closes it (set during render, so it never shows once).
  const [seenSession, setSeenSession] = useState(sessionId)
  if (seenSession !== sessionId) {
    setSeenSession(sessionId)
    setReview(null)
  }

  // Approving moves the state to trusted: the dialog has done its job.
  useEffect(() => {
    if (status !== 'untrusted') setReview(null)
  }, [status])

  if (!entry || entry.appliesFrom === 'n/a') return null

  if (status === 'trusted') {
    return (
      <div className="stream-stall-chip folder-trust-chip" data-testid="folder-trust-trusted" role="status">
        <span className="stream-stall-chip-text" data-testid={copyTrusted ? 'folder-trust-copy-trusted' : undefined}>{copyTrusted ?? 'Project settings for this folder are trusted.'}</span>
        {copyTrusted && entry.copyOf && (
          <code className="folder-trust-chip-path" data-testid="folder-trust-copy-path" style={CODE_STYLE}>{entry.copyOf}</code>
        )}
        {copyLabels ? (
          <>
            <button
              type="button"
              onClick={() => onUntrust('copy')}
              disabled={pending}
              data-testid="folder-trust-untrust-copy"
              aria-label="Stop trusting this worktree's project settings"
              style={CHIP_BUTTON_STYLE}
            >
              {copyLabels.worktree}
            </button>
            <button
              type="button"
              onClick={() => onUntrust('main')}
              disabled={pending}
              data-testid="folder-trust-untrust-main"
              aria-label={copyLabels.mainAria}
              style={CHIP_BUTTON_STYLE}
            >
              {copyLabels.main}
            </button>
          </>
        ) : (
          <button
            type="button"
            onClick={() => onUntrust()}
            disabled={pending}
            data-testid="folder-trust-untrust"
            aria-label="Stop trusting this folder's project settings"
            style={CHIP_BUTTON_STYLE}
          >
            Stop trusting
          </button>
        )}
        {applies && <span className="folder-trust-chip-note" data-testid="folder-trust-applies" style={{ fontSize: '0.8em', opacity: 0.75 }}>{applies}</span>}
        {notice && <span className="folder-trust-chip-note" data-testid="folder-trust-notice" style={{ whiteSpace: 'pre-line' }}>{notice}</span>}
        {error && <span data-testid="folder-trust-error" role="alert" className="folder-trust-chip-note">{error}</span>}
      </div>
    )
  }

  if (status !== 'untrusted') return null

  // The owner approves what they reviewed: needs the summary and its digest, and a
  // folder that could be reviewed completely.
  const target = review?.target ?? 'self'
  // Main's review exists only while the daemon still offers it: when it is gone nothing of the worktree's
  // stands in for it, and the dialog says so with only a close button.
  const reviewView = review ? folderTrustReviewEntry(review.entry, target) : null
  const mainGone = review !== null && reviewView === null
  const shown = reviewView ?? entry
  const canTrust = canTrustFolderSnapshot(shown)
  const readOnlyReason = folderTrustReadOnlyReason(shown)
  const blocking = shown.summary ? folderTrustSplitWarnings(shown.summary).blocking : []
  const copyNotice = folderTrustCopyNotice(entry, folderPath)
  // The banner's own button must not promise a review-to-trust the dialog cannot give.
  const reviewable = canTrustFolderSnapshot(entry) || copyNotice?.mainAction != null
  // The digest AND the copy digest (the main folder's pair in its own review) must be the ones
  // on screen: a change in either blocks the approval until the new review is seen.
  const changed = review !== null && folderTrustReviewChanged(review.entry, target, entry)
  const text = review && !mainGone ? folderTrustReviewText(review.entry, target, folderPath) : null
  const reviewFiles = review && !mainGone ? folderTrustReviewFiles(review.entry, target, folderPath) : null
  const coverage = review && canTrust ? folderTrustCopyCoverage(shown, target) : null
  const approve = () => {
    if (!review) return
    const approval = folderTrustApprovalOf(review.entry, target)
    if (!approval) return
    const { digest, options } = approval
    if (Object.keys(options).length > 0) onTrust(digest, options)
    else onTrust(digest)
  }

  return (
    <>
      <div className="stream-stall-chip folder-trust-chip" data-testid="folder-trust-banner" role="status">
        <span className="stream-stall-chip-text" data-testid={copyNotice ? 'folder-trust-copy-notice' : undefined} style={{ overflowWrap: 'anywhere' }}>{copyNotice?.text ?? "This folder's project settings are not loaded."}</span>
        {entry.launchedWithProject === true && (
          <span className="folder-trust-chip-note" data-testid="folder-trust-still-loaded" style={{ fontSize: '0.8em', opacity: 0.85 }}>
            Project settings stay loaded in this running session until it restarts.
          </span>
        )}
        {notice && <span className="folder-trust-chip-note" data-testid="folder-trust-notice" style={{ fontSize: '0.8em', whiteSpace: 'pre-line' }}>{notice}</span>}
        <button
          type="button"
          onClick={() => setReview({ entry, target: 'self' })}
          data-testid="folder-trust-review"
          aria-label={reviewable ? "Review this folder's project settings" : "See why this folder's project settings cannot be trusted from here"}
          style={CHIP_BUTTON_STYLE}
        >
          {reviewable ? 'Review' : 'See why'}
        </button>
      </div>
      <Modal open={review !== null} onClose={() => setReview(null)} title={mainGone ? "The main folder can't be reviewed from here" : canTrust && text ? text.title : "Project settings can't be trusted from here"}>
        <div data-testid="folder-trust-dialog">
          {mainGone && review ? (
            <>
              <p data-testid="folder-trust-main-gone" role="alert" style={{ overflowWrap: 'anywhere' }}>{folderTrustMainGoneText(review.entry.copyOf ? review.entry : entry, folderPath)}</p>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, justifyContent: 'flex-end' }}>
                <button type="button" onClick={() => setReview(null)} data-testid="folder-trust-cancel" style={BUTTON_STYLE}>
                  Close
                </button>
              </div>
            </>
          ) : (
          <>
          {changed && (
            <p data-testid="folder-trust-changed" role="alert">
              This folder changed since you opened it. Review again.{' '}
              <button type="button" onClick={() => setReview({ entry, target })} data-testid="folder-trust-reload" style={BUTTON_STYLE}>
                Reload
              </button>
            </p>
          )}
          {review && target === 'self' && copyNotice && (
            <p data-testid="folder-trust-copy-reason" style={{ overflowWrap: 'anywhere' }}>{copyNotice.text}</p>
          )}
          {review && target === 'main' && copyNotice && (
            <p data-testid="folder-trust-main-path" style={{ overflowWrap: 'anywhere' }}>Main folder: <code style={CODE_STYLE}>{copyNotice.mainPath}</code></p>
          )}
          {reviewFiles && <CopyFiles files={reviewFiles} />}
          {readOnlyReason === 'incomplete' && (
            <div data-testid="folder-trust-incomplete">
              <p><strong>This folder could not be reviewed completely, so it cannot be trusted.</strong></p>
              {blocking.length > 0 && (
                <ul style={LIST_STYLE}>
                  {blocking.map((w, i) => <li key={i}>{w}</li>)}
                </ul>
              )}
              {folderTrustTooLargeOnly(blocking) ? (
                <p data-testid="folder-trust-too-large">
                  This folder holds too much to review, for example a folder that contains many projects.
                  Start a session in a single project folder instead: a smaller folder can usually be reviewed and trusted.
                  This session keeps running without this folder's project settings.
                </p>
              ) : (
                <p>
                  Fix what is listed, then switch to another session and back after a few seconds: the folder is checked again then.
                  If it cannot be fixed, there is nothing to do here, and its project settings stay not loaded.
                </p>
              )}
            </div>
          )}
          {readOnlyReason === 'owner_only' && (
            <p data-testid="folder-trust-owner-only">
              This connection is limited to one session, so it cannot review or trust the folder.
              Open this session in your own Chroxy dashboard or desktop app to review and trust it.
            </p>
          )}
          {canTrust ? (
            <div className="folder-trust-summary-scroll" data-testid="folder-trust-summary-scroll" style={SUMMARY_SCROLL_STYLE} tabIndex={0} role="region" aria-label="What was found">
              {coverage && <CopyCoverage coverage={coverage} />}
              <SummaryList entry={shown} />
            </div>
          ) : shown.summary && (
            <details data-testid="folder-trust-details">
              <summary data-testid="folder-trust-details-toggle" style={DETAILS_TOGGLE_STYLE}>What was found</summary>
              <div className="folder-trust-summary-scroll" data-testid="folder-trust-summary-scroll" style={SUMMARY_SCROLL_STYLE} tabIndex={0} role="region" aria-label="What was found">
                <SummaryList entry={shown} />
              </div>
            </details>
          )}
          {canTrust && !changed && <p data-testid="folder-trust-warning">{text?.warning}</p>}
          {!canTrust && <p data-testid="folder-trust-readonly">This folder's settings cannot be trusted from here.</p>}
          {canTrust && folderTrustAppliesFromText(shown.appliesFrom) && <p data-testid="folder-trust-applies">{folderTrustAppliesFromText(shown.appliesFrom)}</p>}
          {error && <p data-testid="folder-trust-error" role="alert">{error}</p>}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, justifyContent: 'flex-end' }}>
            <button type="button" onClick={() => setReview(null)} data-testid="folder-trust-cancel" style={BUTTON_STYLE}>
              Cancel
            </button>
            {target === 'self' && copyNotice?.mainAction && (
              <button
                type="button"
                onClick={() => setReview({ entry, target: 'main' })}
                data-testid="folder-trust-review-main"
                aria-label={`${copyNotice.mainAction.label}, main folder ${copyNotice.mainPath}`}
                style={BUTTON_STYLE}
              >
                {copyNotice.mainAction.label}
              </button>
            )}
            {canTrust && (
              <button type="button" onClick={approve} disabled={pending || changed} data-testid="folder-trust-confirm" style={BUTTON_STYLE}>
                {text?.confirmLabel}
              </button>
            )}
          </div>
          </>
          )}
        </div>
      </Modal>
    </>
  )
}
