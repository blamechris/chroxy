/**
 * StdinDisabledBanner — surfaces the latched `stdinForwardingDisabled` flag
 * from `session_list` metadata (#3540 / #3564 / #3567 / #3595).
 *
 * Once a SidecarProcess emits `stdin_disabled` (#3402, #3501) the sidecar's
 * stdin pipe is permanently broken. The server latches the flag onto the
 * session, persists it across restarts, and surfaces it via `session_list`
 * so reconnecting clients can render this banner without waiting for a fresh
 * `error{code:'stdin_disabled'}` event (which only fires once on the original
 * process). The action requests a new session using the original's options.
 * Closing the original is a separate user action.
 */
import React from 'react';
import { View, Text, TouchableOpacity, StyleSheet } from 'react-native';
import { COLORS } from '../constants/colors';
import { Icon } from './Icon';

const actionLabel = 'Start new session';

export interface StdinDisabledBannerProps {
  visible: boolean;
  sessionId: string | null;
  worktree?: boolean;
  available: boolean;
  request?: { label: string; pending: boolean };
  onRestart: (sessionId: string) => void;
}

export function StdinDisabledBanner({
  visible,
  sessionId,
  worktree,
  available,
  request,
  onRestart,
}: StdinDisabledBannerProps) {
  if (!visible || !sessionId) return null;

  const guidance = !available
    ? `The original ${worktree ? 'repository ' : ''}folder is unknown. Choose a folder manually in New Session.`
    : worktree
      ? 'The new session uses a fresh working folder. Unsaved changes stay here.'
      : 'Both sessions share a folder. The original session may still be changing the same files.';
  const status = !request ? '' : request.pending
    ? ` Requested “${request.label}”.`
    : ` We can’t confirm that “${request.label}” started. Check the session list before retrying.`;
  const message = `This session can no longer receive messages. It stays open. ${guidance}${status}`;
  const buttonLabel = request?.pending ? 'Waiting…' : actionLabel;

  return (
    // accessibilityRole="alert" so screen readers announce the disabled
    // state — pairs with the dashboard's role="status" + aria-live="polite"
    // semantics. RN's "alert" role maps to assertive-live on iOS/Android,
    // but the disabled state is a recovery hint, not an emergency. Use
    // accessibilityLiveRegion="polite" on Android to soften the urgency.
    <View
      style={styles.container}
      accessibilityRole="alert"
      accessibilityLiveRegion="polite"
      accessibilityLabel={message}
      testID="stdin-disabled-banner"
    >
      <View style={styles.content}>
        <Icon name="alertCircle" size={16} color={COLORS.accentOrange} />
        <Text style={styles.text}>{message}</Text>
      </View>
      {available && (
        <TouchableOpacity
          style={styles.restartButton}
          onPress={() => onRestart(sessionId)}
          disabled={!!request?.pending}
          accessibilityRole="button"
          accessibilityLabel={buttonLabel}
          accessibilityState={{ disabled: !!request?.pending, busy: !!request?.pending }}
          testID="stdin-disabled-restart-button"
        >
          <Text style={styles.restartText}>{buttonLabel}</Text>
        </TouchableOpacity>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    gap: 6,
    backgroundColor: COLORS.accentOrangeLight,
    borderBottomWidth: 1,
    borderBottomColor: COLORS.accentOrangeBorder,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  content: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  text: {
    color: COLORS.textPrimary,
    fontSize: 13,
    flex: 1,
  },
  restartButton: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 6,
    backgroundColor: COLORS.accentOrange,
    alignSelf: 'flex-end',
  },
  restartText: {
    color: '#fff',
    fontSize: 12,
    fontWeight: '600',
  },
});

