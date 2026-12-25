/**
 * SessionChromeNotices (#9906) — the session screen's chrome region, folded into one
 * line on a phone.
 *
 * The screen declares its chrome items once (`ChromeItemSpec`, see
 * utils/sessionChromeNotices) and hands them here with a function that renders its
 * capped, scrolling chrome region around them. On a phone, when there is more than one
 * notice, a one-line bar ("3 notices · 5 sessions could not be restored") sits above
 * the region and the items, controls included, are folded away until the bar is
 * tapped. The bar's count and named item come from the same list the region renders.
 *
 * Folded items stay mounted (zero height, hidden from screen readers), so their own
 * state survives a collapse and dialogs they own still open from elsewhere (the
 * folder-trust dialog opens from the view-mode row's folder icon).
 *
 * The expanded state belongs to one stretch of bar use: switching sessions, opening or
 * closing the session overview, and the bar going away (one notice or none left) all
 * fold it, so a bar that comes back always comes back folded.
 *
 * While folded, the bar keeps the items' `foldedBadge`s in view (the settings bar's
 * permission mode when it is not the default): the summary truncates, the badge does not.
 */
import React, { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { COLORS } from '../constants/colors';
import { NOTICES_BAR_HEIGHT, NOTICES_BAR_HIT_SLOP_TOP } from '../utils/sessionChromeLayout';
import {
  foldedBadges,
  mountedChromeItems,
  noticesAccessibilityLabel,
  noticesTone,
  shouldUseNoticesBar,
  shownChromeItems,
  summarizeChromeItems,
  type ChromeItemSpec,
  type NoticesSummary,
} from '../utils/sessionChromeNotices';
import { Icon } from './Icon';

export interface SessionChromeNoticesProps {
  specs: readonly ChromeItemSpec[];
  /** Phone-width chrome (isNarrowWidth); wide layouts never fold. */
  compact: boolean;
  overviewOpen: boolean;
  sessionId: string | null;
  /**
   * Renders the chrome region (the screen's capped ScrollView) around the items.
   * `barHeight` is the height the bar takes above it (0 without a bar), for the cap.
   */
  renderRegion: (items: React.ReactNode, layout: { barHeight: number }) => React.ReactNode;
}

export function SessionChromeNotices({ specs, compact, overviewOpen, sessionId, renderRegion }: SessionChromeNoticesProps) {
  const shown = shownChromeItems(specs);
  const summary = summarizeChromeItems(shown);
  const useBar = shouldUseNoticesBar({ compact, summary, overviewOpen });

  // Expanded for one stretch of bar use: a session switch, the overview opening or
  // closing, or the bar going away clears it during render (no frame shows a stale
  // expansion), so the bar always (re)appears folded.
  const stretch = `${sessionId ?? ''}|${overviewOpen ? 'overview' : 'chat'}|${useBar ? 'bar' : 'inline'}`;
  const [seenStretch, setSeenStretch] = useState(stretch);
  const [expandedState, setExpanded] = useState(false);
  if (seenStretch !== stretch) {
    setSeenStretch(stretch);
    setExpanded(false);
  }
  const expanded = useBar && seenStretch === stretch && expandedState;
  const folded = useBar && !expanded;

  const items = (
    <View
      testID="session-chrome-items"
      style={folded ? styles.folded : undefined}
      accessibilityElementsHidden={folded}
      importantForAccessibility={folded ? 'no-hide-descendants' : 'auto'}
    >
      {mountedChromeItems(specs).map((spec) => (
        <React.Fragment key={spec.id}>{spec.render()}</React.Fragment>
      ))}
    </View>
  );

  return (
    <>
      {useBar && (
        <SessionNoticesBar
          summary={summary}
          expanded={expanded}
          badges={foldedBadges(shown, folded)}
          onToggle={() => setExpanded(!expanded)}
        />
      )}
      {renderRegion(items, { barHeight: useBar ? NOTICES_BAR_HEIGHT : 0 })}
    </>
  );
}

export function SessionNoticesBar({
  summary,
  expanded,
  badges = [],
  onToggle,
}: {
  summary: NoticesSummary;
  expanded: boolean;
  /** Kept in view while folded; the summary truncates first (see foldedBadges). */
  badges?: readonly string[];
  onToggle: () => void;
}) {
  const tone = noticesTone(summary);
  const toneColor = tone === 'error' ? COLORS.accentRed : tone === 'action' ? COLORS.accentOrange : COLORS.textSecondary;
  return (
    <Pressable
      testID="session-notices-bar"
      style={({ pressed }) => [
        styles.bar,
        tone === 'error' && styles.barError,
        tone === 'action' && styles.barAction,
        pressed && styles.barPressed,
      ]}
      onPress={onToggle}
      // Reaches up into the view-mode row's bottom padding only: 36 + 8 = 44pt, and
      // nothing below (the chat) loses taps to it.
      hitSlop={{ top: NOTICES_BAR_HIT_SLOP_TOP }}
      accessibilityRole="button"
      // On iOS the bar is one accessible element and its children are flattened into
      // it: its testID and this label (ending "Collapsed" / "Expanded") are what Maestro
      // sees, never the chevron's testID.
      accessibilityLabel={noticesAccessibilityLabel(summary, expanded, badges)}
      accessibilityHint={expanded ? 'Hides the notices' : 'Shows the notices'}
      accessibilityState={{ expanded }}
    >
      <Icon
        name={tone === 'error' ? 'alertCircle' : tone === 'action' ? 'warning' : 'chatbubble'}
        size={14}
        color={toneColor}
      />
      <Text
        testID="session-notices-bar-text"
        style={[styles.text, tone !== 'neutral' && { color: toneColor }]}
        numberOfLines={1}
      >
        {summary.text}
      </Text>
      {badges.map((badge) => (
        <View key={badge} testID="session-notices-mode-badge" style={styles.badge}>
          <Text style={styles.badgeText} numberOfLines={1} ellipsizeMode="tail">{badge}</Text>
        </View>
      ))}
      {/* Unit tests only: on iOS this is flattened into the bar (see the label above). */}
      <View testID={expanded ? 'session-notices-collapse' : 'session-notices-expand'}>
        <Icon name={expanded ? 'chevronUp' : 'chevronDown'} size={14} color={COLORS.textSecondary} />
      </View>
    </Pressable>
  );
}

const BADGE_MAX_WIDTH = '45%';

const styles = StyleSheet.create({
  bar: {
    height: NOTICES_BAR_HEIGHT,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    backgroundColor: COLORS.backgroundSecondary,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: COLORS.borderPrimary,
  },
  barError: { backgroundColor: COLORS.accentRedSubtle },
  barAction: { backgroundColor: COLORS.accentOrangeSubtle },
  barPressed: { opacity: 0.7 },
  // flexShrink lets the summary truncate first; the badge after it never shrinks.
  text: { flex: 1, flexShrink: 1, fontSize: 12, fontWeight: '600', color: COLORS.textSecondary },
  // The settings bar's active permission-mode chip, small and non-interactive.
  badge: {
    flexShrink: 0,
    // The label is server-supplied: cap it so it cannot squeeze the summary or push the chevron out.
    maxWidth: BADGE_MAX_WIDTH,
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 8,
    borderWidth: 1,
    backgroundColor: COLORS.accentBlueSubtle,
    borderColor: COLORS.accentBlueBorderStrong,
  },
  badgeText: { fontSize: 11, fontWeight: '600', color: COLORS.accentBlue },
  // Folded: laid out but zero height, so the items keep their state.
  folded: { height: 0, overflow: 'hidden' },
});
