/**
 * "Outside Chroxy" section (#9529) — a READ-ONLY list of Claude Code / Codex
 * sessions running outside Chroxy (fed by chroxy-hooks over /api/events), so the
 * owner can see from the phone when one is waiting on them.
 *
 * Rows are deliberately non-interactive: there is no tap, send or approve path
 * to an outside session. The survey is pull-only, so {@link useOutsideSessionsPolling}
 * re-requests it every {@link OUTSIDE_SESSIONS_POLL_MS} while the screen is
 * focused and the socket is connected.
 */
import React, { useEffect } from 'react';
import { View, Text, StyleSheet } from 'react-native';
import type { ServerExternalSessionsSnapshotMessage, ExternalSessionEntry } from '@chroxy/protocol';
import { COLORS } from '../constants/colors';

/** Same cadence as the dashboard's Control Room (EXTERNAL_SESSIONS_POLL_MS). */
export const OUTSIDE_SESSIONS_POLL_MS = 15_000;

export const OUTSIDE_EMPTY_TEXT =
  'No outside sessions. Install chroxy-hooks to see Claude Code and Codex sessions here.';
export const OUTSIDE_ERROR_TEXT = "This device's pairing can't see host-wide sessions";

export function sourceLabel(source: string): string {
  if (source === 'claude-hooks') return 'Claude Code';
  if (source === 'codex-hooks') return 'Codex';
  return source;
}

export function statusLabel(status: ExternalSessionEntry['status']): string {
  if (status === 'waiting') return 'Waiting for approval';
  if (status === 'running') return 'Working';
  return 'Idle';
}

export function formatRelativeTime(ts: number, now: number): string {
  const secs = Math.max(0, Math.floor((now - ts) / 1000));
  if (secs < 60) return 'just now';
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

/**
 * Request the survey on activation and then every 15 s while `active`. One
 * interval per active period (cleared on blur/disconnect/unmount, never
 * stacked). `request` returns false when nothing was sent (socket not open).
 */
export function useOutsideSessionsPolling(active: boolean, request: () => boolean): void {
  useEffect(() => {
    if (!active) return undefined;
    request();
    const timer = setInterval(() => { request(); }, OUTSIDE_SESSIONS_POLL_MS);
    return () => clearInterval(timer);
  }, [active, request]);
}

export interface OutsideSessionsSectionProps {
  snapshot: ServerExternalSessionsSnapshotMessage | null;
  /** Injected clock (epoch ms) for deterministic relative times. */
  now: number;
}

export function OutsideSessionsSection({ snapshot, now }: OutsideSessionsSectionProps): React.ReactElement | null {
  // No reply yet (or an old server that never answers): show nothing.
  if (!snapshot) return null;

  let body: React.ReactElement;
  if (snapshot.error) {
    body = <Text style={styles.note} testID="outside-sessions-error">{OUTSIDE_ERROR_TEXT}</Text>;
  } else if (snapshot.sessions.length === 0) {
    body = <Text style={styles.note} testID="outside-sessions-empty">{OUTSIDE_EMPTY_TEXT}</Text>;
  } else {
    body = (
      <>
        {snapshot.sessions.map((s) => {
          const waiting = s.status === 'waiting';
          return (
            <View
              key={`${s.source}:${s.sessionId}`}
              style={[styles.row, waiting && styles.rowWaiting]}
              testID={`outside-session-${s.sessionId}`}
              accessible
              accessibilityLabel={`${s.name}, ${sourceLabel(s.source)}, ${statusLabel(s.status)}`}
            >
              <View style={styles.rowMain}>
                <Text style={styles.name} numberOfLines={1}>{s.name}</Text>
                <Text style={styles.meta} numberOfLines={1} testID={`outside-session-meta-${s.sessionId}`}>
                  {sourceLabel(s.source)}
                  {s.subagents > 0 ? ` · ${s.subagents} subagent${s.subagents === 1 ? '' : 's'}` : ''}
                  {` · ${formatRelativeTime(s.lastActivityTs, now)}`}
                </Text>
              </View>
              <Text
                style={[styles.status, waiting ? styles.statusWaiting : s.status === 'running' ? styles.statusRunning : styles.statusIdle]}
                testID={`outside-session-status-${s.sessionId}`}
              >
                {waiting ? '! ' : ''}{statusLabel(s.status)}
              </Text>
            </View>
          );
        })}
      </>
    );
  }

  return (
    <View style={styles.section} testID="outside-sessions">
      <Text style={styles.title} accessibilityRole="header">Outside Chroxy</Text>
      {body}
    </View>
  );
}

const styles = StyleSheet.create({
  section: {
    backgroundColor: COLORS.backgroundSecondary,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: COLORS.borderPrimary,
    padding: 12,
    marginBottom: 12,
  },
  title: { color: COLORS.textPrimary, fontSize: 15, fontWeight: '600', marginBottom: 6 },
  note: { color: COLORS.textSecondary, fontSize: 13, paddingVertical: 8 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 48,
    paddingVertical: 8,
    paddingHorizontal: 4,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: COLORS.borderPrimary,
  },
  rowWaiting: { borderLeftWidth: 3, borderLeftColor: COLORS.accentOrange },
  rowMain: { flex: 1, marginRight: 12 },
  name: { color: COLORS.textPrimary, fontSize: 14 },
  meta: { color: COLORS.textSecondary, fontSize: 12, marginTop: 2 },
  status: { fontSize: 13, fontWeight: '600' },
  statusWaiting: { color: COLORS.accentOrange, fontWeight: '700' },
  statusRunning: { color: COLORS.accentGreen },
  statusIdle: { color: COLORS.textSecondary },
});
