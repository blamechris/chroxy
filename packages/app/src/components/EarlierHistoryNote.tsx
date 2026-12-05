/**
 * EarlierHistoryNote -- #9541 (mobile counterpart of the dashboard's
 * packages/dashboard/src/components/EarlierHistoryNote.tsx).
 *
 * The line a taken-over conversation opens its earlier turns with and closes
 * them with, or the only line it holds when those turns could not be loaded.
 * Rendered inline in the Chat feed by ChatView for the `system` row store-core
 * marks `earlierHistory`. A status line: not interactive, so the 44pt tap floor
 * does not apply.
 */
import { StyleSheet, Text, View } from 'react-native';
import { EARLIER_HISTORY_NOTE_TESTID } from '@chroxy/store-core';
import { COLORS } from '../constants/colors';

export function EarlierHistoryNote({ text }: { text: string }) {
  return (
    <View testID={EARLIER_HISTORY_NOTE_TESTID} accessibilityRole="text" accessibilityLabel={text} style={styles.container}>
      <Text style={styles.text}>{text}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    alignSelf: 'center',
    maxWidth: '90%',
    paddingHorizontal: 10,
    paddingVertical: 6,
    marginVertical: 8,
    borderTopWidth: 1,
    borderBottomWidth: 1,
    borderColor: COLORS.accentGrayBorder,
  },
  text: {
    color: COLORS.textMuted,
    fontSize: 12,
    textAlign: 'center',
  },
});
