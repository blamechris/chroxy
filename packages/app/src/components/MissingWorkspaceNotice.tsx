import { StyleSheet, Text, View } from 'react-native';
import { MISSING_WORKSPACE_NOTICE_TESTID } from '@chroxy/store-core';
import { COLORS } from '../constants/colors';

export function MissingWorkspaceNotice({ text }: { text: string }) {
  return (
    <View testID={MISSING_WORKSPACE_NOTICE_TESTID} accessibilityRole="text" accessibilityLabel={`Workspace warning. ${text}`} style={styles.container}>
      <Text style={styles.title}>Workspace warning</Text>
      <Text selectable style={styles.text}>{text}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    marginVertical: 8,
    marginHorizontal: 12,
    padding: 12,
    borderWidth: 1,
    borderRadius: 8,
    borderColor: COLORS.accentOrange,
    backgroundColor: COLORS.accentOrangeSubtle,
  },
  title: { color: COLORS.accentOrange, fontWeight: '600', marginBottom: 4 },
  text: { color: COLORS.accentOrange, fontSize: 14 },
});
