/**
 * ServerErrorBanners (#9905) — the session screen's server-error banners, grouped.
 *
 * Grouping lives in `utils/serverErrorGroups`: all restore failures still showing
 * collapse into one "N sessions could not be restored" banner with View (each
 * session and its full reason) and Dismiss all; other errors with identical text
 * collapse into one banner with a count; at most two banners show, the rest sit
 * behind "+N more". A message banner's text is clipped to two lines and expands on
 * tap. Dismissing a group dismisses every error in it, and acknowledges every restore
 * failure in it on this device (#9594), so none of them comes back on reconnect.
 */
import React, { useMemo, useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import type { ServerError } from '../store/types';
import { COLORS } from '../constants/colors';
import { dismissBanner, restoreFailureAckKey, useBannerAcks } from '../utils/bannerAcks';
import { groupServerErrors, MAX_VISIBLE_ERROR_BANNERS, visibleErrorGroups, type ErrorBannerGroup } from '../utils/serverErrorGroups';
import { HintPressable } from './HintPressable';
import { Icon } from './Icon';

export interface ServerErrorBannersProps {
  errors: readonly ServerError[];
  /** Removes one error from the store. */
  onDismissError: (id: string) => void;
}

/**
 * The banner groups for `errors`, minus restore failures dismissed on this device. The
 * screen's notices bar (#9906) calls this too, so it counts the groups rendered here.
 */
export function useServerErrorGroups(errors: readonly ServerError[]): ErrorBannerGroup[] {
  const acks = useBannerAcks();
  return useMemo(() => groupServerErrors(errors, acks.dismissed), [errors, acks.dismissed]);
}

export function ServerErrorBanners({ errors, onDismissError }: ServerErrorBannersProps) {
  const groups = useServerErrorGroups(errors);
  const [showAll, setShowAll] = useState(false);
  const { visible, hidden } = visibleErrorGroups(groups, showAll);
  if (groups.length === 0) return null;
  // Ordering puts unrecoverable groups first, so this only holds when more than the cap are unrecoverable.
  const hiddenHasError = hidden > 0 && groups.slice(visible.length).some((g) => !g.recoverable);

  const dismissGroup = (group: ErrorBannerGroup) => {
    for (const err of group.members) {
      const ackKey = restoreFailureAckKey(err);
      if (ackKey) dismissBanner(ackKey);
      onDismissError(err.id);
    }
  };

  return (
    <View testID="server-error-banners">
      {visible.map((group) =>
        group.kind === 'restore-summary' ? (
          <RestoreSummaryBanner key={group.key} group={group} onDismiss={() => dismissGroup(group)} />
        ) : (
          <MessageBanner key={group.key} group={group} onDismiss={() => dismissGroup(group)} />
        ),
      )}
      {hidden > 0 && (
        <TouchableOpacity
          testID="server-error-more"
          style={styles.moreButton}
          onPress={() => setShowAll(true)}
          accessibilityRole="button"
          accessibilityLabel={`Show ${hidden} more ${hidden === 1 ? 'notice' : 'notices'}${hiddenHasError ? ', including an error that needs attention' : ''}`}
        >
          <Text testID="server-error-more-text" style={[styles.moreText, hiddenHasError && styles.moreTextError]}>{`+${hidden} more`}</Text>
        </TouchableOpacity>
      )}
      {showAll && groups.length > MAX_VISIBLE_ERROR_BANNERS && (
        <TouchableOpacity
          testID="server-error-fewer"
          style={styles.moreButton}
          onPress={() => setShowAll(false)}
          accessibilityRole="button"
          accessibilityLabel="Show fewer notices"
        >
          <Text style={styles.moreText}>Show fewer</Text>
        </TouchableOpacity>
      )}
    </View>
  );
}

function MessageBanner({ group, onDismiss }: { group: ErrorBannerGroup; onDismiss: () => void }) {
  const [expanded, setExpanded] = useState(false);
  const tone = group.recoverable ? COLORS.accentOrange : COLORS.accentRed;
  return (
    <View testID="server-error-banner" style={[styles.banner, group.recoverable ? styles.warning : styles.error]}>
      <View style={styles.row}>
        <TouchableOpacity
          testID="server-error-message"
          style={styles.messageArea}
          onPress={() => setExpanded((v) => !v)}
          accessibilityRole="button"
          accessibilityLabel={group.count > 1 ? `${group.message} (${group.count} times)` : group.message}
          accessibilityHint={expanded ? 'Collapses the message' : 'Shows the full message'}
          accessibilityState={{ expanded }}
        >
          <Text testID="server-error-text" style={[styles.text, { color: tone }]} numberOfLines={expanded ? undefined : 2}>
            {group.message}
          </Text>
        </TouchableOpacity>
        {group.count > 1 && (
          <Text testID="server-error-count" style={[styles.count, { color: tone, borderColor: tone }]}>
            {`×${group.count}`}
          </Text>
        )}
        <HintPressable
          testID="server-error-dismiss"
          style={styles.iconButton}
          onPress={onDismiss}
          accessibilityRole="button"
          accessibilityLabel={group.count > 1 ? `Dismiss ${group.count} server errors` : 'Dismiss server error'}
        >
          <Icon name="close" size={16} color={tone} />
        </HintPressable>
      </View>
    </View>
  );
}

function RestoreSummaryBanner({ group, onDismiss }: { group: ErrorBannerGroup; onDismiss: () => void }) {
  const [open, setOpen] = useState(false);
  const tone = group.recoverable ? COLORS.accentOrange : COLORS.accentRed;
  return (
    <View testID="restore-failure-summary" style={[styles.banner, group.recoverable ? styles.warning : styles.error]}>
      <View style={styles.row}>
        <Text testID="restore-failure-summary-text" style={[styles.text, styles.summaryText, { color: tone }]} numberOfLines={2}>
          {group.message}
        </Text>
        <TouchableOpacity
          testID="restore-failure-view"
          style={styles.textButton}
          onPress={() => setOpen((v) => !v)}
          accessibilityRole="button"
          accessibilityLabel={open ? 'Hide the sessions that could not be restored' : 'View the sessions that could not be restored'}
          accessibilityState={{ expanded: open }}
        >
          <Text style={[styles.textButtonLabel, { color: tone }]}>{open ? 'Hide' : 'View'}</Text>
        </TouchableOpacity>
        <TouchableOpacity
          testID="restore-failure-dismiss-all"
          style={styles.textButton}
          onPress={onDismiss}
          accessibilityRole="button"
          accessibilityLabel={`Dismiss all ${group.count} restore failures`}
        >
          <Text style={[styles.textButtonLabel, { color: tone }]}>Dismiss all</Text>
        </TouchableOpacity>
      </View>
      {open && (
        <View testID="restore-failure-list" style={styles.list}>
          {group.restoreFailures.map((item) => (
            <View key={item.key} testID="restore-failure-item" style={styles.item}>
              <Text style={[styles.itemName, { color: tone }]}>
                {item.name}
                {item.disambiguator ? <Text testID="restore-failure-disambiguator" style={styles.itemId}>{` · ${item.disambiguator}`}</Text> : null}
              </Text>
              {!!item.reason && <Text testID="restore-failure-reason" style={styles.itemReason}>{item.reason}</Text>}
            </View>
          ))}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  banner: {
    paddingHorizontal: 12,
    paddingVertical: 2,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: COLORS.borderPrimary,
  },
  warning: { backgroundColor: COLORS.accentOrangeSubtle },
  error: { backgroundColor: COLORS.accentRedSubtle },
  row: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  messageArea: { flex: 1, minHeight: 48, justifyContent: 'center' },
  text: { fontSize: 12, fontWeight: '600' },
  summaryText: { flex: 1 },
  count: {
    fontSize: 11,
    fontWeight: '700',
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 5,
    overflow: 'hidden',
  },
  // 48dp: Material's floor, which the repo prefers over the 44pt iOS minimum.
  iconButton: { minWidth: 48, minHeight: 48, alignItems: 'center', justifyContent: 'center' },
  textButton: { minWidth: 48, minHeight: 48, paddingHorizontal: 8, alignItems: 'center', justifyContent: 'center' },
  textButtonLabel: { fontSize: 13, fontWeight: '700' },
  list: { paddingBottom: 8, gap: 6 },
  item: { gap: 2 },
  itemName: { fontSize: 12, fontWeight: '700' },
  itemId: { fontSize: 12, fontWeight: '400', color: COLORS.textSecondary },
  itemReason: { fontSize: 12, color: COLORS.textSecondary },
  moreButton: { minHeight: 48, minWidth: 48, paddingHorizontal: 12, justifyContent: 'center', alignSelf: 'flex-start' },
  moreText: { fontSize: 13, fontWeight: '600', color: COLORS.textSecondary },
  moreTextError: { color: COLORS.accentRed, fontWeight: '700' },
});
