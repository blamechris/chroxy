/**
 * FolderTrustBanner (mobile) — per-folder trust for project settings.
 *
 * A session folder can carry settings that make the agent run commands (MCP
 * servers, hooks, a status line, plugins, agents, skills, commands). They are not
 * loaded until the owner trusts the folder. This is the per-session surface for
 * that decision, driven by the daemon's `folder_trust_state`:
 *
 *   - `untrusted` -> a strip with Review, which opens a dialog that lists what
 *     would run and offers "Trust this folder". When the owner cannot trust from here the
 *     strip offers "See why" instead, and the dialog leads with the reason (an incomplete
 *     review, or a session-bound client) and what to do, with the inventory tucked into a
 *     collapsed section.
 *   - `trusted`   -> nothing by default: the screen's folder icon opens a dialog with
 *     "Stop trusting" (#9907). A short strip confirms the state only right after the
 *     owner trusts the folder, or when the trust state changed since this device last
 *     acknowledged it.
 *   - no state yet, or a provider that does not run claude -> nothing.
 *
 * The dialog renders from a SNAPSHOT taken when Review was pressed, and Trust
 * sends THAT snapshot's digest: what the owner approves is what they read, whatever
 * newer state has arrived since. If a newer frame changes the digest the dialog says
 * so, offers Reload and disables Trust. With no summary and digest (a session-bound
 * client) or an incomplete scan, the dialog is read-only.
 *
 * A linked git worktree can be trusted because it matches its main folder's approval: the
 * trusted dialog then says "Trusted: matches <main>" and offers to stop trusting the worktree or
 * the main folder. An untrusted worktree says why, and offers the actions that can help, when the
 * daemon proved its main folder; otherwise, and with an older daemon, the text and actions are
 * the plain folder's. A review is of one TARGET (this folder, or its main folder), and approval
 * sends the digests of exactly the review on screen.
 *
 * The component only displays and forwards the two actions; the daemon decides
 * (primary token on an unbound connection) and says so in `error`. Mirrors
 * `packages/dashboard/src/components/FolderTrustBanner.tsx`; the shared text and
 * rules live in `@chroxy/store-core`.
 */
import React, { useEffect, useRef, useState } from 'react';
import { Modal, View, Text, ScrollView, TouchableOpacity, StyleSheet, Platform } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  canTrustFolderSnapshot,
  folderTrustAppliesFromText,
  folderTrustCountsText,
  folderTrustHasFileCounts,
  folderTrustMcpCommandLine,
  folderTrustReadOnlyReason,
  folderTrustSplitWarnings,
  folderTrustTooLargeOnly,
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
  folderTrustStackActions,
  type FolderTrustEntry,
  type FolderTrustRequestOptions,
  type FolderTrustReviewTarget,
} from '@chroxy/store-core';
import { COLORS } from '../constants/colors';

export interface FolderTrustBannerProps {
  entry: FolderTrustEntry | null | undefined;
  /** A trust change for this session is in flight. */
  pending?: boolean;
  /** Why the last trust change failed, or null. */
  error?: string | null;
  /**
   * Called with the digest of the SNAPSHOT the owner reviewed, never the latest one, and (when that
   * review has them) its copy digest and the `main` target. Plain folders get the digest alone.
   */
  onTrust: (digest: string, options?: FolderTrustRequestOptions) => void;
  /** No scope for a plain folder; a trusted worktree can stop trusting itself (`copy`) or its main folder (`main`). */
  onUntrust: (scope?: 'copy' | 'main') => void;
  /** What the last trust change leaves to say (worktrees that keep their own approval, one per line), or null. */
  notice?: string | null;
  /** The session this banner is for: an open dialog is closed when it changes. */
  sessionId?: string | null;
  /** The session's own folder: lets the main folder's name be told apart from it when both end the same. */
  folderPath?: string;
  /**
   * #9594: the owner has seen this exact state on this device. The strip is then hidden
   * (the screen shows a status-row icon instead); the dialog stays reachable.
   */
  acknowledged?: boolean;
  /** Called by the strip's dismiss button; absent means the strip cannot be dismissed. */
  onAcknowledge?: () => void;
  /** Bump to open the review/see-why dialog (untrusted) or the Stop trusting dialog (trusted) from the status-row icon. */
  openRequest?: number;
  /**
   * #9907: this device acknowledged the folder in a different trust state. A trusted folder
   * shows its strip only then, or right after the owner trusts it here.
   */
  trustChanged?: boolean;
  /** #9906: called with the strip that shows (or null) whenever that changes. */
  onStripChange?: (strip: FolderTrustStrip) => void;
}

/** #9906: the strip a FolderTrustBanner shows; the dialogs are not strips. */
export type FolderTrustStrip = 'untrusted' | 'trusted' | null;

export function folderTrustStrip({
  entry,
  acknowledged,
  trustChanged,
  justTrusted,
}: {
  entry: FolderTrustEntry | null | undefined;
  acknowledged: boolean;
  trustChanged: boolean;
  justTrusted: boolean;
}): FolderTrustStrip {
  if (!entry || entry.appliesFrom === 'n/a') return null;
  if (entry.status === 'trusted') return justTrusted || (trustChanged && !acknowledged) ? 'trusted' : null;
  if (entry.status === 'untrusted') return acknowledged ? null : 'untrusted';
  return null;
}

const MONO = Platform.OS === 'ios' ? 'Menlo' : 'monospace';

/** What the copy digest covers: the compared set by group, and what keeps worktrees from sharing the approval. */
function CopyCoverage({ coverage }: { coverage: NonNullable<ReturnType<typeof folderTrustCopyCoverage>> }) {
  return (
    <View style={styles.section} testID="folder-trust-copy-coverage">
      {coverage.counts && <Text style={styles.body} testID="folder-trust-copy-counts">{coverage.counts}</Text>}
      {coverage.refusals.map((r, i) => (
        <Text key={i} style={[styles.body, styles.code]} testID="folder-trust-copy-refusal">{`\u2022 ${r}`}</Text>
      ))}
      {coverage.note && <Text style={styles.body} testID="folder-trust-copy-refusals">{coverage.note}</Text>}
    </View>
  );
}

/** The files that make a worktree differ from main (or main differ from its approval), with a count of the rest. */
function CopyFiles({ files }: { files: NonNullable<ReturnType<typeof folderTrustReviewFiles>> }) {
  return (
    <View style={styles.section} testID="folder-trust-copy-files">
      <Text style={styles.heading}>{files.heading}</Text>
      {files.lines.map((l, i) => (
        <Text key={i} style={[styles.body, styles.code]} testID="folder-trust-copy-file">{l}</Text>
      ))}
      {files.more > 0 && <Text style={styles.body} testID="folder-trust-copy-files-more">{`and ${files.more} more`}</Text>}
    </View>
  );
}

function SummaryList({ entry }: { entry: FolderTrustEntry }) {
  const summary = entry.summary;
  if (!summary) return null;
  const { mcpServers, hooks, statusLine, enabledPlugins, counts, files } = summary;
  // The reasons a review is incomplete are shown up front by the dialog, not as a note at the bottom.
  const warnings = folderTrustSplitWarnings(summary).notes;
  return (
    <View testID="folder-trust-summary">
      {!summary.hasCommandBearingFiles && !folderTrustCopyRunsCommands(entry) && (
        <Text style={styles.body} testID="folder-trust-no-commands">
          {summary.untrustable
            // An incomplete review may have missed a file: do not claim the folder holds no commands,
            // and do not talk about trusting in a dialog that cannot trust.
            ? 'No commands found in the files that could be read.'
            : "No commands found; trusting loads this folder's CLAUDE.md, rules and other project settings."}
        </Text>
      )}
      {mcpServers.length > 0 && (
        <View style={styles.section}>
          <Text style={styles.heading}>MCP servers</Text>
          {mcpServers.map((s, i) => (
            <Text key={`${s.file}:${s.name}:${i}`} style={styles.body} testID="folder-trust-mcp-server">
              <Text style={styles.strong}>{s.name}</Text>
              {' '}
              <Text style={styles.code}>{folderTrustMcpCommandLine(s)}</Text>
              {s.envKeys && s.envKeys.length > 0 ? ` (sets environment: ${s.envKeys.join(', ')})` : ''}
            </Text>
          ))}
        </View>
      )}
      {hooks.length > 0 && (
        <View style={styles.section}>
          <Text style={styles.heading}>Hooks</Text>
          {hooks.map((h, i) => (
            <Text key={`${h.file}:${h.event}:${i}`} style={styles.body} testID="folder-trust-hook">
              <Text style={styles.strong}>{h.event}</Text>
              {' '}
              <Text style={styles.code}>{h.commands.join('  ')}</Text>
            </Text>
          ))}
        </View>
      )}
      {statusLine.length > 0 && (
        <View style={styles.section}>
          <Text style={styles.heading}>Status line</Text>
          {statusLine.map((s, i) => (
            <Text key={i} style={[styles.body, styles.code]} testID="folder-trust-status-line">{s.command}</Text>
          ))}
        </View>
      )}
      {enabledPlugins.length > 0 && (
        <View style={styles.section}>
          <Text style={styles.heading}>Plugins</Text>
          {enabledPlugins.map((p, i) => (
            <Text key={i} style={styles.body} testID="folder-trust-plugin">{p.plugin}</Text>
          ))}
        </View>
      )}
      {folderTrustHasFileCounts(counts) && (
        <View style={styles.section}>
          <Text style={styles.heading}>Files</Text>
          <Text style={styles.body} testID="folder-trust-counts">{folderTrustCountsText(counts)}</Text>
        </View>
      )}
      {files.length > 0 && (
        <View style={styles.section}>
          <Text style={styles.heading}>Settings files</Text>
          {files.map((f) => (
            <Text key={f.path} style={[styles.body, styles.code]} testID="folder-trust-file">
              {f.path}
              {f.linkTarget ? ` -> ${f.linkTarget}` : ''}
            </Text>
          ))}
        </View>
      )}
      {warnings.length > 0 && (
        <View style={styles.section} testID="folder-trust-warnings">
          <Text style={styles.heading}>Notes</Text>
          {warnings.map((w, i) => (
            <Text key={i} style={styles.body}>{w}</Text>
          ))}
        </View>
      )}
    </View>
  );
}

/** Why the worktree is not trusted (its own review), or which main folder this review is of; the files that differ. */
function CopyReviewHead({
  notice,
  target,
  files,
}: {
  notice: ReturnType<typeof folderTrustCopyNotice>;
  target: FolderTrustReviewTarget;
  files: ReturnType<typeof folderTrustReviewFiles>;
}) {
  return (
    <>
      {notice && target === 'self' && <Text style={styles.body} testID="folder-trust-copy-reason">{notice.text}</Text>}
      {notice && target === 'main' && (
        <Text style={styles.body} testID="folder-trust-main-path">
          {'Main folder: '}
          <Text style={styles.code}>{notice.mainPath}</Text>
        </Text>
      )}
      {files && <CopyFiles files={files} />}
    </>
  );
}

/** "stop trusting <main>", for the sentence under the trusted dialog. */
function folderTrustMainWords(entry: FolderTrustEntry, ownPath?: string): string {
  return `stop trusting ${folderTrustCopyUntrustLabels(entry, ownPath)?.main.replace(/^Stop trusting /, '') ?? 'its main folder'}`;
}

/** The dialog frame shared by the review and the Stop trusting dialogs. */
function TrustDialog({ visible, onClose, children }: { visible: boolean; onClose: () => void; children: React.ReactNode }) {
  const insets = useSafeAreaInsets();
  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <View
        style={[
          styles.backdrop,
          { paddingTop: 16 + insets.top, paddingBottom: 16 + insets.bottom, paddingLeft: 16 + insets.left, paddingRight: 16 + insets.right },
        ]}
      >
        <View style={styles.dialog} testID="folder-trust-dialog">
          {children}
        </View>
      </View>
    </Modal>
  );
}

export function FolderTrustBanner({ entry, pending = false, error = null, onTrust, onUntrust, acknowledged = false, onAcknowledge, openRequest = 0, trustChanged = false, onStripChange, notice = null, sessionId = null, folderPath }: FolderTrustBannerProps) {
  // What the owner is looking at: the state when Review was pressed. The dialog renders
  // from it, and Trust sends ITS digest, whatever newer state has arrived since.
  // `target` says whose review it is: this folder's, or its main folder's (from a worktree).
  const [review, setReview] = useState<{ entry: FolderTrustEntry; target: FolderTrustReviewTarget } | null>(null);
  // The read-only dialog's inventory is closed each time a dialog opens.
  const [detailsOpen, setDetailsOpen] = useState(false);
  const status = entry?.status;
  const applies = entry ? folderTrustAppliesFromText(entry.appliesFrom) : null;
  const copyTrusted = entry ? folderTrustCopyTrustedText(entry, folderPath) : null;
  const copyLabels = entry ? folderTrustCopyUntrustLabels(entry, folderPath) : null;

  // #9907: the Stop trusting dialog, opened from the status-row icon of a trusted folder.
  const [trustedOpen, setTrustedOpen] = useState(false);
  // A dialog belongs to one session: switching session closes it (set during render, so it never shows once).
  const [seenSession, setSeenSession] = useState(sessionId);
  if (seenSession !== sessionId) {
    setSeenSession(sessionId);
    setReview(null);
    setTrustedOpen(false);
    setDetailsOpen(false);
  }
  // #9907: the trust state flipped to trusted while this session was on screen (the owner just
  // trusted it): confirm it with the strip until dismissed.
  const [justTrusted, setJustTrusted] = useState(false);
  // #9906: set during render, not in an effect, so the flip from untrusted to trusted never
  // commits a frame with no strip. Such a frame reported null to the screen, which dropped
  // its notices bar for one render and so folded an expanded bar.
  const [seenStatus, setSeenStatus] = useState(status);
  if (seenStatus !== status) {
    setSeenStatus(status);
    setJustTrusted(status === 'trusted' && seenStatus === 'untrusted');
  }

  // Approving moves the state to trusted: the dialog has done its job.
  useEffect(() => {
    if (status !== 'untrusted') setReview(null);
    if (status !== 'trusted') setTrustedOpen(false);
  }, [status]);

  // The icon in the status row asks for the dialog by bumping `openRequest`.
  const lastOpenRequest = useRef(openRequest);
  useEffect(() => {
    if (openRequest === lastOpenRequest.current) return;
    lastOpenRequest.current = openRequest;
    if (entry && entry.status === 'untrusted' && entry.appliesFrom !== 'n/a') {
      setDetailsOpen(false);
      setReview({ entry, target: 'self' });
    } else if (entry && entry.status === 'trusted' && entry.appliesFrom !== 'n/a') {
      setTrustedOpen(true);
    }
  }, [openRequest, entry]);

  // #9906: which strip shows, reported to the screen so its notices bar counts exactly
  // what renders here (the dialogs are not strips and are not counted).
  const strip = folderTrustStrip({ entry, acknowledged, trustChanged, justTrusted });
  const onStripChangeRef = useRef(onStripChange);
  onStripChangeRef.current = onStripChange;
  useEffect(() => {
    onStripChangeRef.current?.(strip);
  }, [strip]);

  if (!entry || entry.appliesFrom === 'n/a') return null;

  if (status === 'trusted') {
    const showStrip = strip === 'trusted';
    return (
      <>
        {showStrip && (
          <View style={[styles.strip, styles.stripTrusted]} accessibilityRole="summary" testID="folder-trust-trusted">
            <View style={styles.stripRow}>
              <Text style={styles.stripText} testID={copyTrusted ? 'folder-trust-copy-trusted' : undefined}>{copyTrusted ?? 'Project settings for this folder are trusted.'}</Text>
              <TouchableOpacity
                style={styles.dismissButton}
                onPress={() => { setJustTrusted(false); onAcknowledge?.(); }}
                accessibilityRole="button"
                accessibilityLabel="Dismiss project settings notice"
                testID="folder-trust-dismiss"
              >
                <Text style={styles.stripButtonText}>{'\u2715'}</Text>
              </TouchableOpacity>
            </View>
            {applies && <Text style={styles.note} testID="folder-trust-applies">{applies}</Text>}
            {notice && !trustedOpen && <Text style={styles.note} testID="folder-trust-notice">{notice}</Text>}
            {error && !trustedOpen && <Text style={styles.error} accessibilityRole="alert" testID="folder-trust-error">{error}</Text>}
          </View>
        )}
        <TrustDialog visible={trustedOpen} onClose={() => setTrustedOpen(false)}>
          <Text style={styles.title} accessibilityRole="header">{copyTrusted ?? 'Project settings for this folder are trusted'}</Text>
          {copyTrusted && entry.copyOf && (
            <Text style={[styles.body, styles.code, styles.pathLine]} testID="folder-trust-copy-path">{entry.copyOf}</Text>
          )}
          {entry.summary && (
            <ScrollView style={styles.scroll} contentContainerStyle={styles.scrollContent} testID="folder-trust-summary-scroll">
              <SummaryList entry={entry} />
            </ScrollView>
          )}
          <View style={styles.footer}>
            <Text style={styles.body} testID="folder-trust-untrust-note">
              {copyLabels
                ? `Stop trusting this worktree, or ${folderTrustMainWords(entry, folderPath)}, to stop loading these MCP servers, hooks and other project settings.`
                : "Stop trusting to stop loading this folder's MCP servers, hooks and other project settings."}
            </Text>
            {applies && <Text style={styles.note} testID="folder-trust-applies">{applies}</Text>}
            {notice && <Text style={styles.note} testID="folder-trust-notice">{notice}</Text>}
            {error && <Text style={styles.error} accessibilityRole="alert" testID="folder-trust-error">{error}</Text>}
            <View style={[styles.buttons, folderTrustStackActions(copyLabels ? ['Cancel', copyLabels.worktree, copyLabels.main] : ['Cancel', 'Stop trusting']) && styles.buttonsStacked]}>
              <TouchableOpacity
                style={styles.secondaryButton}
                onPress={() => setTrustedOpen(false)}
                accessibilityRole="button"
                accessibilityLabel="Cancel"
                testID="folder-trust-cancel"
              >
                <Text style={styles.secondaryButtonText}>Cancel</Text>
              </TouchableOpacity>
              {copyLabels ? (
                <>
                  <TouchableOpacity
                    style={[styles.destructiveButton, pending && styles.buttonDisabled]}
                    onPress={() => onUntrust('copy')}
                    disabled={pending}
                    accessibilityRole="button"
                    accessibilityLabel="Stop trusting this worktree's project settings"
                    accessibilityState={{ disabled: pending }}
                    testID="folder-trust-untrust-copy"
                  >
                    <Text style={styles.destructiveButtonText}>{copyLabels.worktree}</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={[styles.destructiveButton, pending && styles.buttonDisabled]}
                    onPress={() => onUntrust('main')}
                    disabled={pending}
                    accessibilityRole="button"
                    accessibilityLabel={copyLabels.mainAria}
                    accessibilityState={{ disabled: pending }}
                    testID="folder-trust-untrust-main"
                  >
                    <Text style={styles.destructiveButtonText}>{copyLabels.main}</Text>
                  </TouchableOpacity>
                </>
              ) : (
                <TouchableOpacity
                  style={[styles.destructiveButton, pending && styles.buttonDisabled]}
                  onPress={() => onUntrust()}
                  disabled={pending}
                  accessibilityRole="button"
                  accessibilityLabel="Stop trusting this folder's project settings"
                  accessibilityState={{ disabled: pending }}
                  testID="folder-trust-untrust"
                >
                  <Text style={styles.destructiveButtonText}>Stop trusting</Text>
                </TouchableOpacity>
              )}
            </View>
          </View>
        </TrustDialog>
      </>
    );
  }

  if (status !== 'untrusted') return null;

  // The owner approves what they reviewed: needs the summary and its digest, and a
  // folder that could be reviewed completely.
  const target = review?.target ?? 'self';
  // Main's review exists only while the daemon still offers it: when it is gone nothing of the worktree's
  // stands in for it, and the dialog says so with only a close button.
  const reviewView = review ? folderTrustReviewEntry(review.entry, target) : null;
  const mainGone = review !== null && reviewView === null;
  const shown = reviewView ?? entry;
  const canTrust = canTrustFolderSnapshot(shown);
  const readOnlyReason = folderTrustReadOnlyReason(shown);
  const blocking = shown.summary ? folderTrustSplitWarnings(shown.summary).blocking : [];
  // The strip's own button must not promise a review-to-trust the dialog cannot give.
  const copyNotice = folderTrustCopyNotice(entry, folderPath);
  const reviewable = canTrustFolderSnapshot(entry) || copyNotice?.mainAction != null;
  // The digest AND the copy digest (the main folder's pair in its own review) must be the ones
  // on screen: a change in either blocks the approval until the new review is seen.
  const changed = review !== null && folderTrustReviewChanged(review.entry, target, entry);
  const shownApplies = canTrust ? folderTrustAppliesFromText(shown.appliesFrom) : null;
  const text = review && !mainGone ? folderTrustReviewText(review.entry, target, folderPath) : null;
  const reviewFiles = review && !mainGone ? folderTrustReviewFiles(review.entry, target, folderPath) : null;
  const coverage = review && canTrust ? folderTrustCopyCoverage(shown, target) : null;
  const reviewStacked = folderTrustStackActions(['Cancel', ...(target === 'self' && copyNotice?.mainAction ? [copyNotice.mainAction.label] : []), ...(canTrust && text ? [text.confirmLabel] : [])]);
  const approve = () => {
    if (!review) return;
    const approval = folderTrustApprovalOf(review.entry, target);
    if (!approval) return;
    const { digest, options } = approval;
    if (Object.keys(options).length > 0) onTrust(digest, options);
    else onTrust(digest);
  };

  return (
    <>
      {strip === 'untrusted' && (
      <View style={[styles.strip, styles.stripUntrusted]} accessibilityRole="summary" testID="folder-trust-banner">
        <View style={styles.stripRow}>
          <Text style={styles.stripText} testID={copyNotice ? 'folder-trust-copy-notice' : undefined}>{copyNotice?.text ?? "This folder's project settings are not loaded."}</Text>
          <TouchableOpacity
            style={styles.stripButton}
            onPress={() => { setDetailsOpen(false); setReview({ entry, target: 'self' }); }}
            accessibilityRole="button"
            accessibilityLabel={reviewable ? "Review this folder's project settings" : "See why this folder's project settings cannot be trusted from here"}
            testID={reviewable ? 'folder-trust-review' : 'folder-trust-see-why'}
          >
            <Text style={styles.stripButtonText}>{reviewable ? 'Review' : 'See why'}</Text>
          </TouchableOpacity>
          {onAcknowledge && (
            <TouchableOpacity
              style={styles.dismissButton}
              onPress={onAcknowledge}
              accessibilityRole="button"
              accessibilityLabel="Dismiss project settings notice"
              testID="folder-trust-dismiss"
            >
              <Text style={styles.stripButtonText}>{'\u2715'}</Text>
            </TouchableOpacity>
          )}
        </View>
        {entry.launchedWithProject === true && (
          <Text style={styles.note} testID="folder-trust-still-loaded">
            Project settings stay loaded in this running session until it restarts.
          </Text>
        )}
        {notice && <Text style={styles.note} testID="folder-trust-notice">{notice}</Text>}
      </View>
      )}
      <TrustDialog visible={review !== null} onClose={() => setReview(null)}>
        {mainGone && review ? (
          <>
            <Text style={styles.title} accessibilityRole="header">The main folder can't be reviewed from here</Text>
            <View style={styles.footer}>
              <Text style={styles.body} accessibilityRole="alert" testID="folder-trust-main-gone">{folderTrustMainGoneText(review.entry.copyOf ? review.entry : entry, folderPath)}</Text>
              <View style={styles.buttons}>
                <TouchableOpacity
                  style={styles.secondaryButton}
                  onPress={() => setReview(null)}
                  accessibilityRole="button"
                  accessibilityLabel="Close"
                  testID="folder-trust-cancel"
                >
                  <Text style={styles.secondaryButtonText}>Close</Text>
                </TouchableOpacity>
              </View>
            </View>
          </>
        ) : (
        <>
        <Text style={styles.title} accessibilityRole="header">
          {canTrust && text ? text.title : "Project settings can't be trusted from here"}
        </Text>
        {changed && (
          <View style={styles.changed} accessibilityRole="alert" testID="folder-trust-changed">
            <Text style={styles.body}>This folder changed since you opened it. Review again.</Text>
            <TouchableOpacity
              style={styles.secondaryButton}
              onPress={() => { setDetailsOpen(false); setReview({ entry, target }); }}
              accessibilityRole="button"
              accessibilityLabel="Reload the folder's project settings"
              testID="folder-trust-reload"
            >
              <Text style={styles.secondaryButtonText}>Reload</Text>
            </TouchableOpacity>
          </View>
        )}
        {/* The summary can be long (absolute paths, many servers and hooks). It scrolls
            on its own so the warning, the error and the buttons below stay on screen. */}
        {canTrust ? (
          <ScrollView style={styles.scroll} contentContainerStyle={styles.scrollContent} testID="folder-trust-summary-scroll">
            {review && <CopyReviewHead notice={copyNotice} target={target} files={reviewFiles} />}
            {coverage && <CopyCoverage coverage={coverage} />}
            <SummaryList entry={shown} />
          </ScrollView>
        ) : (
          // Read-only: the reason leads, the inventory sits in a collapsed section below it.
          <ScrollView style={styles.scroll} contentContainerStyle={styles.scrollContent} testID="folder-trust-readonly-scroll">
            {review && <CopyReviewHead notice={copyNotice} target={target} files={reviewFiles} />}
            {readOnlyReason === 'incomplete' && (
              <View testID="folder-trust-incomplete">
                <Text style={[styles.body, styles.strong]}>
                  This folder could not be reviewed completely, so it cannot be trusted.
                </Text>
                {blocking.map((w, i) => (
                  <Text key={i} style={styles.body} testID="folder-trust-blocking">{`\u2022 ${w}`}</Text>
                ))}
                {folderTrustTooLargeOnly(blocking) ? (
                  <Text style={styles.body} testID="folder-trust-too-large">
                    This folder holds too much to review, for example a folder that contains many projects.
                    Start a session in a single project folder instead: a smaller folder can usually be reviewed and trusted.
                    This session keeps running without this folder's project settings.
                  </Text>
                ) : (
                  <Text style={styles.body} testID="folder-trust-fix-next">
                    Fix what is listed, then switch to another session and back after a few seconds: the folder is checked again then.
                    If it cannot be fixed, there is nothing to do here, and its project settings stay not loaded.
                  </Text>
                )}
              </View>
            )}
            {readOnlyReason === 'owner_only' && (
              <Text style={styles.body} testID="folder-trust-owner-only">
                This connection is limited to one session, so it cannot review or trust the folder.
                Open this session in your own Chroxy dashboard or desktop app to review and trust it.
              </Text>
            )}
            {shown.summary && (
              <>
                <TouchableOpacity
                  style={styles.detailsToggle}
                  onPress={() => setDetailsOpen((open) => !open)}
                  accessibilityRole="button"
                  accessibilityLabel="What was found"
                  accessibilityState={{ expanded: detailsOpen }}
                  testID="folder-trust-details-toggle"
                >
                  <Text style={styles.secondaryButtonText}>{detailsOpen ? '\u25BE What was found' : '\u25B8 What was found'}</Text>
                </TouchableOpacity>
                {detailsOpen && (
                  <View testID="folder-trust-details-body">
                    <SummaryList entry={shown} />
                  </View>
                )}
              </>
            )}
          </ScrollView>
        )}
        <View style={styles.footer}>
          {canTrust && !changed && (
            <Text style={styles.warning} testID="folder-trust-warning">
              {text?.warning}
            </Text>
          )}
          {!canTrust && (
            <Text style={styles.body} testID="folder-trust-readonly">
              This folder's settings cannot be trusted from here.
            </Text>
          )}
          {shownApplies && <Text style={styles.note} testID="folder-trust-applies">{shownApplies}</Text>}
          {notice && <Text style={styles.note} testID="folder-trust-notice-dialog">{notice}</Text>}
          {error && <Text style={styles.error} accessibilityRole="alert" testID="folder-trust-error">{error}</Text>}
          <View style={[styles.buttons, reviewStacked && styles.buttonsStacked]}>
            <TouchableOpacity
              style={styles.secondaryButton}
              onPress={() => setReview(null)}
              accessibilityRole="button"
              accessibilityLabel="Cancel"
              testID="folder-trust-cancel"
            >
              <Text style={styles.secondaryButtonText}>Cancel</Text>
            </TouchableOpacity>
            {target === 'self' && copyNotice?.mainAction && (
              <TouchableOpacity
                style={styles.secondaryButton}
                onPress={() => { setDetailsOpen(false); setReview({ entry, target: 'main' }); }}
                accessibilityRole="button"
                accessibilityLabel={`${copyNotice.mainAction.label}, main folder ${copyNotice.mainPath}`}
                testID="folder-trust-review-main"
              >
                <Text style={styles.secondaryButtonText}>{copyNotice.mainAction.label}</Text>
              </TouchableOpacity>
            )}
            {canTrust && (
              <TouchableOpacity
                style={[styles.primaryButton, (pending || changed) && styles.buttonDisabled]}
                onPress={approve}
                disabled={pending || changed}
                accessibilityRole="button"
                accessibilityLabel={text?.confirmLabel}
                accessibilityState={{ disabled: pending || changed }}
                testID="folder-trust-confirm"
              >
                <Text style={styles.primaryButtonText}>{text?.confirmLabel}</Text>
              </TouchableOpacity>
            )}
          </View>
        </View>
        </>
        )}
      </TrustDialog>
    </>
  );
}

const styles = StyleSheet.create({
  dismissButton: { minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' },
  strip: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderBottomWidth: 1,
  },
  stripUntrusted: {
    backgroundColor: COLORS.accentOrangeSubtle,
    borderBottomColor: COLORS.accentOrangeBorder,
  },
  stripTrusted: {
    backgroundColor: COLORS.accentGreenLight,
    borderBottomColor: COLORS.accentGreenBorder,
  },
  stripRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  stripText: {
    flex: 1,
    color: COLORS.textPrimary,
    fontSize: 13,
  },
  stripButton: {
    minHeight: 48,
    minWidth: 48,
    paddingHorizontal: 12,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: COLORS.borderSubtle,
    alignItems: 'center',
    justifyContent: 'center',
  },
  stripButtonText: {
    color: COLORS.textPrimary,
    fontSize: 13,
    fontWeight: '600',
  },
  pathLine: {
    paddingHorizontal: 12,
    paddingTop: 8,
  },
  note: {
    color: COLORS.textMuted,
    fontSize: 12,
    paddingBottom: 4,
  },
  error: {
    color: COLORS.textError,
    fontSize: 13,
    paddingVertical: 4,
  },
  backdrop: {
    flex: 1,
    // The app's base background at 80% alpha: dims the screen behind the dialog.
    backgroundColor: `${COLORS.backgroundPrimary}cc`,
    justifyContent: 'center',
    alignItems: 'center',
  },
  dialog: {
    backgroundColor: COLORS.backgroundSecondary,
    borderRadius: 12,
    width: '100%',
    maxWidth: 600,
    maxHeight: '100%',
    borderWidth: 1,
    borderColor: COLORS.backgroundCard,
    overflow: 'hidden',
  },
  title: {
    color: COLORS.textPrimary,
    fontSize: 16,
    fontWeight: '700',
    padding: 12,
    borderBottomWidth: 1,
    borderBottomColor: COLORS.backgroundCard,
  },
  changed: {
    padding: 12,
    gap: 8,
    backgroundColor: COLORS.accentOrangeSubtle,
  },
  scroll: {
    flexGrow: 0,
    flexShrink: 1,
  },
  scrollContent: {
    padding: 12,
  },
  section: {
    marginTop: 8,
  },
  heading: {
    color: COLORS.textPrimary,
    fontSize: 13,
    fontWeight: '700',
    marginBottom: 2,
  },
  body: {
    color: COLORS.textSecondary,
    fontSize: 13,
    marginBottom: 4,
  },
  strong: {
    color: COLORS.textPrimary,
    fontWeight: '600',
  },
  code: {
    fontFamily: MONO,
    fontSize: 12,
    color: COLORS.textCodeBlock,
  },
  footer: {
    padding: 12,
    gap: 4,
    borderTopWidth: 1,
    borderTopColor: COLORS.backgroundCard,
  },
  warning: {
    color: COLORS.accentOrange,
    fontSize: 13,
    fontWeight: '600',
  },
  buttons: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 8,
    paddingTop: 4,
  },
  // Three actions, or a long label, do not fit one row on a phone: one full-width button per line.
  buttonsStacked: {
    flexDirection: 'column',
    alignItems: 'stretch',
  },
  primaryButton: {
    minHeight: 48,
    minWidth: 48,
    paddingHorizontal: 16,
    borderRadius: 8,
    backgroundColor: COLORS.accentBlue,
    alignItems: 'center',
    justifyContent: 'center',
  },
  primaryButtonText: {
    color: COLORS.textPrimary,
    fontSize: 14,
    fontWeight: '600',
  },
  secondaryButton: {
    minHeight: 48,
    minWidth: 48,
    paddingHorizontal: 16,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: COLORS.borderSubtle,
    alignItems: 'center',
    justifyContent: 'center',
  },
  destructiveButton: {
    minHeight: 48,
    minWidth: 48,
    paddingHorizontal: 16,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: COLORS.accentRed,
    alignItems: 'center',
    justifyContent: 'center',
  },
  destructiveButtonText: {
    color: COLORS.accentRed,
    fontSize: 14,
    fontWeight: '600',
  },
  secondaryButtonText: {
    color: COLORS.textPrimary,
    fontSize: 14,
  },
  detailsToggle: {
    minHeight: 48,
    minWidth: 48,
    justifyContent: 'center',
    paddingVertical: 4,
  },
  buttonDisabled: {
    opacity: 0.5,
  },
});
