import React, { useState } from 'react';
import { View, Text, TouchableOpacity, Linking, StyleSheet, TextInput } from 'react-native';
import { COLORS } from '../constants/colors';
import type { DevPreview } from '../store/types';
import { isDevPreviewPending, type DevPreviewRequestState } from '@chroxy/store-core';

interface DevPreviewBannerProps {
  previews: DevPreview[];
  onClose: (port: number) => void;
  onOpen?: (port: number) => boolean;
  requests?: DevPreviewRequestState[];
  /** #9594: narrow screens — a short label, and `leading` shares the button's row. */
  compact?: boolean;
  leading?: React.ReactNode;
}

export function DevPreviewBanner({ previews, onClose, onOpen, requests, compact = false, leading }: DevPreviewBannerProps) {
  const [expanded, setExpanded] = useState(false);
  const [port, setPort] = useState('');
  const [sentPort, setSentPort] = useState<number | null>(null);
  const [error, setError] = useState('');
  const value = Number(port);
  const valid = /^\d+$/.test(port) && value >= 1024 && value <= 65535;
  const status = requests?.find(request => request.port === sentPort);
  const pending = sentPort !== null && (status ? isDevPreviewPending(status) : requests === undefined);
  if (previews.length === 0 && !onOpen && !leading) return null;

  return (
    <View style={styles.container}>
      <View style={styles.toolsRow}>
        {leading}
        <View style={styles.spacer} />
        {onOpen && <TouchableOpacity style={styles.requestButton} accessibilityLabel="Preview HTTP service" testID="dev-preview-request-toggle" onPress={() => setExpanded(!expanded)}><Text style={styles.label}>{compact ? 'Preview' : 'Preview HTTP service'}</Text></TouchableOpacity>}
      </View>
      {expanded && <View>
        <Text style={styles.url}>HTTP only; no WebSockets or reconnect. Service must run in this session directory on 127.0.0.1. Primary token required.</Text>
        <Text style={styles.url}>Public URL; Chroxy adds no authentication. Review the service and Allow once in the consent prompt.</Text>
        <TextInput style={styles.portInput} value={port} keyboardType="number-pad" accessibilityLabel="Preview service port" testID="dev-preview-port" placeholder="Service port" placeholderTextColor={COLORS.textMuted} onChangeText={setPort} />
        <TouchableOpacity style={styles.requestButton} disabled={!valid || pending} accessibilityLabel="Request preview consent" testID="dev-preview-request" onPress={() => { if (valid && !pending) { const admitted = onOpen?.(value); if (admitted) setSentPort(value); setError(admitted ? '' : 'Preview request was not sent. Reconnect to this session and try again.'); } }}><Text style={styles.label}>Request preview consent</Text></TouchableOpacity>
        {!!error && <Text accessibilityRole="alert" testID="dev-preview-request-error" style={styles.url}>{error}</Text>}
        {sentPort !== null && <Text testID="dev-preview-request-status" style={styles.url}>Port {sentPort}: {status?.reason || (status ? `HTTP preview ${status.state.replace('_', ' ')}` : requests !== undefined ? 'Connection changed. HTTP preview status is unconfirmed; reconnect before requesting a new preview.' : 'Request sent. Review the consent prompt before publication.')}</Text>}
        {pending && <TouchableOpacity style={styles.requestButton} disabled={status?.state === 'closing'} accessibilityLabel={status?.state === 'active' || status?.state === 'stop_failed' ? 'Close preview' : 'Cancel preview'} testID="dev-preview-cancel" onPress={() => onClose(sentPort!)}><Text style={styles.label}>{status?.state === 'active' || status?.state === 'stop_failed' ? 'Close preview' : 'Cancel preview'}</Text></TouchableOpacity>}
      </View>}
      {previews.map((preview) => (
        <View key={preview.port} style={styles.banner}>
          <TouchableOpacity
            style={styles.linkArea}
            accessibilityLabel={`Open HTTP preview on port ${preview.port}`}
            testID={`dev-preview-open-${preview.port}`}
            onPress={() => void Linking.openURL(preview.url).catch(() => {})}
          >
            <Text style={styles.icon}>{'\uD83C\uDF10'}</Text>
            <View style={styles.textArea}>
              <Text style={styles.label}>HTTP Preview (:{preview.port})</Text>
              <Text style={styles.url}>{preview.target ? `${preview.target.command} (PID ${preview.target.pid}) · ${preview.target.host}:${preview.target.port}` : 'Loopback HTTP service'}</Text>
              <Text style={styles.url}>{preview.exposure || 'Public HTTP URL; no authentication added. No WebSockets or reconnect.'}</Text>
              <Text style={styles.url} numberOfLines={1}>{preview.url}</Text>
            </View>
          </TouchableOpacity>
          <TouchableOpacity
            style={styles.closeButton}
            accessibilityLabel={`Close HTTP preview on port ${preview.port}`}
            testID={`dev-preview-close-${preview.port}`}
            onPress={() => onClose(preview.port)}
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
          >
            <Text style={styles.closeText}>{'\u2715'}</Text>
          </TouchableOpacity>
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  toolsRow: { flexDirection: 'row', alignItems: 'center' },
  spacer: { flex: 1 },
  requestButton: { minHeight: 48, minWidth: 48, justifyContent: 'center', padding: 8 },
  portInput: { minHeight: 48, color: COLORS.textPrimary, borderWidth: 1, borderColor: COLORS.accentBlueBorder, padding: 8 },
  container: {
    paddingHorizontal: 12,
    paddingBottom: 4,
  },
  banner: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: COLORS.accentBlueLight,
    borderWidth: 1,
    borderColor: COLORS.accentBlueBorder,
    borderRadius: 8,
    paddingVertical: 8,
    paddingHorizontal: 12,
    marginBottom: 4,
  },
  linkArea: {
    minHeight: 48,
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
  },
  icon: {
    fontSize: 18,
    marginRight: 8,
  },
  textArea: {
    flex: 1,
  },
  label: {
    color: COLORS.accentBlue,
    fontSize: 12,
    fontWeight: '600',
  },
  url: {
    color: COLORS.textSecondary,
    fontSize: 13,
    marginTop: 1,
  },
  closeButton: {
    minHeight: 48, minWidth: 48, alignItems: 'center', justifyContent: 'center',
    padding: 4,
    marginLeft: 8,
  },
  closeText: {
    color: COLORS.textMuted,
    fontSize: 14,
  },
});
