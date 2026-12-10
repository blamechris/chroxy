import React, { useCallback, useEffect, useRef } from 'react';
import {
  Pressable,
  View,
  Text,
  StyleSheet,
  useWindowDimensions,
  type PressableProps,
  type StyleProp,
  type ViewStyle,
  type GestureResponderEvent,
} from 'react-native';
import { create } from 'zustand';
import { COLORS } from '../constants/colors';
import { hapticLight } from '../utils/haptics';

// #9596 — long-press any icon-only button to see what it does.
//
// One shared wrapper (`HintPressable`) + one overlay (`HintHost`, mounted once
// at the app root). The wrapper reuses the button's existing
// `accessibilityLabel` as the hint text (an optional `hint` prop overrides it),
// so the strings live in one place. A long-press shows the hint and — because
// it is handled as `onLongPress` — suppresses the button's own `onPress`.

export const HINT_MAX_WIDTH = 260;
const HINT_GAP = 6;
const HINT_EDGE = 8;
/** Max time a hint stays up with no release (long-press held / tap toast). */
export const HINT_MAX_MS = 4000;
/** Linger after the finger lifts so the text is readable. */
export const HINT_LINGER_MS = 1200;
/** How long the "Enter sends" style tap toast stays. */
export const HINT_TOAST_MS = 1600;

export interface HintAnchor {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface HintState {
  text: string | null;
  anchor: HintAnchor | null;
  token: number;
  show: (text: string, anchor: HintAnchor) => number;
  hide: (token?: number) => void;
}

export const useHintStore = create<HintState>((set, get) => ({
  text: null,
  anchor: null,
  token: 0,
  show: (text, anchor) => {
    const token = get().token + 1;
    set({ text, anchor, token });
    return token;
  },
  hide: (token) => {
    if (token !== undefined && token !== get().token) return;
    set({ text: null, anchor: null });
  },
}));

let hideTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleHide(token: number, ms: number): void {
  // A stale token (a newer hint superseded it) must not replace the current hint's timer.
  if (token !== useHintStore.getState().token) return;
  if (hideTimer) clearTimeout(hideTimer);
  hideTimer = setTimeout(() => {
    hideTimer = null;
    useHintStore.getState().hide(token);
  }, ms);
}

/** Show a hint now, auto-hiding after `ms`. Returns the hint's token. */
export function showHint(text: string, anchor: HintAnchor, ms: number = HINT_MAX_MS): number {
  const token = useHintStore.getState().show(text, anchor);
  scheduleHide(token, ms);
  return token;
}

/** Resolve the text a HintPressable shows: explicit `hint`, else the a11y label. */
export function resolveHintText(hint: string | undefined, accessibilityLabel: string | undefined): string | null {
  const text = (hint ?? accessibilityLabel ?? '').trim();
  return text.length > 0 ? text : null;
}

export interface HintPressableProps extends Omit<PressableProps, 'style' | 'children'> {
  style?: StyleProp<ViewStyle>;
  children?: React.ReactNode;
  /** Opacity while pressed (TouchableOpacity parity). */
  activeOpacity?: number;
  delayLongPress?: number;
  /** Overrides the accessibilityLabel as the long-press hint text. */
  hint?: string;
  /**
   * Brief toast shown after a normal tap (e.g. the Enter-mode toggle names its
   * new mode). A function is evaluated at press time.
   */
  tapHint?: string | (() => string);
}

export function HintPressable({
  hint,
  tapHint,
  onLongPress,
  onPress,
  onPressOut,
  accessibilityLabel,
  children,
  style,
  activeOpacity = 0.6,
  ...rest
}: HintPressableProps) {
  const ref = useRef<View>(null);
  const tokenRef = useRef<number | null>(null);
  const toastTokenRef = useRef<number | null>(null);
  // Press-out can land before the async measure callback; track it so the
  // callback can schedule the linger-hide itself. mountedRef guards orphans.
  const releasedRef = useRef(false);
  const mountedRef = useRef(true);
  const text = resolveHintText(hint, accessibilityLabel);

  const withAnchor = useCallback((cb: (anchor: HintAnchor) => void) => {
    const node = ref.current;
    if (!node || typeof node.measureInWindow !== 'function') return;
    node.measureInWindow((x, y, width, height) => cb({ x, y, width, height }));
  }, []);

  const handleLongPress = useCallback((e: GestureResponderEvent) => {
    // A caller-supplied long-press action wins; never shadow it.
    if (onLongPress) { onLongPress(e); return; }
    if (!text) return;
    hapticLight();
    releasedRef.current = false;
    withAnchor((anchor) => {
      if (!mountedRef.current) return;
      const token = showHint(text, anchor);
      if (releasedRef.current) scheduleHide(token, HINT_LINGER_MS);
      else tokenRef.current = token;
    });
  }, [onLongPress, text, withAnchor]);

  const handlePress = useCallback((e: GestureResponderEvent) => {
    onPress?.(e);
    const toast = typeof tapHint === 'function' ? tapHint() : tapHint;
    if (toast) {
      withAnchor((anchor) => {
        if (mountedRef.current) toastTokenRef.current = showHint(toast, anchor, HINT_TOAST_MS);
      });
    }
  }, [onPress, tapHint, withAnchor]);

  const handlePressOut = useCallback((e: GestureResponderEvent) => {
    onPressOut?.(e);
    releasedRef.current = true;
    // Release dismisses a long-press hint (after a short readable linger).
    const token = tokenRef.current;
    if (token !== null) {
      tokenRef.current = null;
      scheduleHide(token, HINT_LINGER_MS);
    }
  }, [onPressOut]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      for (const token of [tokenRef.current, toastTokenRef.current]) {
        if (token !== null) useHintStore.getState().hide(token);
      }
    };
  }, []);

  return (
    <Pressable
      {...rest}
      ref={ref}
      style={({ pressed }) => [style, pressed && { opacity: activeOpacity }]}
      accessibilityLabel={accessibilityLabel}
      onPress={handlePress}
      // Only intercept long presses when there is something to do: Pressable
      // suppresses onPress once onLongPress fires.
      onLongPress={onLongPress || text ? handleLongPress : undefined}
      onPressOut={handlePressOut}
      delayLongPress={rest.delayLongPress ?? 500}
    >
      {children}
    </Pressable>
  );
}

/** Pure placement: centred over the anchor, clamped to the screen, flipped below near the top. */
export function computeHintPosition(
  anchor: HintAnchor,
  screen: { width: number; height: number },
): { left: number; top?: number; bottom?: number } {
  const width = Math.min(HINT_MAX_WIDTH, screen.width - HINT_EDGE * 2);
  const centre = anchor.x + anchor.width / 2;
  const left = Math.max(HINT_EDGE, Math.min(centre - width / 2, screen.width - width - HINT_EDGE));
  if (anchor.y < 72) return { left, top: anchor.y + anchor.height + HINT_GAP };
  return { left, bottom: screen.height - anchor.y + HINT_GAP };
}

/** Renders the active hint. Mount once, above the navigator. */
export function HintHost() {
  const text = useHintStore((s) => s.text);
  const anchor = useHintStore((s) => s.anchor);
  const screen = useWindowDimensions();
  if (!text || !anchor) return null;
  const pos = computeHintPosition(anchor, screen);
  const width = Math.min(HINT_MAX_WIDTH, screen.width - HINT_EDGE * 2);
  return (
    <View pointerEvents="none" style={StyleSheet.absoluteFill} testID="hint-host">
      <View style={[styles.slot, { width }, pos]}>
        <View style={styles.bubble} accessible={false} importantForAccessibility="no-hide-descendants">
          <Text style={styles.text} testID="hint-text">{text}</Text>
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  slot: { position: 'absolute', alignItems: 'center' },
  bubble: {
    backgroundColor: COLORS.backgroundCard,
    borderColor: COLORS.borderPrimary,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  text: { color: COLORS.textPrimary, fontSize: 13, textAlign: 'center' },
});
