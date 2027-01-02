import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  ScrollView,
  Modal,
  StyleSheet,
  Alert,
  Platform,
  AccessibilityInfo,
  Animated,
  type AlertButton,
} from 'react-native';
import { useShallow } from 'zustand/react/shallow';
import { bumpRenderCount, createNeedsYouSelector, formatCostOverview, isEarlierHistoryNote, isTurnOutcomeMarker, subscribeReplayWindows } from '@chroxy/store-core';
import { SESSION_NAME_MAX_LENGTH } from '@chroxy/protocol';
import { useConnectionStore } from '../store/connection';
import type { ConnectionState, SessionHealth, SessionState, SessionNotification } from '../store/types';
import { Icon, type IconName } from './Icon';
import { COLORS } from '../constants/colors';
import { isSessionBusy } from '../utils/sessionBusy';
import { sessionDeleteWarning } from '../utils/sessionDeleteWarning';
import { countLivePermissionPrompts } from '../utils/pendingPermissions';

// -- Status classification --

export type SessionStatus = 'crashed' | 'permission' | 'attention' | 'agents' | 'busy' | 'idle';

interface StatusInput {
  health: SessionHealth;
  isBusy: boolean;
  isIdle: boolean;
  activeAgentCount: number;
  isPlanPending: boolean;
  hasPendingPermission?: boolean;
  hasNotification: boolean;
}

/** Classify session into a single status for display. Priority order matters. */
export function getSessionStatus(input: StatusInput): SessionStatus {
  if (input.health === 'crashed') return 'crashed';
  if (input.isPlanPending || input.hasPendingPermission) return 'permission';
  if (input.hasNotification) return 'attention';
  if (input.activeAgentCount > 0) return 'agents';
  if (input.isBusy) return 'busy';
  return 'idle';
}

/** Get color pair for a session status */
export function getStatusColor(status: SessionStatus): { fg: string; bg: string } {
  switch (status) {
    case 'crashed':
      return { fg: COLORS.accentRed, bg: COLORS.accentRedSubtle };
    case 'permission':
      return { fg: COLORS.accentOrange, bg: COLORS.accentOrangeSubtle };
    case 'attention':
      return { fg: COLORS.accentOrange, bg: COLORS.accentOrangeSubtle };
    case 'agents':
      return { fg: COLORS.accentPurple, bg: COLORS.accentPurpleSubtle };
    case 'busy':
      return { fg: COLORS.accentBlue, bg: COLORS.accentBlueSubtle };
    case 'idle':
      return { fg: COLORS.accentGreen, bg: COLORS.accentGreenLight };
  }
}

const STATUS_LABELS: Record<SessionStatus, string> = {
  crashed: 'Crashed',
  permission: 'Needs Approval',
  attention: 'Needs Attention',
  agents: 'Agents Running',
  busy: 'Working',
  idle: 'Idle',
};

const STATUS_ICONS: Record<SessionStatus, IconName> = {
  crashed: 'alertCircle',
  permission: 'alertCircle',
  attention: 'alertCircle',
  agents: 'bullet',
  busy: 'bullet',
  idle: 'checkCircle',
};

/** Priority order for sorting sessions — lower number = higher priority */
const STATUS_PRIORITY: Record<SessionStatus, number> = {
  permission: 0, attention: 1, crashed: 2, agents: 3, busy: 4, idle: 5,
};

/** Live status of one session. The sort and the card both read it from here. */
function liveStatus(
  session: { isBusy: boolean },
  state: SessionState | undefined,
  hasNotification: boolean,
): SessionStatus {
  return getSessionStatus({
    health: state?.health ?? 'healthy',
    isBusy: isSessionBusy(session, state),
    isIdle: state?.isIdle ?? true,
    activeAgentCount: state?.activeAgents?.length ?? 0,
    isPlanPending: state?.isPlanPending ?? false,
    hasPendingPermission: countLivePermissionPrompts(state?.messages) > 0,
    hasNotification,
  });
}

// -- Stable order (#9926) --

export interface OverviewSortKey {
  sessionId: string;
  /** STATUS_PRIORITY of the session's live status. */
  rank: number;
  createdAt: number;
}

/**
 * The overview's sort rule: sessions that need the user first (by status
 * priority), then the active session, then newest first. Exported for tests.
 */
export function sortOverviewKeys(keys: readonly OverviewSortKey[], activeSessionId: string | null): string[] {
  return [...keys]
    .sort((a, b) => {
      if (a.rank !== b.rank) return a.rank - b.rank;
      if (a.sessionId === activeSessionId) return -1;
      if (b.sessionId === activeSessionId) return 1;
      return b.createdAt - a.createdAt;
    })
    .map((k) => k.sessionId);
}

/**
 * #9926 — the order shown while the overview is open. Sorting on every render
 * moved cards under the user's finger each time a background session went busy
 * or idle. The order is now taken once, when the overview opens (it mounts on
 * open), and a status change only updates the card in place. A removed session
 * drops out. Sessions that appear while it is open are sorted among themselves
 * and go after the ones already shown, so no card the user is looking at moves.
 * Returns `previous` itself when nothing was added or removed. Exported for tests.
 */
export function mergeStableOrder(
  previous: readonly string[],
  keys: readonly OverviewSortKey[],
  activeSessionId: string | null,
): readonly string[] {
  const present = new Set(keys.map((k) => k.sessionId));
  const kept = previous.filter((id) => present.has(id));
  const keptSet = new Set(kept);
  const added = keys.filter((k) => !keptSet.has(k.sessionId));
  if (added.length === 0) return kept.length === previous.length ? previous : kept;
  return [...kept, ...sortOverviewKeys(added, activeSessionId)];
}

/**
 * #9926 — per session `[id, rank, createdAt]`, flattened to primitives so the
 * list's shallow compare ignores everything else in the store (stream deltas,
 * previews, costs). The list re-renders only when a session is added or
 * removed or a status rank changes.
 */
function selectSortTuples(s: ConnectionState): Array<string | number> {
  const notified = new Set(s.sessionNotifications.map((n) => n.sessionId));
  const out: Array<string | number> = [];
  for (const x of s.sessions) {
    out.push(x.sessionId, STATUS_PRIORITY[liveStatus(x, s.sessionStates[x.sessionId], notified.has(x.sessionId))], x.createdAt);
  }
  return out;
}

function toSortKeys(tuples: ReadonlyArray<string | number>): OverviewSortKey[] {
  const keys: OverviewSortKey[] = [];
  for (let i = 0; i + 2 < tuples.length; i += 3) {
    keys.push({ sessionId: tuples[i] as string, rank: tuples[i + 1] as number, createdAt: tuples[i + 2] as number });
  }
  return keys;
}

// -- Elapsed time formatter --

function formatTimeAgo(timestamp: number): string {
  const seconds = Math.floor((Date.now() - timestamp) / 1000);
  if (seconds < 60) return 'just now';
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

/** #9926 — the 5 s tick re-renders this label only, not the list or the card. */
// One timer for every card: labels subscribe, the timer runs while any is mounted.
const timeAgoListeners = new Set<() => void>();
let timeAgoTimer: ReturnType<typeof setInterval> | null = null;
function subscribeTimeAgo(listener: () => void): () => void {
  timeAgoListeners.add(listener);
  if (timeAgoTimer === null) {
    timeAgoTimer = setInterval(() => {
      for (const l of [...timeAgoListeners]) l();
    }, 5000);
  }
  return () => {
    timeAgoListeners.delete(listener);
    if (timeAgoListeners.size === 0 && timeAgoTimer !== null) {
      clearInterval(timeAgoTimer);
      timeAgoTimer = null;
    }
  };
}

function TimeAgo({ timestamp }: { timestamp: number }) {
  const [, setTick] = useState(0);
  useEffect(() => subscribeTimeAgo(() => setTick((t) => t + 1)), []);
  return <Text style={styles.timeText}>{formatTimeAgo(timestamp)}</Text>;
}

// -- Session Card --

/**
 * The message the card previews: the last one that is not a turn-outcome chip
 * (#8461) or an earlier-history note (#9541: "Taken over in Chroxy. New turns follow."
 * would otherwise be the preview of a taken-over conversation until its first turn). "Reply cut off" / "Stopped" describe HOW the reply ended, so showing
 * one in place of the reply hid the only text worth previewing; the card skips
 * it and shows the reply itself (or, for a refusal with no text, the user's last
 * input). Exported for tests.
 */
export function lastPreviewMessage<T extends Parameters<typeof isTurnOutcomeMarker>[0] & Parameters<typeof isEarlierHistoryNote>[0]>(
  messages: readonly T[] | undefined,
): T | null {
  if (!messages) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (!isTurnOutcomeMarker(m) && !isEarlierHistoryNote(m)) return m;
  }
  return null;
}

/** The newest notification for a session (what the card shows). */
function lastNotificationFor(notifications: readonly SessionNotification[], sessionId: string): SessionNotification | undefined {
  for (let i = notifications.length - 1; i >= 0; i--) {
    if (notifications[i]!.sessionId === sessionId) return notifications[i];
  }
  return undefined;
}

/** Everything one card shows, as primitives so a shallow compare can skip it. */
interface CardView {
  exists: boolean;
  name: string;
  model: string | null;
  createdAt: number;
  starting: boolean;
  isActive: boolean;
  status: SessionStatus;
  agentCount: number;
  agentSummary: string;
  notificationMessage: string | null;
  preview: string | null;
  sessionCost: number | null;
  gitBranch: string | null;
}

const MISSING_CARD: CardView = {
  exists: false, name: '', model: null, createdAt: 0, starting: false, isActive: false, status: 'idle',
  agentCount: 0, agentSummary: '', notificationMessage: null, preview: null, sessionCost: null, gitBranch: null,
};

/**
 * #9926 — one card's view of the store. A stream delta changes the streamed
 * message, so it re-renders this card only while the first 120 characters of
 * its preview are still growing, and never another session's card.
 */
function selectCardView(s: ConnectionState, sessionId: string): CardView {
  const session = s.sessions.find((x) => x.sessionId === sessionId);
  if (!session) return MISSING_CARD;
  const state = s.sessionStates[sessionId];
  const notification = lastNotificationFor(s.sessionNotifications, sessionId);
  const agents = state?.activeAgents ?? [];
  const lastMessage = lastPreviewMessage(state?.messages);
  return {
    exists: true,
    name: session.name,
    model: session.model ?? null,
    createdAt: session.createdAt,
    starting: session.starting === true,
    isActive: s.activeSessionId === sessionId,
    status: liveStatus(session, state, notification !== undefined),
    agentCount: agents.length,
    agentSummary: agents.map((a) => a.description).join(', '),
    notificationMessage: notification ? notification.message : null,
    preview: lastMessage
      ? `${lastMessage.type === 'user_input' ? (lastMessage.notSent !== undefined ? 'You (not sent): ' : 'You: ') : ''}${lastMessage.content?.slice(0, 120) || ''}`
      : null,
    sessionCost: state?.sessionCost ?? null,
    gitBranch: state?.sessionContext?.gitBranch || null,
  };
}

interface SessionCardProps {
  sessionId: string;
  onSelect: (sessionId: string) => void;
  onLongPressSession: (sessionId: string, name: string) => void;
}

const SessionCard = React.memo(function SessionCard({ sessionId, onSelect, onLongPressSession }: SessionCardProps) {
  if (__DEV__) bumpRenderCount(`SessionCard:${sessionId}`);
  const view = useConnectionStore(useShallow((s: ConnectionState) => selectCardView(s, sessionId)));
  const { status, isActive } = view;
  const colors = getStatusColor(status);

  // Pulsing animation for attention/permission states
  const pulseAnim = useRef(new Animated.Value(1)).current;
  useEffect(() => {
    if (status === 'permission' || status === 'attention') {
      const animation = Animated.loop(
        Animated.sequence([
          Animated.timing(pulseAnim, { toValue: 0.6, duration: 800, useNativeDriver: true }),
          Animated.timing(pulseAnim, { toValue: 1, duration: 800, useNativeDriver: true }),
        ]),
      );
      animation.start();
      return () => animation.stop();
    }
    pulseAnim.setValue(1);
  }, [status, pulseAnim]);

  if (!view.exists) return null;

  return (
    <TouchableOpacity
      style={[styles.card, isActive && styles.cardActive, view.starting && styles.cardStarting]}
      // #8875 — a starting session is listed but not openable yet, so the press
      // is dropped (and the overview stays open). Not `disabled`: that would
      // also drop the long-press, which is how a stuck session is closed.
      onPress={view.starting ? undefined : () => onSelect(sessionId)}
      onLongPress={() => onLongPressSession(sessionId, view.name)}
      activeOpacity={0.7}
      accessibilityRole="button"
      accessibilityLabel={`Session ${view.name}, ${STATUS_LABELS[status]}${isActive ? ', active' : ''}${view.starting ? ', starting' : ''}`}
      accessibilityState={{ disabled: view.starting }}
    >
      {/* Header: name + status badge */}
      <View style={styles.cardHeader}>
        <Text style={[styles.cardName, isActive && styles.cardNameActive]} numberOfLines={1}>
          {view.name}
        </Text>
        <Animated.View
          style={[
            styles.statusBadge,
            { backgroundColor: colors.bg },
            (status === 'permission' || status === 'attention') ? { opacity: pulseAnim } : undefined,
          ]}
        >
          <Icon name={STATUS_ICONS[status]} size={10} color={colors.fg} />
          <Text style={[styles.statusText, { color: colors.fg }]}>{STATUS_LABELS[status]}</Text>
        </Animated.View>
      </View>

      {/* Active agents */}
      {view.agentCount > 0 && (
        <View style={styles.agentRow}>
          <Icon name="bullet" size={8} color={COLORS.accentPurple} />
          <Text style={styles.agentText} numberOfLines={1}>
            {view.agentCount} agent{view.agentCount > 1 ? 's' : ''}: {view.agentSummary}
          </Text>
        </View>
      )}

      {/* Notification message */}
      {view.notificationMessage !== null && (
        <Text style={styles.notificationText} numberOfLines={1}>
          {view.notificationMessage}
        </Text>
      )}

      {/* Last message preview */}
      {view.preview !== null && view.notificationMessage === null && (
        <Text style={styles.previewText} numberOfLines={2}>
          {view.preview}
        </Text>
      )}

      {/* Footer: model, cost, git, time */}
      <View style={styles.cardFooter}>
        {view.model && (
          <Text style={styles.metaText} numberOfLines={1}>
            {view.model}
          </Text>
        )}
        {view.sessionCost != null && view.sessionCost > 0 && (
          <Text style={styles.costText}>
            {formatCostOverview(view.sessionCost)}
          </Text>
        )}
        {view.gitBranch && (
          <Text style={styles.gitText} numberOfLines={1}>
            {view.gitBranch}
          </Text>
        )}
        <TimeAgo timestamp={view.createdAt} />
      </View>
    </TouchableOpacity>
  );
});

// -- Session Overview Panel --

interface SessionOverviewProps {
  onClose: () => void;
  /** #9908 — tab-row actions that move here on a phone (follow mode, new shell). */
  actions?: React.ReactNode;
}

export function SessionOverview({ onClose, actions }: SessionOverviewProps) {
  if (__DEV__) bumpRenderCount('SessionOverview');
  // #9926 — the list reads only the sort inputs; each card reads its own session.
  const sortTuples = useConnectionStore(useShallow(selectSortTuples));
  const activeSessionId = useConnectionStore((s) => s.activeSessionId);
  const switchSession = useConnectionStore((s) => s.switchSession);
  const destroySession = useConnectionStore((s) => s.destroySession);
  const renameSession = useConnectionStore((s) => s.renameSession);
  const totalCost = useConnectionStore((s) => s.totalCost);
  const costBudget = useConnectionStore((s) => s.costBudget);

  const [renameTarget, setRenameTarget] = useState<{ sessionId: string; name: string } | null>(null);
  const [renameText, setRenameText] = useState('');

  const keys = useMemo(() => toSortKeys(sortTuples), [sortTuples]);
  const orderRef = useRef<readonly string[]>([]);
  const order = useMemo(() => mergeStableOrder(orderRef.current, keys, activeSessionId), [keys, activeSessionId]);
  orderRef.current = order;

  // Keep navigation separate from the stable card order and notification previews.
  const [selectNeedsYou] = useState(createNeedsYouSelector);
  const [tick, refresh] = React.useReducer(n => n + 1, 0);
  useEffect(() => subscribeReplayWindows(refresh), []);
  const { rows, nextChangeAt } = useConnectionStore(s => selectNeedsYou(s));
  useEffect(() => {
    if (nextChangeAt === null) return;
    const delay = Math.min(2 ** 31 - 1, Math.max(0, nextChangeAt - Date.now()));
    const timer = setTimeout(refresh, delay);
    return () => clearTimeout(timer);
  }, [nextChangeAt, tick]);
  const needsYou = rows.length;

  // Tell VoiceOver when the count grows (not on mount, not when it falls).
  const prevNeedsYouRef = useRef(needsYou);
  useEffect(() => {
    const prev = prevNeedsYouRef.current;
    prevNeedsYouRef.current = needsYou;
    if (Platform.OS === 'ios' && needsYou > prev) {
      AccessibilityInfo.announceForAccessibility(`${needsYou} ${needsYou === 1 ? 'session needs' : 'sessions need'} you`);
    }
  }, [needsYou]);

  // The latest onClose, so the card callbacks stay stable (the cards are memoized).
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const handleSelect = useCallback((sessionId: string) => {
    switchSession(sessionId);
    onCloseRef.current();
  }, [switchSession]);

  const handleLongPress = useCallback((sessionId: string, name: string) => {
    const buttons: AlertButton[] = [];
    buttons.push({
      text: 'Rename',
      onPress: () => {
        setRenameText(name);
        setRenameTarget({ sessionId, name });
      },
    });
    buttons.push({
      text: 'Delete',
      style: 'destructive',
      onPress: () => {
        const session = useConnectionStore.getState().sessions.find((s) => s.sessionId === sessionId);
        Alert.alert('Delete Session', `Delete "${name}"?` + sessionDeleteWarning(session?.worktree), [
          { text: 'Cancel', style: 'cancel' },
          { text: 'Delete', style: 'destructive', onPress: () => destroySession(sessionId) },
        ]);
      },
    });
    buttons.push({ text: 'Cancel', style: 'cancel' });
    Alert.alert(name, undefined, buttons);
  }, [destroySession]);

  return (
    <View style={styles.container}>
      {/* Header */}
      <View style={styles.header}>
        <Text style={styles.headerTitle}>Sessions</Text>
        <View style={styles.headerMeta}>
          {needsYou > 0 && (
            <View
              style={styles.needsYouChip}
              testID="session-overview-needs-you"
              accessible
              accessibilityRole="text"
              accessibilityLiveRegion="polite"
              accessibilityLabel={`${needsYou} ${needsYou === 1 ? 'session needs' : 'sessions need'} you`}
            >
              <Text style={styles.needsYouText}>{needsYou} need{needsYou === 1 ? 's' : ''} you</Text>
            </View>
          )}
          {totalCost != null && totalCost > 0 && (
            <Text style={styles.headerCost}>
              Total: {formatCostOverview(totalCost)}
              {costBudget != null ? ` / $${costBudget.toFixed(0)}` : ''}
            </Text>
          )}
          <TouchableOpacity
            onPress={onClose}
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
            accessibilityRole="button"
            accessibilityLabel="Close session overview"
          >
            <Icon name="close" size={20} color={COLORS.textMuted} />
          </TouchableOpacity>
        </View>
      </View>
      {actions}

      {/* Session cards */}
      <ScrollView
        style={styles.scrollArea}
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
      >
        {/* Keep a single row even as requests arrive or expire, so the cards
            below it stay under the user's finger. */}
        <View style={styles.attentionRow}>
          <Text accessibilityRole="header" style={styles.attentionTitle}>Needs you</Text>
          <ScrollView horizontal keyboardShouldPersistTaps="handled" contentContainerStyle={styles.shortcuts}>
            {rows.length === 0 && <Text style={styles.timeText}>None listed</Text>}
            {rows.map(({ sessionId, name, reason }) => (
              <TouchableOpacity
                key={sessionId}
                accessibilityRole="button"
                accessibilityLabel={`Open ${name}, ${reason}`}
                accessibilityState={{ selected: sessionId === activeSessionId }}
                style={styles.shortcut}
                onPress={() => handleSelect(sessionId)}
              >
                <Text style={styles.shortcutLabel} numberOfLines={1}>{name} · {reason}</Text>
              </TouchableOpacity>
            ))}
          </ScrollView>
        </View>
        {order.map((sessionId) => (
          <SessionCard
            key={sessionId}
            sessionId={sessionId}
            onSelect={handleSelect}
            onLongPressSession={handleLongPress}
          />
        ))}
        {order.length === 0 && (
          <Text style={styles.emptyText}>No sessions yet</Text>
        )}
      </ScrollView>

      {/* Rename modal */}
      <Modal
        visible={renameTarget !== null}
        transparent
        animationType="fade"
        onRequestClose={() => setRenameTarget(null)}
      >
        <View style={styles.renameOverlay}>
          <View style={styles.renameModal}>
            <Text style={styles.renameTitle}>Rename Session</Text>
            <TextInput
              style={styles.renameInput}
              value={renameText}
              maxLength={SESSION_NAME_MAX_LENGTH}
              onChangeText={setRenameText}
              autoFocus
              selectTextOnFocus
              placeholder="Session name"
              placeholderTextColor={COLORS.textDim}
              accessibilityLabel="Session name"
            />
            <View style={styles.renameButtons}>
              <TouchableOpacity
                style={styles.renameCancelBtn}
                onPress={() => setRenameTarget(null)}
                accessibilityRole="button"
                accessibilityLabel="Cancel rename"
              >
                <Text style={styles.renameCancelText}>Cancel</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={styles.renameSaveBtn}
                onPress={() => {
                  if (renameTarget && renameText.trim()) {
                    renameSession(renameTarget.sessionId, renameText.trim());
                  }
                  setRenameTarget(null);
                }}
                accessibilityRole="button"
                accessibilityLabel="Save session name"
              >
                <Text style={styles.renameSaveText}>Save</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>
    </View>
  );
}

// -- Styles --

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: COLORS.backgroundPrimary,
  },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderBottomColor: COLORS.borderPrimary,
  },
  headerTitle: {
    color: COLORS.textPrimary,
    fontSize: 18,
    fontWeight: '700',
  },
  headerMeta: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  headerCost: {
    color: COLORS.textMuted,
    fontSize: 13,
  },
  // #9926 — how many sessions wait on the user, now that the open list keeps its order.
  needsYouChip: {
    backgroundColor: COLORS.accentOrangeSubtle,
    borderRadius: 10,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  needsYouText: {
    color: COLORS.accentOrange,
    fontSize: 12,
    fontWeight: '600',
  },
  attentionRow: { flexDirection: 'row', alignItems: 'center', minHeight: 44, gap: 8 },
  attentionTitle: { fontSize: 14, fontWeight: '600', color: COLORS.textPrimary },
  shortcuts: { alignItems: 'center', gap: 8 },
  shortcut: {
    minHeight: 44, justifyContent: 'center', paddingHorizontal: 12, borderRadius: 10,
    backgroundColor: COLORS.accentOrangeSubtle,
  },
  shortcutLabel: { fontSize: 14, color: COLORS.textPrimary },
  scrollArea: {
    flex: 1,
  },
  scrollContent: {
    padding: 12,
    gap: 8,
  },
  card: {
    backgroundColor: COLORS.backgroundSecondary,
    borderRadius: 12,
    padding: 12,
    borderWidth: 1,
    borderColor: COLORS.borderPrimary,
  },
  // #8875 — a starting session is listed but not openable yet.
  cardStarting: {
    opacity: 0.5,
  },
  cardActive: {
    borderColor: COLORS.accentBlueBorder,
    backgroundColor: COLORS.accentBlueLight,
  },
  cardHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 6,
  },
  cardName: {
    color: COLORS.textPrimary,
    fontSize: 15,
    fontWeight: '600',
    flex: 1,
    marginRight: 8,
  },
  cardNameActive: {
    color: COLORS.accentBlue,
  },
  statusBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 12,
  },
  statusText: {
    fontSize: 11,
    fontWeight: '600',
  },
  agentRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginBottom: 4,
  },
  agentText: {
    color: COLORS.accentPurple,
    fontSize: 12,
    flex: 1,
  },
  notificationText: {
    color: COLORS.accentOrange,
    fontSize: 12,
    marginBottom: 4,
  },
  previewText: {
    color: COLORS.textDim,
    fontSize: 12,
    marginBottom: 6,
    lineHeight: 16,
  },
  cardFooter: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flexWrap: 'wrap',
  },
  metaText: {
    color: COLORS.textDim,
    fontSize: 11,
    maxWidth: 100,
  },
  costText: {
    color: COLORS.accentGreen,
    fontSize: 11,
    fontWeight: '600',
  },
  gitText: {
    color: COLORS.accentPurple,
    fontSize: 11,
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
    maxWidth: 120,
  },
  timeText: {
    color: COLORS.textDim,
    fontSize: 11,
    marginLeft: 'auto',
  },
  emptyText: {
    color: COLORS.textMuted,
    fontSize: 14,
    textAlign: 'center',
    marginTop: 40,
  },
  renameOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.5)',
    justifyContent: 'center',
    alignItems: 'center',
  },
  renameModal: {
    backgroundColor: COLORS.backgroundSecondary,
    borderRadius: 12,
    padding: 20,
    width: '80%',
    maxWidth: 320,
  },
  renameTitle: {
    color: COLORS.textPrimary,
    fontSize: 17,
    fontWeight: '600',
    marginBottom: 12,
  },
  renameInput: {
    backgroundColor: COLORS.backgroundCard,
    color: COLORS.textPrimary,
    borderRadius: 8,
    padding: 10,
    fontSize: 15,
    borderWidth: 1,
    borderColor: COLORS.borderSecondary,
    marginBottom: 16,
  },
  renameButtons: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 12,
  },
  renameCancelBtn: {
    paddingVertical: 8,
    paddingHorizontal: 16,
  },
  renameCancelText: {
    color: COLORS.textMuted,
    fontSize: 15,
  },
  renameSaveBtn: {
    backgroundColor: COLORS.accentBlue,
    paddingVertical: 8,
    paddingHorizontal: 16,
    borderRadius: 8,
  },
  renameSaveText: {
    color: '#fff',
    fontSize: 15,
    fontWeight: '600',
  },
});
