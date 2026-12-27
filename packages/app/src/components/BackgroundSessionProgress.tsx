import React, { useState, useEffect, useRef, useMemo } from 'react';
import { View, Text, TouchableOpacity, StyleSheet } from 'react-native';
import { useShallow } from 'zustand/react/shallow';
import { useConnectionStore } from '../store/connection';
import type { ConnectionState } from '../store/connection';
import { COLORS } from '../constants/colors';
import type { ActivityState } from '../store/session-activity';

export function getActivityLabel(state: ActivityState, detail?: string): string | null {
  switch (state) {
    case 'thinking':
      return 'Thinking...';
    case 'busy':
      return detail || 'Working...';
    case 'waiting':
      return detail ? `Waiting: ${detail}` : 'Waiting for approval';
    case 'error':
      return 'Error';
    case 'idle':
      return null;
  }
}

export function getActivityColor(state: ActivityState): string {
  switch (state) {
    case 'thinking':
      return COLORS.accentBlue;
    case 'busy':
      return COLORS.accentOrange;
    case 'waiting':
      return COLORS.accentOrange;
    case 'error':
      return COLORS.accentRed;
    case 'idle':
      return COLORS.textMuted;
  }
}

function formatElapsed(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;
  return `${minutes}m ${remainingSeconds}s`;
}

function ElapsedTimer({ startedAt }: { startedAt: number }) {
  const [elapsed, setElapsed] = useState(Date.now() - startedAt);
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    setElapsed(Date.now() - startedAt);
    intervalRef.current = setInterval(() => {
      setElapsed(Date.now() - startedAt);
    }, 1000);
    return () => {
      if (intervalRef.current) clearInterval(intervalRef.current);
    };
  }, [startedAt]);

  return <Text style={styles.elapsed}>{formatElapsed(elapsed)}</Text>;
}

export interface BackgroundBusySession {
  sessionId: string;
  name: string;
  label: string;
  color: string;
  startedAt: number;
  starting: boolean;
  state: ActivityState;
}

type SessionsArg = ReturnType<typeof useConnectionStore.getState>['sessions'];
type FullSessionStates = ReturnType<typeof useConnectionStore.getState>['sessionStates'];
/** The one field of each session's live state this reads. */
type SessionStatesArg = Record<string, Pick<FullSessionStates[string], 'activityState'> | undefined>;

/**
 * The other sessions with something to show (not idle). The screen's notices bar
 * (#9906) counts these with the same function this component renders from.
 */
export function selectBackgroundBusySessions(
  sessions: SessionsArg,
  activeSessionId: string | null,
  sessionStates: SessionStatesArg,
): BackgroundBusySession[] {
  return sessions
    .filter((s) => s.sessionId !== activeSessionId)
    .map((s) => {
      const state = sessionStates[s.sessionId];
      if (!state) return null;
      const activity = state.activityState;
      if (!activity || activity.state === 'idle') return null;
      const label = getActivityLabel(activity.state, activity.detail);
      if (!label) return null;
      const color = getActivityColor(activity.state);
      // #8875 — a starting session is listed but `switchSession` refuses it.
      return { sessionId: s.sessionId, name: s.name, label, color, startedAt: activity.startedAt, starting: s.starting === true, state: activity.state };
    })
    .filter(Boolean) as BackgroundBusySession[];
}

/**
 * #9925 — each listed session's `activityState`, in `sessions` order. The
 * object is replaced only when the activity changes, so the shallow compare
 * holds while sessions merely receive messages.
 */
function selectActivityStates(s: ConnectionState): Array<FullSessionStates[string]['activityState'] | undefined> {
  return s.sessions.map((x) => s.sessionStates[x.sessionId]?.activityState);
}

/**
 * Store hook over selectBackgroundBusySessions. #9925 — it selects only each
 * session's activity, not all of `sessionStates`: SessionScreen calls this, and
 * every replayed or streamed entry of any session replaces `sessionStates`, so
 * the whole screen re-rendered after every slice of a connect burst.
 */
export function useBackgroundBusySessions(): BackgroundBusySession[] {
  const sessions = useConnectionStore((s) => s.sessions);
  const activeSessionId = useConnectionStore((s) => s.activeSessionId);
  const activities = useConnectionStore(useShallow(selectActivityStates));
  return useMemo(() => {
    // `activities` was taken from the same store state as `sessions`, index for index.
    const states: SessionStatesArg = {};
    sessions.forEach((x, i) => {
      const activityState = activities[i];
      if (activityState) states[x.sessionId] = { activityState };
    });
    return selectBackgroundBusySessions(sessions, activeSessionId, states);
  }, [sessions, activeSessionId, activities]);
}

export function BackgroundSessionProgress() {
  const switchSession = useConnectionStore((s) => s.switchSession);
  const busySessions = useBackgroundBusySessions();

  if (busySessions.length === 0) return null;

  return (
    <View style={styles.container}>
      {busySessions.map((s) => (
        <TouchableOpacity
          key={s.sessionId}
          style={styles.row}
          onPress={s.starting ? undefined : () => switchSession(s.sessionId)}
          activeOpacity={0.7}
          accessibilityRole="button"
          accessibilityLabel={s.starting ? `${s.name}: ${s.label}. Starting.` : `${s.name}: ${s.label}. Tap to switch.`}
          accessibilityState={{ disabled: s.starting }}
        >
          <View style={[styles.dot, { backgroundColor: s.color }]} />
          <Text style={styles.name} numberOfLines={1}>{s.name}</Text>
          <Text style={[styles.status, { color: s.color }]} numberOfLines={1}>{s.label}</Text>
          <ElapsedTimer startedAt={s.startedAt} />
        </TouchableOpacity>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    backgroundColor: COLORS.backgroundSecondary,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: COLORS.backgroundTertiary,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 6,
    gap: 8,
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  name: {
    color: COLORS.textSecondary,
    fontSize: 12,
    fontWeight: '600',
    maxWidth: 120,
  },
  status: {
    fontSize: 12,
    flex: 1,
  },
  elapsed: {
    color: COLORS.textMuted,
    fontSize: 11,
    fontVariant: ['tabular-nums'],
  },
});
