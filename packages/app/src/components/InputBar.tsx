import React, { forwardRef, useMemo, useRef, useEffect, useState, useImperativeHandle, useCallback } from 'react';
import { View, Text, TextInput, TouchableOpacity, Pressable, ScrollView, Image, StyleSheet, Platform, Animated, Alert, useWindowDimensions, type AccessibilityActionEvent } from 'react-native';
import { ICON_RETURN, ICON_PARAGRAPH } from '../constants/icons';
import { Icon } from './Icon';
import { COLORS } from '../constants/colors';
import { HintPressable, showHint, HINT_TOAST_MS } from './HintPressable';
import { hapticLight } from '../utils/haptics';
import { providerPlaceholderName } from '../utils/providerPlaceholderName';
import type { SlashCommand } from '../store/connection';
import type { Attachment } from '../utils/attachments';
import { formatFileSize } from '../utils/attachments';
import type { ActivityState } from '../store/session-activity';
import { formatComposerLozenge } from '@chroxy/store-core';
import { formatMcpPromptArguments } from '@chroxy/protocol';
import { composerPlaceholder, isNarrowWidth } from '../utils/sessionChromeLayout';


/** Minimum interactive target (Apple HIG), taken from real box size, not hitSlop (#9606). */
export const MIN_TAP_TARGET = 44;

/**
 * #9909 — the composer's round icon buttons (attach, camera, mic). The visible
 * circle stays small so the text field keeps most of a phone's width; hitSlop
 * inside the row's gap brings the target to MIN_TAP_TARGET.
 */
export const COMPOSER_ICON_SIZE = 36;
const COMPOSER_ICON_SLOP = (MIN_TAP_TARGET - COMPOSER_ICON_SIZE) / 2;
const ICON_HIT_SLOP = { top: COMPOSER_ICON_SLOP, bottom: COMPOSER_ICON_SLOP, left: COMPOSER_ICON_SLOP, right: COMPOSER_ICON_SLOP };

/**
 * #9909 — mic button colours per state. The idle mic is a neutral fill (not a
 * green that competes with Send) and every icon/fill pair keeps at least 3:1
 * contrast (WCAG 1.4.11), asserted in InputBarCompactComposer.test.tsx.
 */
const MIC_COLORS = {
  idle: { background: COLORS.backgroundCard, icon: COLORS.textPrimary },
  recording: { background: COLORS.accentRed, icon: COLORS.textPrimary },
  unavailable: { background: COLORS.backgroundCard, icon: COLORS.textMuted },
} as const;

// -- Props --

export interface PastedTextBlockChip {
  id: number;
  content: string;
}

/**
 * Imperative handle exposed via the InputBar ref (#5556 — input/stream
 * decoupling). InputBar owns the composer draft internally so that streaming
 * message re-renders in SessionScreen no longer re-render the TextInput on
 * every delta. SessionScreen reads/writes the draft through this handle for
 * the send path, voice-transcript merge, seed prompts (`@agent `), and
 * pasted-text marker stripping.
 *
 * `setValue` updates the internal draft WITHOUT firing `onChangeText`, so
 * programmatic writes (paste collapse, voice merge, marker strip) don't
 * recursively re-trigger the diff/paste-detection path. User keystrokes fire
 * `onChangeText(next, prev)` as before.
 */
export interface InputBarHandle {
  /** Focus the underlying TextInput. */
  focus: () => void;
  /** Read the current draft value. */
  getValue: () => string;
  /** Replace the draft programmatically (does NOT fire onChangeText). */
  setValue: (text: string) => void;
  /** Clear the draft (equivalent to setValue('')). */
  clear: () => void;
}

export interface InputBarProps {
  /**
   * Optional seed value. InputBar owns its draft internally; this prop only
   * supplies an initial value on mount. To change the draft after mount, use
   * the imperative ref (`setValue`/`clear`). Kept for back-compat and tests.
   */
  inputText?: string;
  /**
   * Fired on every user keystroke with the new value and the previous value.
   * The `prevText` arg lets the parent run paste-diff detection (#3797)
   * without holding the draft in its own render-scope state.
   */
  onChangeText: (text: string, prevText: string) => void;
  /** Observe every applied value, including silent writes, without paste/voice re-anchoring. */
  onValueChange?: (text: string) => void;
  onSend: () => void | boolean;
  onInterrupt: () => void;
  onKeyPress: (key: string) => void;
  onClearTerminal: () => void;
  enterToSend: boolean;
  onToggleEnterMode: () => void;
  isStreaming: boolean;
  /**
   * #6116 — `isBusy` (= the active session's `isIdle === false`) covers the
   * window after `agent_busy` but before `stream_start`, where the server is
   * processing but no text is streaming yet. A send during this window queues
   * (#6113), so the composer must show the same Stop + "Queue message"
   * affordance it shows while streaming — `isStreaming || isBusy` is the
   * "turn active" gate, matching the dashboard.
   */
  isBusy?: boolean;
  claudeReady: boolean;
  viewMode: 'chat' | 'terminal' | 'files' | 'system';
  hasTerminal: boolean;
  bottomPadding: number;
  disabled?: boolean;
  disabledPlaceholder?: string;
  /** Inhibit submission without disabling draft editing or attachments. */
  sendInhibited?: boolean;
  sendStatus?: string;
  /**
   * #9689 — why the composer is disabled while the app is not connected: store-core's
   * `deriveComposerDisabledReason`, the dashboard's sentence. Shown as visible text while
   * `disabled`, and read as the hint of the input and Send.
   */
  disabledReason?: string;
  /**
   * #9732 — why Stop is disabled while the app is not connected, worded for Stop (store-core's
   * `deriveStopDisabledReason`, the dashboard's sentences). Shown as visible text while a turn is
   * active and `disabled` is set. An interrupt that cannot reach the server is refused, never held
   * for a reconnect.
   */
  interruptStatus?: string;
  slashCommands?: SlashCommand[];
  /**
   * Chat redesign #6391 (mobile): current chat-activity state, used to tint the
   * composer's top hairline (idle = neutral; thinking/busy/waiting/error light
   * it up). Already derived + persisted in the store; SessionScreen passes the
   * primitive `.state` down. Mirrors the dashboard InputBar's data-activity-state.
   */
  activityState?: ActivityState;
  /**
   * Chat redesign #6391 composer state lozenge (Phase 1 deferred item): the
   * number of queue-while-processing follow-ups currently staged for this
   * session (SessionScreen's `queuedIds.size`, mirroring the dashboard).
   * Combined with `activityState` via the shared `formatComposerLozenge`
   * helper to render the top-left "◐ streaming · +N queued" badge; omitted
   * defaults to 0 (just drops the queued suffix).
   */
  queuedCount?: number;
  isRecognizing?: boolean;
  onMicPress?: () => void;
  speechUnavailable?: boolean;
  attachments?: Attachment[];
  onAttach?: () => void;
  onCamera?: () => void;
  onRemoveAttachment?: (id: string) => void;
  /** #3797 — chips for collapsed-paste blocks staged in the composer. */
  pastedTextBlocks?: PastedTextBlockChip[];
  /** #3797 — tap a chip to open the inspect modal. */
  onInspectPastedText?: (id: number) => void;
  /** #3797 — tap × on a chip to remove the chip and its inline marker. */
  onRemovePastedText?: (id: number) => void;
  /** #9909 — the active session's provider id, so the placeholder names the right agent. */
  provider?: string | null;
}

// Chat redesign #6391 (mobile): composer activity hairline — the top edge tints
// by chat-activity state, mirroring the dashboard InputBar's data-activity-state
// inset edge. idle keeps today's neutral border (no visible change at rest);
// only active states light up. Width stays 1px in every state → zero layout
// shift on transition. (RN has no inset box-shadow; recoloring the existing 1px
// top border is the faithful 1:1 port.)
const HAIRLINE_COLOR: Record<ActivityState, string> = {
  idle: COLORS.backgroundCard,
  thinking: COLORS.accentBlue,
  busy: COLORS.accentPurple,
  waiting: COLORS.accentOrange,
  // Dashboard parity: error uses the muted --text-error token, NOT a louder
  // alarm red, so the two clients don't drift (COLORS.textError '#e8a0a0' ===
  // the dashboard's --text-error).
  error: COLORS.textError,
};

// Chat redesign #6391 (slice 8 parity, mobile): slash commands group by source
// into Built-in / Project / User sections (mirrors the dashboard
// SlashCommandPicker). Unknown/future sources sort last and fall under "Other".
const SLASH_GROUP_LABEL: Record<string, string> = {
  builtin: 'Built-in',
  project: 'Project',
  user: 'User',
};
const SLASH_SOURCE_RANK: Record<string, number> = { builtin: 0, project: 1, user: 2 };

// -- Component --

export const InputBar = React.memo(forwardRef<InputBarHandle, InputBarProps>(function InputBar({
  inputText,
  onChangeText,
  onValueChange,
  onSend,
  onInterrupt,
  onKeyPress,
  onClearTerminal,
  enterToSend,
  onToggleEnterMode,
  isStreaming,
  isBusy = false,
  claudeReady,
  viewMode,
  hasTerminal,
  bottomPadding,
  disabled,
  disabledPlaceholder,
  sendInhibited = false,
  sendStatus,
  disabledReason,
  interruptStatus,
  slashCommands = [],
  activityState = 'idle',
  queuedCount = 0,
  isRecognizing,
  onMicPress,
  speechUnavailable,
  attachments = [],
  onAttach,
  onCamera,
  onRemoveAttachment,
  pastedTextBlocks = [],
  onInspectPastedText,
  onRemovePastedText,
  provider,
}, ref) {
  const a11yDisabled = disabled ? { disabled: true as const } : undefined;
  // #6116 — a turn is "active" while streaming OR while the server is busy
  // pre-stream (isBusy). Both states queue a send (#6113), so both show the
  // Stop button + "Queue message" affordance + follow-up placeholder.
  const turnActive = isStreaming || isBusy;
  // #9594: a long placeholder wraps beside the four buttons at 360dp.
  const { width: windowWidth } = useWindowDimensions();
  const narrow = isNarrowWidth(windowWidth);
  // #9909 — on a phone the chat composer keeps the text field wide: camera and
  // paperclip merge into one "+" button, and the Enter-mode toggle moves to a
  // long-press on Send (and stays in Settings > Input).
  const compactComposer = narrow && viewMode === 'chat';

  // #5556 — InputBar owns the composer draft internally so that streaming
  // re-renders in SessionScreen don't re-render the TextInput on every delta.
  // `inputText` is consumed once as an initial seed; subsequent changes flow
  // through user keystrokes (onChangeText) or the imperative ref.
  const [value, setValue] = useState(inputText ?? '');
  const textInputRef = useRef<TextInput>(null);

  // Keep a live ref to the current value so the imperative handle's getValue()
  // and the programmatic setValue() always read the freshest draft without
  // depending on a stale closure.
  const valueRef = useRef(value);
  const onValueChangeRef = useRef(onValueChange);
  onValueChangeRef.current = onValueChange;

  useImperativeHandle(ref, () => ({
    focus: () => textInputRef.current?.focus(),
    getValue: () => valueRef.current,
    setValue: (text: string) => {
      // Programmatic write — does NOT fire onChangeText, so paste detection /
      // voice merge / marker strip don't recurse back into the parent diff.
      valueRef.current = text;
      setValue(text);
      onValueChangeRef.current?.(text);
    },
    clear: () => {
      valueRef.current = '';
      setValue('');
      onValueChangeRef.current?.('');
    },
  }), []);

  // User keystrokes: update the internal draft and notify the parent with both
  // the new and previous values so it can run paste-diff detection (#3797)
  // without holding the draft itself.
  const handleChangeText = useCallback((next: string) => {
    const prev = valueRef.current;
    valueRef.current = next;
    setValue(next);
    onChangeText(next, prev);
    onValueChangeRef.current?.(valueRef.current);
  }, [onChangeText]);

  // Pulsing animation for recording state
  const pulseAnim = useRef(new Animated.Value(1)).current;
  useEffect(() => {
    if (isRecognizing) {
      const animation = Animated.loop(
        Animated.sequence([
          Animated.timing(pulseAnim, { toValue: 0.4, duration: 600, useNativeDriver: true }),
          Animated.timing(pulseAnim, { toValue: 1, duration: 600, useNativeDriver: true }),
        ]),
      );
      animation.start();
      return () => animation.stop();
    }
    pulseAnim.setValue(1);
  }, [isRecognizing, pulseAnim]);

  // #6118 — attach/camera stay available during an active turn (streaming or
  // busy). Since #5938 a mid-turn send QUEUES rather than being blocked, and the
  // queued-send path carries attachments — so a user must be able to compose a
  // full follow-up (text + files) while Claude is working. The old `!isStreaming`
  // hide only existed because sending was disabled mid-turn; that reason is gone.
  const showMicButton = viewMode === 'chat' && !disabled && (onMicPress || speechUnavailable);
  const showAttachButton = viewMode === 'chat' && !hasTerminal && !disabled && onAttach;
  const showCameraButton = viewMode === 'chat' && !hasTerminal && !disabled && onCamera;
  // The attach sheet already offers Take Photo, so one "+" covers both.
  const attachMenuAction = onAttach ?? onCamera;
  const showAttachMenu = compactComposer && (showAttachButton || showCameraButton) && attachMenuAction;
  const micState = !onMicPress ? 'unavailable' : isRecognizing ? 'recording' : 'idle';

  // #9909 — long-press Send flips the Enter-key mode on a phone, where the
  // toggle button no longer fits; the toast names the new mode.
  const sendAnchorRef = useRef<View>(null);
  const nextEnterModeHint = enterToSend ? 'Enter = new line' : 'Enter sends';
  const handleSendLongPress = useCallback(() => {
    onToggleEnterMode();
    hapticLight();
    const node = sendAnchorRef.current;
    if (!node || typeof node.measureInWindow !== 'function') return;
    node.measureInWindow((x, y, width, height) => {
      showHint(nextEnterModeHint, { x, y, width, height }, HINT_TOAST_MS);
    });
  }, [onToggleEnterMode, nextEnterModeHint]);
  const handleSendAccessibilityAction = useCallback((e: AccessibilityActionEvent) => {
    if (e.nativeEvent.actionName === 'toggleEnterMode') handleSendLongPress();
  }, [handleSendLongPress]);

  const sendBlocked = !!(disabled || sendInhibited);
  // #9689 — the visible line that explains why Send (and the input) cannot act right now.
  const composerBlockedReason = disabled ? disabledReason : sendInhibited ? sendStatus : undefined;
  // On a phone a blocked Send is announced through its enabled wrapper (below), so both carry
  // the same hint: the reason first, then the Enter-mode long-press.
  const sendHint = [
    composerBlockedReason,
    compactComposer ? `Long-press to switch: ${nextEnterModeHint}` : undefined,
  ].filter(Boolean).join(' ') || undefined;
  const sendButton = (
    <HintPressable
      style={[styles.sendButton, sendBlocked && styles.sendButtonDisabled]}
      onPress={onSend}
      onLongPress={compactComposer ? handleSendLongPress : undefined}
      disabled={sendBlocked}
      accessible={sendBlocked && compactComposer ? false : undefined}
      accessibilityRole="button"
      accessibilityLabel={turnActive ? 'Queue message' : 'Send message'}
      accessibilityHint={sendHint}
      accessibilityActions={compactComposer ? [{ name: 'toggleEnterMode', label: `Switch Enter key: ${nextEnterModeHint}` }] : undefined}
      onAccessibilityAction={compactComposer ? handleSendAccessibilityAction : undefined}
      accessibilityState={sendBlocked ? { disabled: true } : undefined}
      testID="chat-send-button"
    >
      <Icon name="arrowUp" size={20} color={COLORS.textPrimary} />
    </HintPressable>
  );

  // Filter slash commands based on current input (only when typing `/` at the start)
  const filteredCommands = useMemo(() => {
    if (viewMode !== 'chat' || !value.startsWith('/') || slashCommands.length === 0) return [];
    const query = value.slice(1).toLowerCase();
    const matched = query
      ? slashCommands.filter((cmd) => cmd.name.toLowerCase().includes(query))
      : slashCommands;
    // #6391: stable-sort by source so the dropdown renders clean Built-in /
    // Project / User sections (Array.sort is stable → order within a source is
    // preserved; unknown sources rank last → "Other"). Copy first so we never
    // mutate the store's slashCommands array.
    return [...matched].sort(
      (a, b) => (SLASH_SOURCE_RANK[a.source] ?? 99) - (SLASH_SOURCE_RANK[b.source] ?? 99),
    );
  }, [value, slashCommands, viewMode]);

  const showDropdown = filteredCommands.length > 0;

  // Chat redesign #6391 composer state lozenge (Phase 1 deferred item): the
  // same pure formatter the dashboard InputBar uses, so the two composer
  // twins can't drift on copy. `null` means "render nothing" (idle).
  const lozengeText = useMemo(
    () => formatComposerLozenge(activityState, queuedCount),
    [activityState, queuedCount],
  );

  return (
    <View style={[styles.inputContainer, { paddingBottom: bottomPadding, borderTopColor: HAIRLINE_COLOR[activityState] }]}>
      {/* Chat redesign #6391 (composer state lozenge, Phase 1): a small badge
          straddling the composer's top-left edge, mirroring the dashboard's
          `.input-bar-lozenge`. `position: relative` on `inputContainer` below
          anchors it; absolute positioning means it never affects the flex
          layout of the rows beneath it (zero layout shift in every state). */}
      {lozengeText && (
        <View
          style={[styles.lozenge, { borderColor: HAIRLINE_COLOR[activityState] }]}
          pointerEvents="none"
          testID="input-bar-lozenge"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
        >
          <Text style={[styles.lozengeText, { color: HAIRLINE_COLOR[activityState] }]}>{lozengeText}</Text>
        </View>
      )}
      {showDropdown && (
        <ScrollView
          style={styles.dropdown}
          keyboardShouldPersistTaps="handled"
          bounces={false}
        >
          {filteredCommands.map((cmd, i) => {
            // #6391: section header whenever the (sorted) source changes → clean
            // Built-in / Project / User groups. project rows stay badgeless (the
            // implicit default, per #3856); builtin/user get a chip.
            const showHeader = i === 0 || filteredCommands[i - 1].source !== cmd.source;
            const argumentHint = cmd.source === 'mcp' ? formatMcpPromptArguments(cmd.arguments, cmd.argumentCount) : '';
            return (
              <React.Fragment key={cmd.name}>
                {showHeader && (
                  <Text style={styles.dropdownGroupHeader} accessibilityRole="header">
                    {SLASH_GROUP_LABEL[cmd.source] ?? 'Other'}
                  </Text>
                )}
                <TouchableOpacity
                  style={styles.dropdownItem}
                  onPress={() => handleChangeText(`/${cmd.name} `)}
                  accessibilityRole="button"
                  accessibilityLabel={`Slash command ${cmd.name}`}
                >
                  <View style={styles.dropdownItemHeader}>
                    <Text style={styles.dropdownItemName}>/{cmd.name}</Text>
                    {cmd.source === 'builtin' && (
                      <Text style={[styles.dropdownItemBadge, styles.dropdownItemBadgeBuiltin]}>built-in</Text>
                    )}
                    {cmd.source === 'user' && (
                      <Text style={styles.dropdownItemBadge}>user</Text>
                    )}
                  </View>
                  {cmd.description ? (
                    <Text style={styles.dropdownItemDesc} numberOfLines={1}>{cmd.description}</Text>
                  ) : null}
                  {argumentHint ? <Text style={styles.dropdownItemDesc}>{argumentHint}</Text> : null}
                </TouchableOpacity>
              </React.Fragment>
            );
          })}
        </ScrollView>
      )}
      {viewMode === 'terminal' && hasTerminal && (
        <View style={styles.specialKeys}>
          {['Enter', 'Ctrl+C', 'Tab', 'Escape', 'ArrowUp', 'ArrowDown'].map((key) => (
            <TouchableOpacity
              key={key}
              style={styles.specialKey}
              onPress={() => onKeyPress(key)}
            >
              <Text style={styles.specialKeyText}>
                {key.replace('Arrow', '').replace('Ctrl+', '^')}
              </Text>
            </TouchableOpacity>
          ))}
          <TouchableOpacity
            style={styles.specialKey}
            onPress={onClearTerminal}
          >
            <Text style={styles.specialKeyText}>Clear</Text>
          </TouchableOpacity>
        </View>
      )}
      {pastedTextBlocks.length > 0 && (
        <ScrollView
          horizontal
          style={styles.pastedTextStrip}
          contentContainerStyle={styles.pastedTextStripContent}
          keyboardShouldPersistTaps="handled"
          showsHorizontalScrollIndicator={false}
          testID="pasted-text-strip"
        >
          {pastedTextBlocks.map((block) => {
            let lineCount = 1;
            for (let i = 0; i < block.content.length; i++) {
              if (block.content.charCodeAt(i) === 10) lineCount++;
            }
            const label = lineCount > 1
              ? `Pasted text #${block.id} · ${lineCount} lines`
              : `Pasted text #${block.id} · ${block.content.length} chars`;
            return (
              <TouchableOpacity
                key={block.id}
                style={styles.pastedTextChip}
                onPress={() => onInspectPastedText?.(block.id)}
                accessibilityRole="button"
                accessibilityLabel={`${label}. Tap to view the full pasted text.`}
                testID={`pasted-text-chip-${block.id}`}
              >
                <Text style={styles.pastedTextChipIcon} accessibilityElementsHidden>📋</Text>
                <Text style={styles.pastedTextChipLabel}>{label}</Text>
                {onRemovePastedText && (
                  <HintPressable
                    style={styles.pastedTextChipRemove}
                    onPress={() => onRemovePastedText(block.id)}
                    accessibilityRole="button"
                    accessibilityLabel={`Remove ${label}`}
                    testID={`pasted-text-chip-remove-${block.id}`}
                  >
                    <Icon name="close" size={12} color={COLORS.textPrimary} />
                  </HintPressable>
                )}
              </TouchableOpacity>
            );
          })}
        </ScrollView>
      )}
      {attachments.length > 0 && (
        <ScrollView
          horizontal
          style={styles.attachmentStrip}
          contentContainerStyle={styles.attachmentStripContent}
          keyboardShouldPersistTaps="handled"
          showsHorizontalScrollIndicator={false}
        >
          {attachments.map((att) => (
            <View key={att.id} style={styles.attachmentThumbWrap}>
              <View style={styles.attachmentThumb}>
                {att.type === 'image' ? (
                  <Image source={{ uri: att.uri }} style={styles.attachmentImage} />
                ) : (
                  <View style={styles.attachmentDoc}>
                    <Icon name="document" size={20} color={COLORS.textMuted} />
                    <Text style={styles.attachmentDocName} numberOfLines={1}>{att.name}</Text>
                  </View>
                )}
                <Text style={styles.attachmentSize}>{formatFileSize(att.size)}</Text>
              </View>
              {onRemoveAttachment && (
                <HintPressable
                  style={styles.attachmentRemove}
                  onPress={() => onRemoveAttachment(att.id)}
                  accessibilityRole="button"
                  accessibilityLabel={`Remove ${att.name}`}
                  testID={`attachment-remove-${att.id}`}
                >
                  <View style={styles.attachmentRemoveBadge}>
                    <Icon name="close" size={10} color={COLORS.textPrimary} />
                  </View>
                </HintPressable>
              )}
            </View>
          ))}
        </ScrollView>
      )}
      {sendStatus ? (
        <Text style={styles.sendStatus} accessibilityRole="text" testID="composer-send-status">
          {sendStatus}
        </Text>
      ) : null}
      {/* During a turn the Stop line below already says the server is unreachable. */}
      {disabled && disabledReason && !(turnActive && interruptStatus) ? (
        <Text style={styles.sendStatus} accessibilityRole="text" testID="composer-disabled-reason">
          {disabledReason}
        </Text>
      ) : null}
      {turnActive && disabled && interruptStatus ? (
        <Text style={styles.sendStatus} accessibilityRole="text" testID="composer-stop-status">
          {interruptStatus}
        </Text>
      ) : null}
      <View style={[styles.inputRow, compactComposer && styles.inputRowCompact]} testID="composer-input-row">
        {!compactComposer && (
          <HintPressable
            style={styles.enterModeToggle}
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
            accessibilityRole="button"
            accessibilityLabel={enterToSend ? 'Enter key sends message. Tap to switch to newline mode.' : 'Enter key inserts newline. Tap to switch to send mode.'}
            onPress={onToggleEnterMode}
            hint={enterToSend ? 'Enter sends' : 'Enter adds a new line'}
            // The tap flips the mode, so name the OPPOSITE of the current one.
            tapHint={() => (enterToSend ? 'Enter = new line' : 'Enter sends')}
            testID="enter-mode-toggle"
          >
            <Text style={styles.enterModeText}>{enterToSend ? ICON_RETURN : ICON_PARAGRAPH}</Text>
          </HintPressable>
        )}
        <TextInput
          ref={textInputRef}
          style={[styles.input, compactComposer && styles.inputCompact, !enterToSend && styles.inputMultiline, disabled && styles.inputDisabled]}
          placeholder={composerPlaceholder({ disabled: !!disabled, disabledPlaceholder, claudeReady: !!claudeReady, turnActive: !!turnActive, narrow, providerName: providerPlaceholderName(provider) })}
          placeholderTextColor={COLORS.textDim}
          value={value}
          onChangeText={handleChangeText}
          // When enterToSend is true, multiline is false and onSubmitEditing fires on Enter.
          // When enterToSend is false, multiline is true so onSubmitEditing never fires.
          // #5938 — Enter sends EVEN while streaming now; onSend routes a
          // mid-turn message to the outgoing queue (the send-while-busy path).
          onSubmitEditing={enterToSend && !disabled && !sendInhibited ? onSend : undefined}
          blurOnSubmit={false}
          multiline={!enterToSend}
          autoCapitalize={viewMode === 'chat' ? 'sentences' : 'none'}
          autoCorrect={viewMode === 'chat'}
          editable={!disabled}
          accessibilityState={a11yDisabled}
          accessibilityHint={disabled ? disabledReason : undefined}
          testID="chat-message-input"
        />
        {showAttachMenu ? (
          <HintPressable
            style={styles.iconButton}
            onPress={attachMenuAction}
            accessibilityRole="button"
            accessibilityLabel="Add attachment"
            hint="Attach a photo or file"
            hitSlop={ICON_HIT_SLOP}
            testID="composer-attach-menu"
          >
            <Icon name="plus" size={22} color={COLORS.textSecondary} />
          </HintPressable>
        ) : (
          <>
            {showCameraButton && (
              <HintPressable
                style={styles.iconButton}
                onPress={onCamera}
                accessibilityRole="button"
                accessibilityLabel="Take photo"
                hitSlop={ICON_HIT_SLOP}
                testID="composer-camera-button"
              >
                <Icon name="camera" size={20} color={COLORS.textSecondary} />
              </HintPressable>
            )}
            {showAttachButton && (
              <HintPressable
                style={styles.iconButton}
                onPress={onAttach}
                accessibilityRole="button"
                accessibilityLabel="Attach file"
                hitSlop={ICON_HIT_SLOP}
                testID="composer-attach-button"
              >
                <Icon name="paperclip" size={20} color={COLORS.textSecondary} />
              </HintPressable>
            )}
          </>
        )}
        {showMicButton && (
          <HintPressable
            style={[styles.iconButton, { backgroundColor: MIC_COLORS[micState].background }]}
            onPress={onMicPress ?? (() => {
              Alert.alert(
                'Voice Input Unavailable',
                'Speech recognition requires a dev build. Voice input is not available in Expo Go.',
              );
            })}
            accessibilityRole="button"
            accessibilityLabel={!onMicPress ? 'Voice input unavailable' : isRecognizing ? 'Stop voice input' : 'Start voice input'}
            hitSlop={ICON_HIT_SLOP}
            testID="composer-mic-button"
          >
            {/* The recording pulse is a ring around the button, so the icon
                and its fill never fade below their contrast (#9909). */}
            {isRecognizing && (
              <Animated.View pointerEvents="none" style={[styles.micPulseRing, { opacity: pulseAnim }]} testID="composer-mic-pulse" />
            )}
            <Icon name={micState === 'unavailable' ? 'micOff' : 'mic'} size={18} color={MIC_COLORS[micState].icon} />
          </HintPressable>
        )}
        {/* #5938/#6116 — during an active turn (streaming OR busy pre-stream),
            BOTH controls show: Stop interrupts the turn, Send queues a follow-up
            that flushes when the turn completes. When idle, only Send renders. */}
        {turnActive && (
          <HintPressable
            style={[styles.interruptButton, disabled && styles.interruptButtonDisabled]}
            onPress={onInterrupt}
            disabled={disabled}
            accessibilityRole="button"
            accessibilityLabel="Interrupt Claude"
            accessibilityHint={disabled ? interruptStatus : undefined}
            accessibilityState={a11yDisabled}
            testID="chat-stop-button"
          >
            <Icon name="stop" size={16} color={COLORS.textPrimary} />
          </HintPressable>
        )}
        <View ref={sendAnchorRef} collapsable={false}>
          {sendBlocked && compactComposer ? (
            // A disabled Pressable owns no responder, so the Enter-mode long-press and
            // accessibility action live on this enabled wrapper (a press does nothing).
            <Pressable
              onLongPress={handleSendLongPress}
              delayLongPress={500}
              accessible
              accessibilityRole="button"
              accessibilityLabel={turnActive ? 'Queue message' : 'Send message'}
              accessibilityHint={sendHint}
              accessibilityActions={[{ name: 'toggleEnterMode', label: `Switch Enter key: ${nextEnterModeHint}` }]}
              onAccessibilityAction={handleSendAccessibilityAction}
              accessibilityState={{ disabled: true }}
              testID="chat-send-enter-mode"
            >
              {sendButton}
            </Pressable>
          ) : sendButton}
        </View>
      </View>
    </View>
  );
}));

// -- Styles --

const styles = StyleSheet.create({
  inputContainer: {
    // #6391 composer lozenge: anchors the absolutely-positioned badge below
    // so it straddles this container's top edge without affecting the
    // flex layout of the rows inside it.
    position: 'relative',
    borderTopWidth: 1,
    borderTopColor: COLORS.backgroundCard,
    backgroundColor: COLORS.backgroundSecondary,
  },
  // #6391 composer state lozenge — mirrors the dashboard's
  // `.input-bar-lozenge`: a small pill straddling the composer's top-left
  // edge, colored per chat-activity state (matching HAIRLINE_COLOR so the
  // hairline and the lozenge read as one signal). `top`/`transform` place
  // its vertical center on the container's top border, same as the
  // dashboard's `transform: translateY(-50%)`.
  lozenge: {
    position: 'absolute',
    top: 0,
    left: 12,
    transform: [{ translateY: -9 }],
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 8,
    paddingVertical: 1,
    borderRadius: 999,
    borderWidth: 1,
    backgroundColor: COLORS.backgroundSecondary,
  },
  lozengeText: {
    fontSize: 11,
    fontWeight: '500',
  },
  dropdown: {
    maxHeight: 200,
    borderBottomWidth: 1,
    borderBottomColor: COLORS.borderPrimary,
  },
  dropdownGroupHeader: {
    color: COLORS.textMuted,
    fontSize: 11,
    fontWeight: '600',
    textTransform: 'uppercase',
    letterSpacing: 0.5,
    paddingHorizontal: 16,
    paddingTop: 8,
    paddingBottom: 4,
  },
  dropdownItem: {
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: COLORS.borderPrimary,
    minHeight: 44,
  },
  dropdownItemHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  dropdownItemName: {
    color: COLORS.accentBlue,
    fontSize: 15,
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
    fontWeight: '600',
  },
  dropdownItemBadge: {
    color: COLORS.textDim,
    fontSize: 11,
    backgroundColor: COLORS.backgroundCard,
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 4,
    overflow: 'hidden',
  },
  // #3856 parity: built-in commands get a distinct OUTLINED accent chip
  // (transparent bg + accent border/text) so the eye reads "locked provider
  // built-in, not your editable file" — mirrors the dashboard's
  // .slash-picker-badge-builtin. User/project use the flat chip above.
  dropdownItemBadgeBuiltin: {
    backgroundColor: 'transparent',
    borderWidth: 1,
    borderColor: COLORS.accentBlue,
    color: COLORS.accentBlue,
  },
  dropdownItemDesc: {
    color: COLORS.textMuted,
    fontSize: 13,
    marginTop: 2,
  },
  specialKeys: {
    flexDirection: 'row',
    padding: 8,
    gap: 8,
  },
  specialKey: {
    backgroundColor: COLORS.backgroundCard,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 4,
  },
  specialKeyText: {
    color: COLORS.textMuted,
    fontSize: 12,
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
  },
  attachmentStrip: {
    maxHeight: 80,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: COLORS.borderPrimary,
  },
  pastedTextStrip: {
    maxHeight: 64, // 44pt chip + 2 * 6 strip padding + hairline border
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: COLORS.borderPrimary,
  },
  pastedTextStripContent: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    gap: 6,
    alignItems: 'center',
  },
  pastedTextChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    minHeight: MIN_TAP_TARGET,
    paddingLeft: 10,
    paddingRight: 0, // the 44pt remove button sits flush with the chip's right edge
    paddingVertical: 0,
    borderRadius: 22,
    backgroundColor: COLORS.backgroundCard,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: COLORS.borderPrimary,
  },
  pastedTextChipIcon: {
    fontSize: 12,
  },
  pastedTextChipLabel: {
    color: COLORS.textPrimary,
    fontSize: 12,
  },
  pastedTextChipRemove: {
    marginLeft: 2,
    width: MIN_TAP_TARGET,
    height: MIN_TAP_TARGET,
    alignItems: 'center',
    justifyContent: 'center',
  },
  attachmentStripContent: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    gap: 8,
  },
  // Non-clipping wrapper: the 44pt remove pressable lives here (inside its
  // bounds) so touches are not clamped by the thumb's overflow: 'hidden'.
  attachmentThumbWrap: {
    width: 64,
    height: 64,
  },
  attachmentThumb: {
    width: 64,
    height: 64,
    borderRadius: 8,
    backgroundColor: COLORS.backgroundCard,
    overflow: 'hidden',
  },
  attachmentImage: {
    width: 64,
    height: 64,
    borderRadius: 8,
  },
  attachmentDoc: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 4,
  },
  attachmentDocName: {
    color: COLORS.textMuted,
    fontSize: 9,
    textAlign: 'center',
  },
  attachmentSize: {
    position: 'absolute',
    bottom: 2,
    right: 2,
    color: COLORS.textDim,
    fontSize: 8,
    backgroundColor: 'rgba(0,0,0,0.6)',
    paddingHorizontal: 3,
    paddingVertical: 1,
    borderRadius: 3,
    overflow: 'hidden',
  },
  attachmentRemove: {
    position: 'absolute',
    top: 0,
    right: 0,
    width: MIN_TAP_TARGET,
    height: MIN_TAP_TARGET,
    alignItems: 'flex-end',
    justifyContent: 'flex-start',
  },
  attachmentRemoveBadge: {
    width: 20,
    height: 20,
    borderRadius: 10,
    backgroundColor: COLORS.accentRed,
    alignItems: 'center',
    justifyContent: 'center',
  },
  inputRow: {
    flexDirection: 'row',
    padding: 12,
    paddingTop: 4,
    gap: 8,
    alignItems: 'center',
  },
  // #9909 — phone chat composer: a narrower edge inset gives the text field
  // its width back; the gap stays 8 so neighbouring hitSlops never overlap.
  inputRowCompact: {
    paddingHorizontal: 8,
  },
  sendStatus: {
    color: COLORS.textMuted,
    fontSize: 12,
    lineHeight: 17,
    paddingHorizontal: 12,
    paddingTop: 6,
  },
  enterModeToggle: {
    width: 28,
    height: 28,
    alignItems: 'center',
    justifyContent: 'center',
  },
  enterModeText: {
    color: COLORS.textDisabled,
    fontSize: 16,
  },
  input: {
    flex: 1,
    minWidth: 0,
    backgroundColor: COLORS.backgroundPrimary,
    borderRadius: 20,
    paddingHorizontal: 16,
    paddingVertical: 10,
    color: COLORS.textPrimary,
    fontSize: 16,
  },
  inputCompact: {
    paddingHorizontal: 12,
  },
  inputMultiline: {
    maxHeight: 100,
  },
  inputDisabled: {
    opacity: 0.5,
  },
  iconButton: {
    width: COMPOSER_ICON_SIZE,
    height: COMPOSER_ICON_SIZE,
    borderRadius: COMPOSER_ICON_SIZE / 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  micPulseRing: {
    position: 'absolute',
    top: -3,
    left: -3,
    right: -3,
    bottom: -3,
    borderRadius: COMPOSER_ICON_SIZE / 2 + 3,
    borderWidth: 2,
    borderColor: COLORS.accentRed,
  },
  sendButtonDisabled: {
    opacity: 0.4,
  },
  sendButton: {
    backgroundColor: COLORS.accentBlue,
    width: 48,
    height: 48,
    borderRadius: 24,
    alignItems: 'center',
    justifyContent: 'center',
  },
  interruptButton: {
    backgroundColor: COLORS.accentRed,
    width: 48,
    height: 48,
    borderRadius: 24,
    alignItems: 'center',
    justifyContent: 'center',
  },
  interruptButtonDisabled: {
    opacity: 0.4,
  },
});
