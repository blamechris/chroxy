import React from 'react';
import { StyleSheet, Platform } from 'react-native';
import { COLORS } from '../constants/colors';
import { HintPressable } from './HintPressable';
import { Icon } from './Icon';
import { confirmDisconnect } from '../store/disconnectWithQueueGuard';

/** Material's 48dp on Android, Apple's 44pt on iOS. */
export const HEADER_BUTTON_SIZE = Platform.OS === 'android' ? 48 : 44;

/**
 * #9910 — the session header's Disconnect control: a neutral icon, not red text,
 * so the rarely wanted action is not the most prominent thing on the screen. A
 * live connection asks for confirmation first (`confirmDisconnect`), and unsent
 * queued messages still get the #6081 warning.
 */
export function HeaderDisconnectButton() {
  return (
    <HintPressable
      testID="header-disconnect-button"
      style={styles.button}
      onPress={confirmDisconnect}
      accessibilityRole="button"
      accessibilityLabel="Disconnect and go back"
      hint="Disconnect from this server"
    >
      <Icon name="logOut" size={22} color={COLORS.textMuted} />
    </HintPressable>
  );
}

const styles = StyleSheet.create({
  button: {
    width: HEADER_BUTTON_SIZE,
    height: HEADER_BUTTON_SIZE,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
