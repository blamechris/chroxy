import React, { useRef, useEffect, useCallback, useState, useMemo } from 'react';
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  ScrollView,
  Modal,
  StyleSheet,
  Alert,
  Animated,
  LayoutChangeEvent,
} from 'react-native';
import { useShallow } from 'zustand/react/shallow';
import { SESSION_STARTING_REASON, SESSION_STARTING_TEXT } from '@chroxy/store-core';
import { SESSION_NAME_MAX_LENGTH } from '@chroxy/protocol';
import { useConnectionStore } from '../store/connection';
import type { ConnectionState, SessionInfo, SessionHealth } from '../store/connection';
// #5759 — the "live permission prompt" rule is store-core's, shared with the
// dashboard so it can't drift between clients. The app's wrapper remembers each
// count per messages array, so only a session whose messages changed is scanned
// again (#9925, #9947).
import { countLivePermissionPrompts } from '../utils/pendingPermissions';
import { Icon } from './Icon';
import { COLORS } from '../constants/colors';
import { HintPressable } from './HintPressable';
import { getProviderInfo } from '../constants/providers';
import { hapticMedium } from '../utils/haptics';
import { isSessionBusy } from '../utils/sessionBusy';
import { scrollEdges } from '../utils/sessionChromeLayout';

/** Pulsing dot for busy sessions */
function PulsingDot() {
  const opacity = useRef(new Animated.Value(1)).current;

  useEffect(() => {
    const anim = Animated.loop(
      Animated.sequence([
        Animated.timing(opacity, { toValue: 0.3, duration: 800, useNativeDriver: true }),
        Animated.timing(opacity, { toValue: 1, duration: 800, useNativeDriver: true }),
      ]),
    );
    anim.start();
    return () => anim.stop();
  }, [opacity]);

  return <Animated.View testID="session-busy-dot" style={[styles.busyDot, { opacity }]} />;
}

/** Small notification count badge */
function NotificationBadge({ count }: { count: number }) {
  return (
    <View style={styles.badge}>
      <Text style={styles.badgeText}>{count > 9 ? '9+' : count}</Text>
    </View>
  );
}

interface SessionPillProps {
  session: SessionInfo;
  isActive: boolean;
  health: SessionHealth;
  notificationCount: number;
  // #4422 — number of backgrounded shells the session is still waiting on.
  // Projected from sessionStates[id]?.pendingBackgroundShells?.length so the
  // pill can surface a "z" dot when the session is idle but parked on a
  // long-running shell. SECONDARY to the busy pulse — the busy dot wins
  // during an active turn.
  pendingShellCount: number;
  // #8261 — LIVE busy, from sessionStates[id] (not the session_list snapshot).
  isBusy: boolean;
  // #5750 — number of live, unanswered permission prompts the session is
  // blocked on. Projected from its messages so a background tab surfaces a
  // "needs your permission" dot (parity with the dashboard per-tab indicator).
  pendingPermissionCount: number;
  onPress: () => void;
  onLongPress: () => void;
  onLayout: (e: LayoutChangeEvent) => void;
}

function SessionPill({ session, isActive, health, notificationCount, pendingShellCount, isBusy, pendingPermissionCount, onPress, onLongPress, onLayout }: SessionPillProps) {
  const isCrashed = health === 'crashed';
  const hasNotification = notificationCount > 0 && !isActive;
  // #5750 — a session blocked on a permission prompt is the most actionable
  // (non-crashed) state: it can't progress until the user answers. Surface it
  // on background tabs (on the active tab the prompt itself is already on
  // screen). It takes precedence over the generic busy pulse — a session
  // waiting on you isn't merely "processing".
  const showPendingPermission = !isCrashed && !isActive && pendingPermissionCount > 0;
  const showBusy = !isCrashed && !showPendingPermission && isBusy;
  // #4422 — only surface the pending-shells dot when the session is idle
  // (showBusy=false). During an active turn the busy pulse already conveys
  // "work happening"; the pending-shells indicator is for the "idle but
  // waiting on background work" gap the dashboard ActivityIndicator now
  // surfaces (#4419). Skip on crashed too — a crashed session's red dot is
  // the more urgent signal.
  const showPendingShells = !isCrashed && !showBusy && !showPendingPermission && pendingShellCount > 0;
  const hasIndicators = isCrashed || showPendingPermission || showBusy || hasNotification || showPendingShells;
  // Mobile parity with dashboard SessionBar chips (#3940): surface the
  // provider's short label as a small badge on the pill so codex, gemini,
  // claude-sdk, docker-cli, etc. are distinguishable at-a-glance without
  // long-pressing. #8130 — shown for EVERY provider, the default included:
  // a claude-tui pill used to sit unbadged next to a claude-cli pill's `CLI`
  // badge, indistinguishable from a session whose provider was simply
  // unknown. The tab (SessionBar) never suppressed this way; this now matches
  // it and routes the label through the same shared `getProviderInfo` helper
  // so the two surfaces can't drift apart again.
  const providerInfo =
    session.provider
      ? getProviderInfo(session.provider)
      : null;
  return (
    <TouchableOpacity
      style={[
        styles.pill,
        isActive && styles.pillActive,
        isCrashed && styles.pillCrashed,
        hasNotification && styles.pillAttention,
        // #8875 — not ready to open: dimmed, and the press is dropped below.
        session.starting && styles.pillStarting,
      ]}
      // #8875 — not `disabled`: that would also drop the long-press, which is
      // how a stuck starting session is renamed or closed.
      onPress={session.starting ? undefined : onPress}
      onLongPress={onLongPress}
      onLayout={onLayout}
      activeOpacity={0.7}
      accessibilityRole="tab"
      accessibilityLabel={`Session ${session.name}${providerInfo ? `, ${providerInfo.short} provider` : ''}${session.worktree ? ', isolated worktree' : ''}${showPendingPermission ? ', waiting for your permission' : ''}${showPendingShells ? `, waiting on ${pendingShellCount} background ${pendingShellCount === 1 ? 'shell' : 'shells'}` : ''}${session.starting ? ', starting' : ''}`}
      accessibilityState={{ selected: isActive, disabled: session.starting === true }}
      accessibilityHint={session.starting ? SESSION_STARTING_REASON : isCrashed ? 'Session has crashed and needs attention' : showPendingPermission ? 'Session is waiting for you to allow or deny a permission request' : showBusy ? 'Session is currently processing' : showPendingShells ? 'Session is idle but waiting on a backgrounded shell' : undefined}
    >
      {hasIndicators && (
        <View style={styles.indicators} importantForAccessibility="no-hide-descendants" accessibilityElementsHidden>
          {isCrashed && <View style={styles.crashDot} />}
          {showPendingPermission && <View style={styles.permissionDot} />}
          {showBusy && <PulsingDot />}
          {showPendingShells && <View style={styles.pendingShellsDot} />}
          {hasNotification && <NotificationBadge count={notificationCount} />}
        </View>
      )}
      <Text style={[styles.pillText, isActive && styles.pillTextActive, isCrashed && styles.pillTextCrashed]} numberOfLines={1}>
        {session.name}
      </Text>
      {session.starting && (
        // #9689 — the reason the pill is dimmed and will not open, as text: a phone has no hover.
        <Text style={styles.startingText} numberOfLines={1} accessibilityElementsHidden importantForAccessibility="no">
          {SESSION_STARTING_TEXT}
        </Text>
      )}
      {/* #9689 — while starting, the pill's width goes to the name and "Starting…"; the
          provider stays in the accessibility label and the badges return once it opens. */}
      {providerInfo && !session.starting && (
        <View
          style={styles.providerBadge}
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
        >
          <Text style={styles.providerBadgeText} numberOfLines={1} accessibilityLabel="">
            {providerInfo.short}
          </Text>
        </View>
      )}
      {session.worktree && !session.starting && (
        <View style={styles.worktreeBadge} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
          <Text style={styles.worktreeBadgeText} accessibilityLabel="">W</Text>
        </View>
      )}
    </TouchableOpacity>
  );
}

interface SessionPickerProps {
  onCreatePress: () => void;
  /**
   * #9908 — fixed-width controls after the scrolling tabs (overview, follow,
   * new shell). Rendered inside this container so they share its background.
   */
  trailing?: React.ReactNode;
}

/**
 * #9926 — after the user drags or flings the tab strip it stays where they left
 * it for this long, even if the active session changes.
 */
export const USER_SCROLL_QUIET_MS = 1500;
/** #9926 — momentum this soon after a drag ends is the user's fling. */
const FLING_START_MS = 250;

/** #9925 — what one tab shows from its session's live state. */
interface PillLiveState {
  health: SessionHealth;
  pendingShellCount: number;
  isIdle: boolean;
  pendingPermissionCount: number;
}

const PILL_FIELDS = 5;

/**
 * #9925 — per session `[id, health, pendingShellCount, isIdle, pendingPermissionCount]`,
 * flattened to primitives so the strip's shallow compare ignores everything
 * else in `sessionStates`. Every replayed or streamed entry of ANY session
 * replaces `sessionStates`; subscribed to the whole map, the strip re-rendered
 * after every slice of a connect burst. Now it re-renders only when something
 * a tab shows changes.
 */
export function selectPillLiveStates(s: ConnectionState): Array<string | number | boolean | undefined> {
  const now = Date.now();
  const out: Array<string | number | boolean | undefined> = [];
  for (const id in s.sessionStates) {
    const ss = s.sessionStates[id]!;
    out.push(
      id,
      ss.health || 'healthy',
      ss.pendingBackgroundShells?.length ?? 0,
      ss.isIdle,
      ss.messages && ss.messages.length > 0 ? countLivePermissionPrompts(ss.messages, now) : 0,
    );
  }
  return out;
}

/**
 * The `{ isIdle }` `isSessionBusy` reads: undefined when the session has no
 * live state yet, so the tab falls back to the session list's `isBusy`.
 */
function liveTurnState(p: PillLiveState | undefined): { isIdle: boolean } | undefined {
  return p ? { isIdle: p.isIdle } : undefined;
}

function toPillLiveStates(flat: ReadonlyArray<string | number | boolean | undefined>): Map<string, PillLiveState> {
  const out = new Map<string, PillLiveState>();
  for (let i = 0; i + PILL_FIELDS - 1 < flat.length; i += PILL_FIELDS) {
    out.set(flat[i] as string, {
      health: flat[i + 1] as SessionHealth,
      pendingShellCount: flat[i + 2] as number,
      isIdle: flat[i + 3] as boolean,
      pendingPermissionCount: flat[i + 4] as number,
    });
  }
  return out;
}

export function SessionPicker({ onCreatePress, trailing }: SessionPickerProps) {
  const sessions = useConnectionStore((s) => s.sessions);
  const activeSessionId = useConnectionStore((s) => s.activeSessionId);
  const pillLiveFlat = useConnectionStore(useShallow(selectPillLiveStates));
  const pillLive = useMemo(() => toPillLiveStates(pillLiveFlat), [pillLiveFlat]);
  const switchSession = useConnectionStore((s) => s.switchSession);
  const destroySession = useConnectionStore((s) => s.destroySession);
  const renameSession = useConnectionStore((s) => s.renameSession);
  const sessionNotifications = useConnectionStore((s) => s.sessionNotifications);

  const [renameTarget, setRenameTarget] = useState<{ sessionId: string; name: string } | null>(null);
  const [renameText, setRenameText] = useState('');

  const scrollViewRef = useRef<ScrollView>(null);
  const pillLayouts = useRef<Map<string, { x: number; width: number }>>(new Map());
  const [viewportWidth, setViewportWidth] = useState(0);
  const viewportWidthRef = useRef(0);
  // #9926 — the tab to bring into view once its layout and the viewport are
  // known. Set only when the active session changes (or on first layout).
  const pendingScrollRef = useRef<string | null>(null);
  // #9926 — the user's own scrolling: a drag, the fling after it, and a short
  // quiet period after that. The strip does not move itself during any of them.
  // Time-bound by design: "the user is scrolling" is only ever "a user scroll
  // event happened within USER_SCROLL_QUIET_MS". No flag that a skipped
  // onMomentumScrollEnd could leave set, so the strip can never stay blocked.
  const lastUserScrollAtRef = useRef(0);
  const quietTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stampUserScroll = useCallback(() => {
    lastUserScrollAtRef.current = Date.now();
  }, []);

  const flushPendingScroll = useCallback((): void => {
    const sessionId = pendingScrollRef.current;
    if (!sessionId) return;
    const layout = pillLayouts.current.get(sessionId);
    const viewport = viewportWidthRef.current;
    // Layout not ready yet: keep the request until it is.
    if (!layout || !scrollViewRef.current || viewport === 0) return;
    if (quietTimerRef.current !== null) {
      clearTimeout(quietTimerRef.current);
      quietTimerRef.current = null;
    }
    // The user is moving the strip: keep the request and retry when the quiet
    // period ends (one timer; a newer user scroll postpones it again).
    const remaining = USER_SCROLL_QUIET_MS - (Date.now() - lastUserScrollAtRef.current);
    if (remaining > 0) {
      quietTimerRef.current = setTimeout(() => {
        quietTimerRef.current = null;
        flushPendingScroll();
      }, remaining);
      return;
    }
    pendingScrollRef.current = null;
    // Center the pill within the viewport, clamped to 0
    const offset = Math.max(0, layout.x - (viewport - layout.width) / 2);
    scrollViewRef.current.scrollTo({ x: offset, animated: true });
  }, []);

  useEffect(() => () => {
    if (quietTimerRef.current !== null) clearTimeout(quietTimerRef.current);
    quietTimerRef.current = null;
    pendingScrollRef.current = null;
  }, []);

  const handlePillLayout = useCallback((sessionId: string, e: LayoutChangeEvent) => {
    const { x, width } = e.nativeEvent.layout;
    pillLayouts.current.set(sessionId, { x, width });
    // #9926 — only a pending request scrolls. A tab that re-lays out because a
    // badge, busy dot or count changed its width (or a neighbour's) does not.
    if (sessionId === pendingScrollRef.current) flushPendingScroll();
  }, [flushPendingScroll]);

  // Prune stale entries when sessions change
  useEffect(() => {
    const currentIds = new Set(sessions.map((s) => s.sessionId));
    for (const key of pillLayouts.current.keys()) {
      if (!currentIds.has(key)) {
        pillLayouts.current.delete(key);
      }
    }
  }, [sessions]);

  // #9926 — bring the active tab into view when the ACTIVE SESSION changes, and
  // on first layout. Nothing else scrolls the strip.
  useEffect(() => {
    if (!activeSessionId) return;
    pendingScrollRef.current = activeSessionId;
    flushPendingScroll();
  }, [activeSessionId, flushPendingScroll]);

  const handleLongPress = (session: SessionInfo) => {
    hapticMedium();
    const health = pillLive.get(session.sessionId)?.health || 'healthy';
    const isCrashed = health === 'crashed';

    if (isCrashed) {
      Alert.alert(
        `${session.name} (crashed)`,
        'This session has crashed and is no longer running.',
        [
          {
            text: 'Delete Crashed Session',
            style: 'destructive',
            onPress: () => {
              if (sessions.length <= 1) {
                Alert.alert('Cannot Delete', 'You must have at least one session.');
                return;
              }
              destroySession(session.sessionId);
            },
          },
          { text: 'Cancel', style: 'cancel' },
        ],
      );
      return;
    }

    // Suffix the alert title with the provider's short label for any
    // session with a known provider (including the default). #8130 — the
    // default used to be suppressed (`session.provider !== DEFAULT_PROVIDER`),
    // so a claude-tui session showed no suffix while a claude-cli session
    // next to it showed ` (CLI)` — indistinguishable from a session whose
    // provider was unknown. Fixed to match the badge gate, which also shows
    // for every known provider.
    const providerLabel = session.provider
      ? ` (${getProviderInfo(session.provider).short})`
      : '';
    Alert.alert(
      session.name + providerLabel,
      `CWD: ${session.cwd}`,
      [
        {
          text: 'Rename',
          onPress: () => {
            setRenameText(session.name);
            setRenameTarget({ sessionId: session.sessionId, name: session.name });
          },
        },
        {
          text: 'Delete',
          style: 'destructive',
          onPress: () => {
            if (sessions.length <= 1) {
              Alert.alert('Cannot Delete', 'You must have at least one session.');
              return;
            }
            Alert.alert(
              'Delete Session',
              `Delete "${session.name}"? This will end the session on all connected devices.` +
                (session.worktree
                  ? '\n\nClosing can remove the working folder, including saved files. Before closing, copy any files you want to keep to a location outside that folder.'
                  : ''),
              [
                { text: 'Cancel', style: 'cancel' },
                {
                  text: 'Delete',
                  style: 'destructive',
                  onPress: () => destroySession(session.sessionId),
                },
              ],
            );
          },
        },
        { text: 'Cancel', style: 'cancel' },
      ],
    );
  };

  // #9594: show that the strip scrolls — a chevron on each edge that hides more tabs.
  const [scrollOffset, setScrollOffset] = useState(0);
  const [contentWidth, setContentWidth] = useState(0);
  const edges = scrollEdges({ offset: scrollOffset, viewport: viewportWidth, content: contentWidth });

  // #9926 — content width feeds the edge hints only. It changes whenever a
  // badge or busy dot changes a tab's width; scrolling here re-centred the
  // active tab again and again during a burst of updates.
  const handleContentSizeChange = useCallback((w?: number) => {
    if (typeof w === 'number') setContentWidth(w);
  }, []);

  const handleViewportLayout = useCallback((e: LayoutChangeEvent) => {
    const w = e.nativeEvent.layout.width;
    viewportWidthRef.current = w;
    setViewportWidth(w);
    flushPendingScroll();
  }, [flushPendingScroll]);

  const handleScrollBeginDrag = useCallback(() => {
    stampUserScroll();
  }, [stampUserScroll]);
  const handleScrollEndDrag = useCallback(() => {
    stampUserScroll();
  }, [stampUserScroll]);
  // A fling starts right as the finger lifts. A programmatic scrollTo also
  // reports momentum on iOS, so only momentum that follows a drag counts.
  const handleMomentumScrollBegin = useCallback(() => {
    if (Date.now() - lastUserScrollAtRef.current < FLING_START_MS) stampUserScroll();
  }, [stampUserScroll]);
  const handleMomentumScrollEnd = useCallback(() => {
    // Only a fling still inside the quiet window is the user's; the end of the
    // strip's own animated scroll (iOS reports it too) is not.
    if (Date.now() - lastUserScrollAtRef.current < USER_SCROLL_QUIET_MS) stampUserScroll();
  }, [stampUserScroll]);
  // Scroll events during a drag, or a fling still being tracked, extend the
  // quiet period; the strip's own scrollTo events (after the quiet period) don't.
  const handleScroll = useCallback((x: number) => {
    setScrollOffset(x);
    if (Date.now() - lastUserScrollAtRef.current < USER_SCROLL_QUIET_MS) stampUserScroll();
  }, [stampUserScroll]);

  const notificationCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const n of sessionNotifications) {
      counts.set(n.sessionId, (counts.get(n.sessionId) || 0) + 1);
    }
    return counts;
  }, [sessionNotifications]);

  // #5750 — per-session live permission-prompt counts, for the "needs your
  // permission" tab dot. Taken in `selectPillLiveStates` whenever the store
  // changes (which is also when a prompt is answered or its expiry handler
  // fires, clearing the dot). `Date.now()` is read at selection time; an
  // unanswered prompt that simply times out clears on the next store change
  // via the `expiresAt > now` check — matching the dashboard's behavior.
  const pendingPermissionCounts = useMemo(() => {
    const counts = new Map<string, number>();
    pillLive.forEach((p, id) => {
      if (p.pendingPermissionCount > 0) counts.set(id, p.pendingPermissionCount);
    });
    return counts;
  }, [pillLive]);

  return (
    <View style={styles.container}>
      <View style={styles.scrollWrap}>
      <ScrollView
        ref={scrollViewRef}
        horizontal
        showsHorizontalScrollIndicator={false}
        style={styles.scrollView}
        contentContainerStyle={styles.scrollContent}
        onLayout={handleViewportLayout}
        onContentSizeChange={(w) => handleContentSizeChange(w)}
        onScroll={(e) => handleScroll(e.nativeEvent.contentOffset.x)}
        onScrollBeginDrag={handleScrollBeginDrag}
        onScrollEndDrag={handleScrollEndDrag}
        onMomentumScrollBegin={handleMomentumScrollBegin}
        onMomentumScrollEnd={handleMomentumScrollEnd}
        scrollEventThrottle={32}
      >
        {sessions.map((session) => (
          <SessionPill
            key={session.sessionId}
            session={session}
            isActive={session.sessionId === activeSessionId}
            health={pillLive.get(session.sessionId)?.health || 'healthy'}
            notificationCount={notificationCounts.get(session.sessionId) || 0}
            // #4422 — the per-session pendingBackgroundShells?.length, projected
            // from sessionStates in `selectPillLiveStates`. `?? 0` covers
            // sessions whose state slot hasn't been seeded yet (no entry in
            // sessionStates); pre-#4307 servers (field undefined) give 0 there.
            pendingShellCount={pillLive.get(session.sessionId)?.pendingShellCount ?? 0}
            // #8261 — live turn state, not the session_list snapshot.
            isBusy={isSessionBusy(session, liveTurnState(pillLive.get(session.sessionId)))}
            pendingPermissionCount={pendingPermissionCounts.get(session.sessionId) || 0}
            onPress={() => switchSession(session.sessionId)}
            onLongPress={() => handleLongPress(session)}
            onLayout={(e) => handlePillLayout(session.sessionId, e)}
          />
        ))}
        <HintPressable
          style={styles.addButton}
          onPress={onCreatePress}
          activeOpacity={0.7}
          hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
          accessibilityRole="button"
          accessibilityLabel="Create new session"
        >
          <Icon name="plus" size={20} color={COLORS.textPrimary} />
        </HintPressable>
      </ScrollView>
      {edges.left && (
        <View pointerEvents="none" style={[styles.edgeHint, styles.edgeHintLeft]} testID="session-tabs-more-left">
          <Text style={styles.edgeHintText}>{'\u2039'}</Text>
        </View>
      )}
      {edges.right && (
        <View pointerEvents="none" style={[styles.edgeHint, styles.edgeHintRight]} testID="session-tabs-more-right">
          <Text style={styles.edgeHintText}>{'\u203A'}</Text>
        </View>
      )}
      </View>
      {trailing}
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

/**
 * #9908 — two full pills fit on a 360dp phone beside the ☰ button and the
 * strip's "more tabs" edge hint (asserted in SessionTabRow.test.tsx).
 */
export const PILL_MAX_WIDTH = 136;
export const PROVIDER_BADGE_MAX_WIDTH = 60;

const styles = StyleSheet.create({
  container: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: COLORS.backgroundSecondary,
    borderBottomWidth: 1,
    borderBottomColor: COLORS.backgroundCard,
  },
  // The strip clips at its own edge, so a tab never slides under the link button.
  scrollWrap: {
    flex: 1,
    flexDirection: 'row',
    minWidth: 0,
    overflow: 'hidden',
  },
  scrollView: {
    flex: 1,
  },
  edgeHint: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    width: 22,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: COLORS.backgroundSecondary,
    opacity: 0.92,
  },
  edgeHintLeft: { left: 0 },
  edgeHintRight: { right: 0 },
  edgeHintText: {
    color: COLORS.textSecondary,
    fontSize: 22,
    lineHeight: 24,
  },
  scrollContent: {
    paddingHorizontal: 8,
    paddingVertical: 6,
    gap: 6,
    alignItems: 'center',
  },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 16,
    backgroundColor: COLORS.backgroundCard,
    borderWidth: 1,
    borderColor: COLORS.borderTransparent,
    maxWidth: PILL_MAX_WIDTH,
    // #9908 — last resort: nothing a pill holds can paint past its edge.
    overflow: 'hidden',
  },
  // #8875 — a starting session is listed but not openable yet.
  pillStarting: {
    opacity: 0.5,
  },
  startingText: {
    marginLeft: 4,
    color: COLORS.textMuted,
    fontSize: 11,
    fontStyle: 'italic',
    flexShrink: 0,
  },
  pillActive: {
    backgroundColor: COLORS.accentBlueLight,
    borderColor: COLORS.accentBlueBorderStrong,
  },
  // #9908 — the title is the only child that yields width, so a long name
  // truncates and the badges after it keep their size inside the pill.
  pillText: {
    color: COLORS.textMuted,
    fontSize: 13,
    fontWeight: '500',
    flexShrink: 1,
    minWidth: 0,
  },
  pillTextActive: {
    color: COLORS.accentBlue,
  },
  pillCrashed: {
    borderColor: COLORS.accentRedBorder,
  },
  pillAttention: {
    borderColor: COLORS.accentOrangeBorderStrong,
  },
  pillTextCrashed: {
    color: COLORS.accentRed,
  },
  indicators: {
    flexShrink: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    marginRight: 4,
  },
  crashDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: COLORS.accentRed,
  },
  // #5750 — "needs your permission" dot. Amber (the warning/attention accent)
  // so it reads as actionable, distinct from the blue busy pulse and the green
  // pending-shells dot. Static (no pulse) — the urgency is "you must answer",
  // not "work is happening".
  permissionDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: COLORS.accentOrange,
  },
  busyDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: COLORS.accentBlue,
  },
  // #4422 — pending-background-shell dot. Static (no pulse) and styled
  // green to match the dashboard ActivityIndicator chip (#4419) — both
  // surfaces say the same thing in the same colour: "idle, but parked on
  // backgrounded work". Distinct from the blue busyDot (pulsing) so users
  // can tell the two states apart at-a-glance.
  pendingShellsDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: COLORS.accentGreen,
  },
  badge: {
    minWidth: 16,
    height: 16,
    borderRadius: 8,
    backgroundColor: COLORS.accentOrange,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 4,
  },
  badgeText: {
    color: '#fff',
    fontSize: 10,
    fontWeight: '700',
    lineHeight: 14,
  },
  worktreeBadge: {
    flexShrink: 0,
    marginLeft: 4,
    backgroundColor: COLORS.accentGreenLight,
    borderRadius: 4,
    paddingHorizontal: 4,
    paddingVertical: 1,
  },
  worktreeBadgeText: {
    color: COLORS.accentGreen,
    fontSize: 9,
    fontWeight: '700',
    lineHeight: 13,
  },
  providerBadge: {
    flexShrink: 0,
    marginLeft: 4,
    backgroundColor: COLORS.backgroundSecondary,
    borderRadius: 4,
    paddingHorizontal: 4,
    paddingVertical: 1,
    maxWidth: PROVIDER_BADGE_MAX_WIDTH,
  },
  providerBadgeText: {
    // Render the canonical short label exactly as `getProviderInfo(...).short`
    // returns it ("Codex", "Gemini", "Docker CLI", "TUI", "CLI"), matching
    // the dashboard SessionBar chip text for cross-surface parity. No
    // textTransform — uppercasing would mangle "Codex" -> "CODEX" and
    // diverge from the shared label source.
    color: COLORS.textMuted,
    fontSize: 9,
    fontWeight: '700',
    lineHeight: 13,
  },
  addButton: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: COLORS.backgroundCard,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: COLORS.borderSecondary,
  },
  addButtonText: {
    color: COLORS.textMuted,
    fontSize: 18,
    fontWeight: '400',
    lineHeight: 20,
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
