/**
 * FailedRestoresSection (#7625) — the Control Room "Failed restores" tab.
 *
 * A session the daemon could not bring back at boot is parked server-side with
 * its history and worktree preserved. Until #7625 there was no in-product way
 * to act on one: `clearFailedRestore` had zero callers, and the only signal was
 * a transient `session_restore_failed` toast in a 10-item ring that a reconnect
 * re-fires and can crowd out. This is the durable surface.
 *
 * WHY ITS OWN TAB. A failed restore is deliberately NOT in `session_list`
 * (`listSessions()` iterates `_sessions`, which it is absent from), so it can
 * never be the active session and no per-session surface can host it — not
 * session tabs, not a session panel.
 *
 * Archive preserves the transcript before removing a parked entry. Acknowledge
 * leaves it parked and readable while silencing its startup announcement.
 *
 * VIEW HISTORY (#8860). Some entries can NEVER be retried: a Codex app-server
 * session in `auto` mode has no native resume locator, so every Retry re-parks
 * it (`CODEX_NATIVE_LOCATOR_MISSING`; fail-closed by design, docs/providers.md
 * "Native restart continuity"). Their preserved transcript is reachable through
 * a per-row "View history" toggle that opens a read-only, paged panel
 * (FailedRestoreHistoryPanel). The roster still carries only the count; the
 * history rides on its own request, so listing the roster never ships
 * transcript content. Viewing resumes nothing: a replacement is an explicit
 * new session.
 *
 * STYLING follows MemoryPanel: class names only, zero inline `style`, rules in
 * theme/components.css using `var(--token)`. EnvironmentPanel and
 * ByokPoolSection are NOT the models to copy — both carry grandfathered raw
 * hex literals in scripts/no-raw-color-literals-baseline.txt. The Retry button
 * also does NOT inherit bare `.cr-action` (padding: 3px 8px), which is far
 * under the repo's 44x44 floor; `.fr-retry-btn` and `.fr-history-btn` set it
 * explicitly.
 */
import { useState } from 'react';
import { useConnectionStore } from '../store/connection';
import { useShallow } from 'zustand/react/shallow';
import { FailedRestoreHistoryPanel, failedRestoreHistoryPanelId } from './FailedRestoreHistoryPanel';

function relativeAge(errorCode: string): string {
  // The roster carries no timestamp — `getFailedRestores()` publishes the error
  // and a history COUNT, nothing time-based — so the row leads with the code
  // rather than inventing an age the server never sent.
  return errorCode;
}

export function FailedRestoresSection() {
  const [newThreadFor, setNewThreadFor] = useState<{ sessionId: string; failureId: string } | null>(null);
  const [includeTranscript, setIncludeTranscript] = useState(false);
  const [confirmArchiveAll, setConfirmArchiveAll] = useState(false);
  const { newThreadSupported, newThreadPending, newThreadResult, supported, ambiguous, actionPending, actionResult, snapshot, loading, connected, retrying, results, histories } = useConnectionStore(
    useShallow((s) => ({
      newThreadSupported: s.serverCapabilities?.failedRestoreNewThreadV1 === true,
      newThreadPending: s.failedRestoreNewThreadPending,
      newThreadResult: s.failedRestoreNewThreadResult,
      ambiguous: s.failedRestoreActionAmbiguous,
      supported: s.serverCapabilities?.failedRestoreActions === true,
      actionPending: s.failedRestoreActionPending,
      actionResult: s.failedRestoreActionResult,
      snapshot: s.failedRestores,
      loading: s.failedRestoresLoading,
      connected: s.connectionPhase === 'connected',
      retrying: s.retryingRestoreIds,
      results: s.retryRestoreResults,
      histories: s.failedRestoreHistories,
    })),
  );
  // `null` is "not asked yet" — deliberately distinct from a snapshot whose
  // `restores` is empty ("asked, nothing failed").
  const rows = snapshot?.restores ?? null;
  const refused = snapshot?.refused === true;
  const requestFailedRestores = useConnectionStore((s) => s.requestFailedRestores);
  const sendRetryFailedRestore = useConnectionStore((s) => s.sendRetryFailedRestore);
  const requestFailedRestoreHistory = useConnectionStore((s) => s.requestFailedRestoreHistory);
  const closeFailedRestoreHistory = useConnectionStore((s) => s.closeFailedRestoreHistory);

  const sendNewThread = useConnectionStore((s) => s.sendFailedRestoreNewThread);
  const sendAction = useConnectionStore((s) => s.sendFailedRestoreAction);
  const actionDisabled = !connected || !!actionPending || !!newThreadPending || ambiguous;
  const refreshDisabled = loading || !connected;

  return (
    <div className="fr-section" aria-busy={!!actionPending || !!newThreadPending} data-testid="failed-restores-section">
      <div className="fr-toolbar">
        <span className="fr-title">Failed restores</span>
        <button
          type="button"
          className="fr-refresh-btn"
          onClick={() => requestFailedRestores()}
          disabled={refreshDisabled}
          data-testid="failed-restores-refresh"
        >
          {loading ? 'Refreshing…' : 'Refresh'}
        </button>
        {supported && !refused && rows?.some((r) => r.errorCode === 'CODEX_NATIVE_LOCATOR_MISSING') && (
          <button type="button" className="fr-history-btn" disabled={actionDisabled} onClick={() => setConfirmArchiveAll(true)}>
            Archive all unrecoverable
          </button>
        )}
      </div>
      {supported && confirmArchiveAll && (
        <div role="group" aria-label="Confirm archive all unrecoverable">
          <p className="fr-empty">Archive all sessions without a native resume locator? Their preserved history stays in Archived sessions. Other failures stay parked.</p>
          <button type="button" className="fr-history-btn" disabled={actionDisabled} onClick={() => { if (sendAction('discard', { all: true })) setConfirmArchiveAll(false); }}>Confirm archive all</button>
          <button type="button" className="fr-history-btn" onClick={() => setConfirmArchiveAll(false)}>Cancel</button>
        </div>
      )}
      {supported && actionPending && <p role="status" className="fr-empty">{actionPending.action === 'discard' ? 'Archiving failed restores…' : 'Acknowledging failed restores…'}</p>}
      {supported && actionResult && (
        <p role="status" className="fr-empty">
          {actionResult.count} {actionResult.action === 'acknowledge' ? 'acknowledged' : 'archived'}.
          {!!actionResult.failed && ` ${actionResult.failed} failed request(s).`}
          {actionResult.reason === 'archive_full' && ' The archive is full; remaining entries stay parked.'}
          {!!actionResult.kept && ` ${actionResult.kept} kept parked; their preserved history and worktrees remain available.`}
          {actionResult.code && ` ${actionResult.code}: ${actionResult.message ?? ({
            FAILED_RESTORE_ARCHIVE_FULL: 'The archive is full. Remaining entries stay parked.',
            FAILED_RESTORE_ARCHIVE_SKIPPED: 'Archiving is disabled or the history exceeds the archive size limit. Enable archiving or increase the limit, then archive the row again.',
            FAILED_RESTORE_ARCHIVE_FAILED: 'The archive could not be written. Check storage and try the row again.',
            FAILED_RESTORE_WORKTREE_KEPT: 'The worktree must remain protected, so this entry stays parked.',
            FAILED_RESTORE_PERSIST_FAILED: 'The session state could not be saved. Try again; archived history is preserved.',
          }[actionResult.code] ?? 'The action could not be completed. Refresh and try again.')}`}
        </p>
      )}

      {refused ? (
        <p className="fr-empty" data-testid="failed-restores-refused">
          This device is paired to a single session, so it cannot view the host&apos;s failed
          restores. Open the dashboard with the primary token to manage them.
        </p>
      ) : rows === null ? (
        // `null` is "not asked yet" — distinct from an empty roster. Rendering
        // "nothing failed" here would be an authoritative-looking claim the
        // dashboard has not actually made a request to support.
        <p className="fr-empty">Loading…</p>
      ) : rows.length === 0 ? (
        <p className="fr-empty" data-testid="failed-restores-empty">
          Every saved session was restored.
        </p>
      ) : (
        <ul className="fr-list">
          {rows.map((r) => {
            const busy = retrying.has(r.sessionId);
            const result = results[r.sessionId];
            const historyOpen = histories?.[r.sessionId] !== undefined;
            return (
              <li className="fr-row" key={r.sessionId} data-testid={`failed-restore-${r.sessionId}`}>
                <div className="fr-row-main">
                  <span className="fr-name">{r.name}</span>
                  <span className="fr-provider">{r.provider}</span>
                  {r.cwd ? <span className="fr-cwd">{r.cwd}</span> : null}
                </div>
                <div className="fr-row-detail">
                  <span className="fr-code">{relativeAge(r.errorCode)}</span>
                  {r.acknowledged && <span className="fr-history">Acknowledged</span>}
                  {r.errorCode === 'CODEX_NATIVE_LOCATOR_MISSING' && <span id={`fr-retry-reason-${r.sessionId}`} className="fr-error">Retry unavailable: this session has no native resume locator. View its history or archive it.</span>}
                  <span className="fr-error">{r.errorMessage}</span>
                  {typeof r.historyLength === 'number' ? (
                    <span className="fr-history">
                      {r.historyLength} message{r.historyLength === 1 ? '' : 's'} preserved
                    </span>
                  ) : null}
                </div>
                {r.automaticArchiveReason === 'archive_full' && <p role="note" className="fr-empty">Automatic archiving reached its limit. This restore stayed parked.</p>}
                {result && !result.ok ? (
                  <p className="fr-result-error" data-testid={`failed-restore-result-${r.sessionId}`}>
                    {result.code === 'FAILED_RESTORE_NOT_FOUND'
                      ? 'That entry is no longer parked — refresh the list.'
                      : (result.message ?? 'Retry failed.')}
                  </p>
                ) : null}
                <div className="fr-row-actions">
                  {newThreadSupported && <button type="button" className="fr-history-btn" disabled={actionDisabled || busy || !r.failureId || r.worktreeBacked} aria-describedby={r.worktreeBacked ? `fr-new-thread-reason-${r.sessionId}` : undefined} onClick={() => { setNewThreadFor({ sessionId: r.sessionId, failureId: r.failureId! }); setIncludeTranscript(false); }}>Start a new thread</button>}
                  {supported && <>
                    <button type="button" className="fr-history-btn" aria-label={`Archive ${r.name}`} disabled={actionDisabled || busy} onClick={() => sendAction('discard', { sessionId: r.sessionId })}>Archive</button>
                    <button type="button" className="fr-history-btn" aria-label={`Acknowledge ${r.name}`} disabled={actionDisabled || busy || r.acknowledged || !r.failureId} onClick={() => sendAction('acknowledge', { targets: [{ sessionId: r.sessionId, failureId: r.failureId! }] })}>Acknowledge</button>
                  </>}
                  <button
                    type="button"
                    className="fr-retry-btn"
                    onClick={() => sendRetryFailedRestore(r.sessionId)}
                    disabled={busy || actionDisabled || r.errorCode === 'CODEX_NATIVE_LOCATOR_MISSING'}
                    aria-describedby={r.errorCode === 'CODEX_NATIVE_LOCATOR_MISSING' ? `fr-retry-reason-${r.sessionId}` : undefined}
                    data-testid={`failed-restore-retry-${r.sessionId}`}
                  >
                    {busy ? 'Retrying…' : 'Retry'}
                  </button>
                  <button
                    type="button"
                    className="fr-history-btn"
                    onClick={() =>
                      historyOpen
                        ? closeFailedRestoreHistory(r.sessionId)
                        : requestFailedRestoreHistory(r.sessionId)
                    }
                    // Closing never needs the socket; only opening does.
                    disabled={!historyOpen && !connected}
                    aria-expanded={historyOpen}
                    // Only while the panel is mounted: an id that does not exist would break the disclosure convention.
                    aria-controls={historyOpen ? failedRestoreHistoryPanelId(r.sessionId) : undefined}
                    data-testid={`failed-restore-history-toggle-${r.sessionId}`}
                  >
                    {historyOpen ? 'Hide history' : 'View history'}
                  </button>
                </div>
                {newThreadSupported && r.worktreeBacked && <p id={`fr-new-thread-reason-${r.sessionId}`} className="fr-empty">This session ran in its own worktree, which the failed entry still owns. Retry it, or archive it and start a new session in the main folder.</p>}
                {newThreadSupported && !r.worktreeBacked && newThreadFor?.sessionId === r.sessionId && newThreadFor.failureId === r.failureId && (
                  <div role="group" aria-label={`Start a new thread from ${r.name}`}>
                    <p className="fr-empty">Start a NEW session in the same folder, with the same provider and model, without the old session&apos;s permissions. The failed entry stays in the list.</p>
                    <label className="fr-transcript-option"><input type="checkbox" checked={includeTranscript} disabled={!!newThreadPending} onChange={(event) => setIncludeTranscript(event.target.checked)} />Send the old conversation&apos;s transcript with my first message</label>
                    <button type="button" className="fr-history-btn" disabled={actionDisabled || busy || !r.failureId} onClick={() => { if (r.failureId && sendNewThread(newThreadFor.sessionId, newThreadFor.failureId, includeTranscript)) setNewThreadFor(null); }}>Confirm new thread</button>
                    <button type="button" className="fr-history-btn" onClick={() => setNewThreadFor(null)}>Cancel</button>
                  </div>
                )}
                {newThreadSupported && newThreadPending?.sessionId === r.sessionId && <p role="status" className="fr-empty">Starting a new thread…</p>}
                {newThreadSupported && newThreadResult?.sourceSessionId === r.sessionId && !newThreadResult.ok && <p role="alert" className="fr-result-error">{newThreadResult.message ?? 'Could not start a new thread.'}</p>}
                {historyOpen ? <FailedRestoreHistoryPanel sessionId={r.sessionId} /> : null}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
