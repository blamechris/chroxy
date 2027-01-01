import React from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
  Platform,
} from 'react-native';
import { isSessionStarting } from '@chroxy/store-core';
import { useConnectionStore } from '../store/connection';
import { useConnectionLifecycleStore } from '../store/connection-lifecycle';
import type { SessionNotification } from '../store/connection';
import { Icon } from './Icon';
import { COLORS } from '../constants/colors';

const MAX_VISIBLE = 3;

const EVENT_LABELS: Record<SessionNotification['eventType'], string> = {
  permission: 'needs permission',
  question: 'has a question',
  plan: 'plan ready',
  completed: 'finished',
  error: 'error',
};

const NEEDS_ACTION: ReadonlySet<SessionNotification['eventType']> = new Set(['permission', 'question', 'plan']);

function eventLabel(n: SessionNotification): string {
  return n.interrupted ? 'interrupted' : EVENT_LABELS[n.eventType];
}

/**
 * #9906: how the screen's notices bar describes these notifications. Another session
 * asking for permission, an answer or a plan approval needs the owner; errors and
 * interruptions are warnings here, and a finish is information.
 */
export function sessionNotificationsNotice(
  notifications: readonly SessionNotification[],
): { severity: 'action' | 'warning' | 'info'; label: string; rows: number } | null {
  if (notifications.length === 0) return null;
  const pick = (pred: (n: SessionNotification) => boolean) => [...notifications].reverse().find(pred);
  const urgent = pick((n) => NEEDS_ACTION.has(n.eventType));
  const failed = pick((n) => n.eventType === 'error' || n.interrupted === true);
  const shown = urgent ?? failed ?? notifications[notifications.length - 1];
  return {
    severity: urgent ? 'action' : failed ? 'warning' : 'info',
    label: `${shown.sessionName} ${eventLabel(shown)}`,
    rows: notifications.length,
  };
}

function NotificationRow({ notification }: { notification: SessionNotification }) {
  const switchSession = useConnectionStore((s) => s.switchSession);
  const dismiss = useConnectionStore((s) => s.dismissSessionNotification);
  const sendPermissionResponse = useConnectionStore((s) => s.sendPermissionResponse);
  const sendPlanResponse = useConnectionStore((s) => s.sendPlanResponse);
  // #5699/#6078 — gate the banner's permission Approve/Deny on a live
  // connection, like the in-bubble buttons. The server expires the pending
  // request on disconnect, so answering from a cached banner can't land.
  const connected = useConnectionLifecycleStore((s) => s.connectionPhase === 'connected');
  // #8875 — `switchSession` refuses a starting session, so the row must not
  // offer that jump (#7516: looks tappable ⟺ will work).
  const starting = useConnectionStore((s) => isSessionStarting(s.sessions, notification.sessionId));

  const dotColor =
    notification.eventType === 'error' ? COLORS.accentRed :
    notification.eventType === 'completed' && !notification.interrupted ? COLORS.accentGreen :
    COLORS.accentOrange;

  const isPermission = notification.eventType === 'permission' && !!notification.requestId;
  const isPlan = notification.eventType === 'plan';

  const handleApprove = () => {
    // #6078 — only dismiss the banner row when the answer actually went over
    // the wire ('sent'). A disconnected tap now returns false, so the row stays
    // visible and actionable for retry after reconnect instead of vanishing.
    if (notification.requestId && sendPermissionResponse(notification.requestId, 'allow') === 'sent') {
      dismiss(notification.id);
    }
  };

  const handleDeny = () => {
    if (notification.requestId && sendPermissionResponse(notification.requestId, 'deny') === 'sent') {
      dismiss(notification.id);
    }
  };

  const handlePlanApprove = () => {
    sendPlanResponse(notification.sessionId, true);
    dismiss(notification.id);
  };

  const handlePlanSkip = () => {
    sendPlanResponse(notification.sessionId, false);
    dismiss(notification.id);
  };

  const renderActions = () => {
    if (isPermission) {
      return (
        <View style={styles.actionButtons}>
          <TouchableOpacity
            style={[styles.approveButton, !connected && styles.actionButtonDisabled]}
            onPress={handleApprove}
            disabled={!connected}
            accessibilityRole="button"
            accessibilityLabel="Approve permission"
            accessibilityState={{ disabled: !connected }}
          >
            <Text style={styles.approveText}>Approve</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.denyButton, !connected && styles.actionButtonDisabled]}
            onPress={handleDeny}
            disabled={!connected}
            accessibilityRole="button"
            accessibilityLabel="Deny permission"
            accessibilityState={{ disabled: !connected }}
          >
            <Text style={styles.denyText}>Deny</Text>
          </TouchableOpacity>
        </View>
      );
    }
    if (isPlan) {
      return (
        <View style={styles.actionButtons}>
          <TouchableOpacity
            style={styles.approveButton}
            onPress={handlePlanApprove}
            accessibilityRole="button"
            accessibilityLabel="Approve plan"
          >
            <Text style={styles.approveText}>Go ahead</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={styles.denyButton}
            onPress={handlePlanSkip}
            accessibilityRole="button"
            accessibilityLabel="Skip plan"
          >
            <Text style={styles.denyText}>Skip</Text>
          </TouchableOpacity>
        </View>
      );
    }
    return (
      <TouchableOpacity
        onPress={() => dismiss(notification.id)}
        hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
        accessibilityRole="button"
        accessibilityLabel="Dismiss notification"
      >
        <Icon name="close" size={14} color={COLORS.textMuted} />
      </TouchableOpacity>
    );
  };

  return (
    <View style={styles.row}>
      <TouchableOpacity
        style={styles.rowContent}
        onPress={starting ? undefined : () => switchSession(notification.sessionId)}
        activeOpacity={0.7}
        accessibilityRole="button"
        accessibilityLabel={starting ? `${notification.sessionName}, starting` : `Switch to ${notification.sessionName}`}
        accessibilityState={{ disabled: starting }}
      >
        <View style={[styles.dot, { backgroundColor: dotColor }]} />
        <Text style={styles.sessionName} numberOfLines={1}>
          {notification.sessionName}
        </Text>
        <Text style={styles.eventLabel} numberOfLines={1}>
          {eventLabel(notification)}
          {notification.tool ? `: ${notification.tool}` : ''}
        </Text>
        {notification.inputPreview ? (
          <Text style={styles.inputPreview} numberOfLines={1}>
            {notification.inputPreview}
          </Text>
        ) : null}
      </TouchableOpacity>
      {renderActions()}
    </View>
  );
}

export function SessionNotificationBanner() {
  const notifications = useConnectionStore((s) => s.sessionNotifications);

  if (notifications.length === 0) return null;

  const visible = notifications.slice(-MAX_VISIBLE);
  const overflow = notifications.length - MAX_VISIBLE;

  return (
    <View style={styles.container}>
      {visible.map((n) => (
        <NotificationRow key={n.id} notification={n} />
      ))}
      {overflow > 0 && (
        <Text style={styles.overflow}>+{overflow} more</Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    backgroundColor: COLORS.accentOrangeSubtle,
    borderBottomWidth: 1,
    borderBottomColor: COLORS.accentOrangeBorder,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  rowContent: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  dot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  sessionName: {
    color: COLORS.accentOrange,
    fontSize: 13,
    fontWeight: '600',
    maxWidth: 120,
  },
  eventLabel: {
    color: COLORS.textSecondary,
    fontSize: 13,
    flexShrink: 0,
  },
  inputPreview: {
    color: COLORS.textMuted,
    fontSize: 12,
    flex: 1,
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
  },
  actionButtons: {
    flexDirection: 'row',
    gap: 6,
  },
  // #6078 — dim Approve/Deny while disconnected (the answer can't land).
  actionButtonDisabled: {
    opacity: 0.4,
  },
  approveButton: {
    backgroundColor: COLORS.accentGreen,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 4,
  },
  approveText: {
    color: '#fff',
    fontSize: 12,
    fontWeight: '600',
  },
  denyButton: {
    backgroundColor: COLORS.accentRed,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 4,
  },
  denyText: {
    color: '#fff',
    fontSize: 12,
    fontWeight: '600',
  },
  dismissText: {
    color: COLORS.textMuted,
    fontSize: 14,
    paddingLeft: 8,
  },
  overflow: {
    color: COLORS.textMuted,
    fontSize: 12,
    textAlign: 'center',
    paddingBottom: 4,
  },
});
