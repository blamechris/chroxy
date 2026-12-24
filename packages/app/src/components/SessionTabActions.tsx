import React from 'react';
import { View, Text, StyleSheet, Platform } from 'react-native';
import { useConnectionStore } from '../store/connection';
import { COLORS } from '../constants/colors';
import { HintPressable } from './HintPressable';
import { Icon } from './Icon';

/**
 * #9908 — the controls at the end of the session tab strip.
 *
 * They render inside the SessionPicker container (its `trailing` slot), so they
 * share the strip's background and sit at a fixed width outside the scrolling
 * tabs. On a phone (`narrow`) only the ☰ overview button stays in the strip, so
 * at least two full tabs fit; follow mode and New shell move into the overview
 * panel (`SessionMenuActions`).
 */

/** Square control size: Material's 48dp on Android, Apple's 44pt elsewhere. */
export const TAB_CONTROL_SIZE = Platform.OS === 'android' ? 48 : 44;

/** True when another client shares this connection, which is when follow mode matters. */
function useHasOtherClients(): boolean {
  return useConnectionStore((s) => s.connectedClients.some((c) => !c.isSelf));
}

interface FollowModeButtonProps {
  /** `strip`: compact pill in the tab row. `menu`: full-width labelled row in the overview panel. */
  variant: 'strip' | 'menu';
}

/**
 * Follow mode: switch sessions when another client does. Renders nothing while
 * no other client is connected. When on, the control shows a visible
 * "Following" label so the state reads without the accessibility tree.
 */
export function FollowModeButton({ variant }: FollowModeButtonProps) {
  const followMode = useConnectionStore((s) => s.followMode);
  const setFollowMode = useConnectionStore((s) => s.setFollowMode);
  const hasOtherClients = useHasOtherClients();
  if (!hasOtherClients) return null;
  const menu = variant === 'menu';
  return (
    <HintPressable
      testID="session-follow-mode"
      style={[menu ? styles.menuRow : styles.followButton, followMode && styles.followButtonActive]}
      onPress={() => setFollowMode(!followMode)}
      activeOpacity={0.7}
      accessibilityRole="switch"
      accessibilityLabel="Toggle follow mode"
      accessibilityState={{ checked: followMode }}
      hint={followMode ? 'Following the other client. Tap to stop' : 'Follow the other client between sessions'}
    >
      <Icon name="link" size={18} color={followMode ? COLORS.accentBlue : COLORS.textSecondary} />
      {menu ? (
        <Text style={[styles.menuText, followMode && styles.activeText]}>
          {followMode ? 'Follow mode: on' : 'Follow mode: off'}
        </Text>
      ) : followMode ? (
        <Text style={[styles.followLabel, styles.activeText]} testID="session-follow-mode-on-label">Following</Text>
      ) : null}
    </HintPressable>
  );
}

interface NewShellButtonProps {
  variant: 'strip' | 'menu';
  onPress: () => void;
}

/** #5987 — "New Shell" spins up a user-shell ($SHELL PTY) session. */
export function NewShellButton({ variant, onPress }: NewShellButtonProps) {
  if (variant === 'menu') {
    return (
      <HintPressable
        testID="session-menu-new-shell"
        style={styles.menuRow}
        onPress={onPress}
        accessibilityRole="button"
        accessibilityLabel="New shell session"
      >
        <Text style={styles.glyph}>{'>_'}</Text>
        <Text style={styles.menuText}>New shell session</Text>
      </HintPressable>
    );
  }
  return (
    <HintPressable
      testID="new-shell-button"
      style={styles.stripButton}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel="New shell session"
    >
      <Text style={styles.glyph}>{'>_'}</Text>
    </HintPressable>
  );
}

interface SessionTabActionsProps {
  narrow: boolean;
  showOverview: boolean;
  onToggleOverview: () => void;
  /** Present only when the server advertises the user-shell capability. */
  onNewShell?: () => void;
}

export function SessionTabActions({ narrow, showOverview, onToggleOverview, onNewShell }: SessionTabActionsProps) {
  // On a phone the follow switch lives in the overview panel; keep its "on"
  // state visible here with a dot on the ☰ button.
  const followMode = useConnectionStore((s) => s.followMode);
  const hasOtherClients = useHasOtherClients();
  const followHidden = narrow && hasOtherClients && followMode;
  return (
    <View style={styles.actions} testID="session-tab-actions">
      {!narrow && <FollowModeButton variant="strip" />}
      {!narrow && onNewShell && <NewShellButton variant="strip" onPress={onNewShell} />}
      <HintPressable
        testID="session-overview-button"
        style={styles.stripButton}
        onPress={onToggleOverview}
        accessibilityRole="button"
        accessibilityLabel={`${showOverview ? 'Hide session overview' : 'Show session overview'}${followHidden ? ', follow mode on' : ''}`}
      >
        <Text style={[styles.glyph, showOverview && styles.activeText]}>{'☰'}</Text>
        {followHidden && <View style={styles.followDot} testID="session-overview-follow-dot" />}
      </HintPressable>
    </View>
  );
}

interface SessionMenuActionsProps {
  onNewShell?: () => void;
}

/** #9908 — the tab-row actions that move into the overview panel on a phone. */
export function SessionMenuActions({ onNewShell }: SessionMenuActionsProps) {
  const hasOtherClients = useHasOtherClients();
  // Neither control applies: render nothing, not an empty bordered strip (a double hairline).
  if (!hasOtherClients && !onNewShell) return null;
  return (
    <View style={styles.menu} testID="session-menu-actions">
      <FollowModeButton variant="menu" />
      {onNewShell && <NewShellButton variant="menu" onPress={onNewShell} />}
    </View>
  );
}

const styles = StyleSheet.create({
  actions: {
    flexDirection: 'row',
    alignItems: 'center',
    flexShrink: 0,
    paddingRight: 4,
  },
  stripButton: {
    minWidth: TAB_CONTROL_SIZE,
    minHeight: TAB_CONTROL_SIZE,
    alignItems: 'center',
    justifyContent: 'center',
  },
  followButton: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
    minWidth: TAB_CONTROL_SIZE,
    minHeight: TAB_CONTROL_SIZE,
    paddingHorizontal: 8,
    borderRadius: TAB_CONTROL_SIZE / 2,
  },
  followButtonActive: {
    backgroundColor: COLORS.accentBlueLight,
  },
  followLabel: {
    fontSize: 12,
    fontWeight: '600',
  },
  glyph: {
    color: COLORS.textSecondary,
    fontSize: 18,
  },
  activeText: {
    color: COLORS.accentBlue,
  },
  followDot: {
    position: 'absolute',
    top: 10,
    right: 8,
    width: 7,
    height: 7,
    borderRadius: 4,
    backgroundColor: COLORS.accentBlue,
  },
  menu: {
    paddingHorizontal: 12,
    paddingVertical: 4,
    gap: 4,
    borderBottomWidth: 1,
    borderBottomColor: COLORS.borderPrimary,
  },
  menuRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    minHeight: TAB_CONTROL_SIZE,
    paddingHorizontal: 8,
    borderRadius: 8,
  },
  menuText: {
    color: COLORS.textSecondary,
    fontSize: 15,
  },
});
