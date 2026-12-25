import React from 'react';
import { StyleSheet } from 'react-native';
import { COLORS } from '../constants/colors';
import { HintPressable } from './HintPressable';
import { Icon } from './Icon';

/** AGENTS.md tap-target minimum; the view-mode row has no room for Android's 48. */
const MIN_TAP_TARGET = 44;

interface SessionViewActionsProps {
  showMoreTools: boolean;
  onToggleTools: () => void;
  onOpenSettings: () => void;
}

/**
 * #9910 — the end of the Chat / All / Files row: the tools toggle and settings.
 * The toggle shows a "more" ellipsis (highlighted while the tools row is open)
 * rather than a bare chevron, and both controls are full 44pt boxes.
 */
export function SessionViewActions({ showMoreTools, onToggleTools, onOpenSettings }: SessionViewActionsProps) {
  return (
    <>
      <HintPressable
        testID="session-tools-toggle"
        style={[styles.button, showMoreTools && styles.buttonActive]}
        onPress={onToggleTools}
        accessibilityRole="button"
        accessibilityLabel={showMoreTools ? 'Hide tools' : 'Show tools'}
        accessibilityState={{ expanded: showMoreTools }}
      >
        <Icon name="more" size={22} color={showMoreTools ? COLORS.accentBlue : COLORS.textSecondary} />
      </HintPressable>
      <HintPressable
        testID="session-settings-button"
        style={styles.button}
        onPress={onOpenSettings}
        accessibilityRole="button"
        accessibilityLabel="Open settings"
      >
        <Icon name="settings" size={20} color={COLORS.textSecondary} />
      </HintPressable>
    </>
  );
}

const styles = StyleSheet.create({
  button: {
    minWidth: MIN_TAP_TARGET,
    minHeight: MIN_TAP_TARGET,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 8,
  },
  buttonActive: {
    backgroundColor: COLORS.accentBlueLight,
  },
});
