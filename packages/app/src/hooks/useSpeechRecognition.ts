import { useState, useEffect, useCallback, useRef } from 'react';
import { Alert } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import { getLocales } from 'expo-localization';

import type {
  ExpoSpeechRecognitionResultEvent,
  ExpoSpeechRecognitionErrorEvent,
  ExpoSpeechRecognitionOptions,
} from 'expo-speech-recognition';

// #4825: consolidated voice-input mode union lives in store-core so the
// mobile hook, dashboard hook, and both settings UIs share one declaration.
import type { VoiceInputMode } from '@chroxy/store-core';

// Dynamically resolve the native module — returns null in Expo Go
let SpeechModule: typeof import('expo-speech-recognition').ExpoSpeechRecognitionModule | null = null;
let useSpeechEvent: typeof import('expo-speech-recognition').useSpeechRecognitionEvent = (() => {}) as any;

try {
  const mod = require('expo-speech-recognition');
  SpeechModule = mod.ExpoSpeechRecognitionModule;
  useSpeechEvent = mod.useSpeechRecognitionEvent;
} catch {
  // Native module not available (Expo Go) — speech features disabled
}

const SPEECH_LANG_KEY = 'chroxy_speech_lang';

/** Get the persisted speech language, or the device default. */
export async function getSpeechLang(): Promise<string> {
  try {
    const stored = await SecureStore.getItemAsync(SPEECH_LANG_KEY);
    if (stored) return stored;
  } catch {
    // Ignore read errors
  }
  const locales = getLocales();
  return locales[0]?.languageTag ?? 'en-US';
}

/** Persist the speech language preference. */
export async function setSpeechLang(lang: string): Promise<void> {
  try {
    await SecureStore.setItemAsync(SPEECH_LANG_KEY, lang);
  } catch {
    // Ignore write errors (e.g., SecureStore unavailable)
  }
}

export interface UseSpeechRecognitionOptions {
  mode?: VoiceInputMode;
}

export interface UseSpeechRecognitionReturn {
  isRecognizing: boolean;
  transcript: string;
  error: string | null;
  isAvailable: boolean;
  startListening: () => Promise<void>;
  stopListening: () => void;
}

/**
 * Maximum consecutive restart attempts before continuous mode gives up.
 * Mirrors `MAX_CONTINUOUS_RESTARTS` in the dashboard's `useVoiceInput`.
 * Counter resets on each non-empty `result` event or fresh `startListening`.
 */
const MAX_CONTINUOUS_RESTARTS = 5;

/**
 * Longest a new start waits for the previous native attempt's `end` event
 * before leaving the mic idle. Native abort/stop dispatch asynchronously.
 */
const NATIVE_DRAIN_TIMEOUT_MS = 1500;

// A broken engine may never send `end`. Allow another start 10 seconds after
// abort so an owed end cannot block voice input forever (#9996).
const STALE_END_RECOVERY_MS = 10_000;

type DrainOutcome = 'ended' | 'timed-out' | 'unmounted';

/**
 * Errors that hard-stop continuous mode rather than letting the `end`
 * handler re-arm recognition. Mirrors `HARD_STOP_ERRORS` in the dashboard's
 * `useVoiceInput`. Without this set, an error event followed by an `end`
 * event would re-arm recognition while the UI state shows stopped — the
 * engine keeps the mic open silently with no UI feedback (Copilot finding
 * on #4813).
 *
 * - `'not-allowed'` / `'service-not-allowed'`: permission/availability —
 *   retrying would re-fail.
 * - `'audio-capture'`: mic hardware gone.
 * - `'aborted'`: user/system invoked `abort()`; restarting would race the
 *   teardown.
 * - `'interrupted'` (iOS): audio session interrupted by phone call/Siri;
 *   honour the system event and stop.
 * - `'language-not-supported'`: locale invalid — retrying re-throws.
 *
 * Soft errors (`no-speech`, `network`, `speech-timeout`, etc.) are left for
 * the `end` handler so continuous mode can re-arm across normal silence gaps.
 */
const HARD_STOP_ERRORS: ReadonlySet<string> = new Set([
  'not-allowed',
  'service-not-allowed',
  'audio-capture',
  'aborted',
  'interrupted',
  'language-not-supported',
]);

/**
 * Single source of truth for the option shape passed to
 * `SpeechModule.start()`. Both the fresh user-initiated start (`startListening`)
 * and the continuous-mode silence-restart branch in the `end` handler call
 * this helper so a future option addition (`continuous`, `sampleRate`, etc.)
 * can't apply to one site and silently miss the other (#4827).
 */
export function buildStartOptions(lang: string): ExpoSpeechRecognitionOptions {
  return {
    lang,
    interimResults: true,
    contextualStrings: ['Claude', 'Chroxy'],
  };
}

export function useSpeechRecognition(
  options: UseSpeechRecognitionOptions = {},
): UseSpeechRecognitionReturn {
  const mode: VoiceInputMode = options.mode ?? 'auto-pause';

  const [isRecognizing, setIsRecognizing] = useState(false);
  const [transcript, setTranscript] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [isAvailable, setIsAvailable] = useState(false);

  // Continuous-mode restart bookkeeping. `userStoppedRef` flips true when
  // `stopListening()` or unmount fires so the `end` handler can distinguish a
  // user-initiated stop from a silence-triggered one. `restartCountRef` bounds
  // the retry loop — counter resets on a real (non-empty) transcript or on a
  // fresh `startListening()` call.
  const userStoppedRef = useRef<boolean>(false);
  const restartCountRef = useRef<number>(0);
  const modeRef = useRef<VoiceInputMode>(mode);
  modeRef.current = mode;

  // Track whether the component is still mounted
  const mountedRef = useRef(true);

  // Identity of the newest start/cancel. Every `startListening` call captures
  // its own token and every await continuation re-checks it, so a stop or a
  // newer start invalidates all older pending starts. A shared boolean flag
  // cannot do this: a later start resets it and would re-authorise a start
  // that was already cancelled (#9950).
  const startGenerationRef = useRef(0);

  // Track whether a recogniser session is currently in-flight. Mirrors
  // `isRecognizing` state but stays synchronous so the `startListening`
  // prior-teardown branch (#4826) and the `end` handler don't race against a
  // pending React state update. Set true when `start()` is called (fresh
  // start or continuous-mode re-arm), cleared when the session ends or is
  // explicitly torn down.
  const inFlightRef = useRef<boolean>(false);

  // #9950 — native attempt identity. The native module delivers events in
  // order and offers no per-attempt token, so a replaced attempt's trailing
  // `result`/`error`/`end` could be mistaken for the next attempt's. True from
  // native `start()` until that attempt's `end`. While a new start is waiting
  // for it (`drainingRef`), the handlers ignore `result`/`error` and treat the
  // `end` purely as the drain signal. A timeout leaves that end owed and
  // prevents a new native start until it arrives or recovery expires.
  const nativeActiveRef = useRef<boolean>(false);
  const drainingRef = useRef<boolean>(false);
  const staleEndPendingRef = useRef(false);
  const abortedAtRef = useRef<number | null>(null);
  const drainTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const drainWaitersRef = useRef<Array<(outcome: DrainOutcome) => void>>([]);
  // Restore idle and release every waiter, including on timeout or unmount.
  // A timeout does not prove the native attempt ended: keep its events inert
  // and tell waiting starts to bail rather than overlap that attempt.
  const settleDrain = useCallback((outcome: DrainOutcome) => {
    if (drainTimerRef.current) {
      clearTimeout(drainTimerRef.current);
      drainTimerRef.current = null;
    }
    nativeActiveRef.current = false;
    drainingRef.current = false;
    staleEndPendingRef.current = outcome === 'timed-out';
    if (outcome !== 'timed-out') abortedAtRef.current = null;
    inFlightRef.current = false;
    if (mountedRef.current) setIsRecognizing(false);
    const waiters = drainWaitersRef.current;
    drainWaitersRef.current = [];
    for (const wake of waiters) wake(outcome);
  }, []);
  const beginDrain = useCallback(() => {
    drainingRef.current = true;
    if (!drainTimerRef.current) {
      drainTimerRef.current = setTimeout(() => settleDrain('timed-out'), NATIVE_DRAIN_TIMEOUT_MS);
    }
  }, [settleDrain]);

  useEffect(() => {
    if (SpeechModule) {
      try {
        setIsAvailable(SpeechModule.isRecognitionAvailable());
      } catch {
        setIsAvailable(false);
      }
    }
  }, []);

  useSpeechEvent('result', (event: ExpoSpeechRecognitionResultEvent) => {
    if (drainingRef.current || staleEndPendingRef.current) return;
    const text = event.results[0]?.transcript;
    if (text) {
      setTranscript(text);
      // #4789 mirror: only reset the restart counter on real speech so a
      // wedged engine that emits empty `result` events can't bypass the cap.
      if (text.trim().length > 0) {
        restartCountRef.current = 0;
      }
    }
  });

  useSpeechEvent('end', () => {
    // Replaced attempt finished: wake the waiting start, change nothing else.
    if (drainingRef.current || staleEndPendingRef.current) {
      settleDrain('ended');
      return;
    }
    nativeActiveRef.current = false;
    // Continuous mode: silence-triggered end re-arms recognition unless the
    // user explicitly stopped (or unmounted) and we're still under the
    // restart cap. The mic stays lit during the restart blip so the UI
    // doesn't flicker.
    //
    // #4851 defence-in-depth: also gate on `inFlightRef.current`. The
    // start-path prior-teardown branch (#4826) calls `SpeechModule.abort()`
    // synchronously, but native engines queue the resulting `onend`
    // asynchronously. The sync block then resets
    // `userStoppedRef = false` for the fresh session BEFORE the queued
    // `onend` fires, so the prior session's late `end` event would
    // otherwise satisfy every re-arm condition (continuous + !userStopped +
    // mounted + counter<cap) and start a stale recogniser on top of the
    // new one — the same dual-mic window the dashboard #4789 fix closed via
    // handler nulling. The teardown branch clears `inFlightRef.current`
    // before the new session calls `start()`, so this gate causes the
    // queued stale `end` to exit cleanly. The fresh session re-arms
    // `inFlightRef.current = true` after its own `start()`, so subsequent
    // legitimate silence-triggered ends still re-arm normally.
    if (
      modeRef.current === 'continuous' &&
      !userStoppedRef.current &&
      mountedRef.current &&
      inFlightRef.current &&
      restartCountRef.current < MAX_CONTINUOUS_RESTARTS &&
      SpeechModule
    ) {
      restartCountRef.current += 1;
      try {
        // Re-arm the SAME recogniser session — no permission re-prompt, no
        // lang re-read. `startListening()` is reserved for fresh user-initiated
        // sessions; this path keeps `isRecognizing` true. Options must match
        // the fresh-start path byte-for-byte (#4827) — both routes call
        // `buildStartOptions` so a new option can't drift between sites.
        SpeechModule.start(buildStartOptions(lastLangRef.current ?? 'en-US'));
        nativeActiveRef.current = true;
        inFlightRef.current = true;
        return;
      } catch {
        // Engine may still be in the tail of the previous session; fall
        // through to clear the mic.
      }
    }
    inFlightRef.current = false;
    setIsRecognizing(false);
  });

  useSpeechEvent('error', (event: ExpoSpeechRecognitionErrorEvent) => {
    if (drainingRef.current || staleEndPendingRef.current) return;
    // Don't treat abort as a user-visible error
    if (event.error !== 'aborted') {
      setError(event.message || event.error);
    }
    // Hard errors must suppress the continuous-mode `end` restart branch.
    // Without flipping `userStoppedRef`, an error event followed by an
    // `end` event (the spec-mandated sequence) would let the restart path
    // re-arm recognition while the UI shows stopped — the engine would
    // silently hold the mic with no UI to release it (Copilot finding on
    // #4813). Mirrors the dashboard's `onerror` hard-stop branch.
    if (HARD_STOP_ERRORS.has(event.error)) {
      userStoppedRef.current = true;
      inFlightRef.current = false;
      setIsRecognizing(false);
      return;
    }
    // Soft error in continuous mode (no-speech, network, speech-timeout):
    // leave `isRecognizing` true and let the subsequent `end` event decide
    // whether to re-arm. The restart branch in the `end` handler does NOT
    // touch `isRecognizing` — it relies on the flag already being true — so
    // flipping false here would briefly clear the mic icon during the
    // restart blip with nothing to set it back (#4829). Mirrors the
    // dashboard `useVoiceInput.onerror` behaviour.
    //
    // #4851: also leave `inFlightRef.current = true` in continuous mode so
    // the subsequent `end` event's new `inFlightRef` gate doesn't suppress
    // the legitimate soft-error→restart cycle. The session is logically
    // still in-flight pending the re-arm; only auto-pause / hard-error
    // paths clear it.
    if (modeRef.current === 'continuous') return;
    inFlightRef.current = false;
    setIsRecognizing(false);
  });

  // Cache the last resolved language so the silence-restart path doesn't
  // re-await SecureStore on every silence gap.
  const lastLangRef = useRef<string | null>(null);

  // Abort on unmount — also detach the continuous-mode restart guard so the
  // engine's post-abort `end` event can't re-arm against an unmounted owner.
  // Mirrors the #4789 fix pattern from the dashboard.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      startGenerationRef.current += 1;
      userStoppedRef.current = true;
      inFlightRef.current = false;
      settleDrain('unmounted');
      SpeechModule?.abort();
    };
  }, [settleDrain]);

  const startListening = useCallback(async () => {
    if (!SpeechModule) return;

    setError(null);
    setTranscript('');
    // This call's identity; supersedes every older pending start.
    const generation = ++startGenerationRef.current;
    const isCurrent = () => mountedRef.current && startGenerationRef.current === generation;

    // #4826 / #4789 parity: tear down any prior in-flight recogniser BEFORE
    // resetting the fresh-session bookkeeping. A double-tap on the mic (or
    // gesture + voice-command racing) can land a second `startListening` on
    // top of an active session. Without this guard, the prior session's
    // queued `onend` would arrive after we reset `userStoppedRef = false` /
    // `restartCountRef = 0` below and re-arm continuous mode against the new
    // session's bookkeeping — the dual-mic window the dashboard #4789 fix
    // closed in its start path. `userStoppedRef = true` BEFORE `abort()` so
    // the prior session's `end` handler sees the stop flag and exits cleanly.
    if (inFlightRef.current || nativeActiveRef.current) {
      userStoppedRef.current = true;
      // #9950: the replaced attempt's events are inert from here until its
      // `end` arrives, even if permission or language resolution takes time.
      // The bounded wait starts only after those awaits have finished.
      if (nativeActiveRef.current) {
        drainingRef.current = true;
        if (abortedAtRef.current === null) abortedAtRef.current = Date.now();
      }
      try {
        SpeechModule.abort();
      } catch {
        // Engine may already be tearing down; safe to ignore.
      }
      inFlightRef.current = false;
    }

    // Fresh user-initiated start: reset continuous bookkeeping so prior
    // session's user-stop or restart-counter doesn't carry over.
    userStoppedRef.current = false;
    restartCountRef.current = 0;

    try {
      const { granted } = await SpeechModule.requestPermissionsAsync();

      // Unmounted, stopped or superseded while awaiting permission: bail out
      if (!isCurrent()) return;

      if (!granted) {
        Alert.alert(
          'Permissions Required',
          'Microphone and speech recognition permissions are needed for voice input. Please enable them in Settings.',
        );
        return;
      }

      const lang = await getSpeechLang();

      // Unmounted, stopped or superseded while awaiting language: bail out
      if (!isCurrent()) return;

      if (
        (nativeActiveRef.current || drainingRef.current || staleEndPendingRef.current) &&
        abortedAtRef.current !== null &&
        Date.now() - abortedAtRef.current >= STALE_END_RECOVERY_MS
      ) {
        settleDrain('ended');
      }

      // #9950 / #9996: wait for the prior native end, including one still owed
      // after a timeout, unless the recovery valve above has expired.
      if (nativeActiveRef.current || staleEndPendingRef.current) {
        beginDrain();
        const outcome = await new Promise<DrainOutcome>((resolve) => { drainWaitersRef.current.push(resolve); });
        if (!isCurrent() || outcome !== 'ended') return;
      }

      lastLangRef.current = lang;
      SpeechModule.start(buildStartOptions(lang));
      nativeActiveRef.current = true;
      inFlightRef.current = true;
      setIsRecognizing(true);
    } finally {
      // An early exit before the bounded wait still owes the aborted end.
      // Reuse timeout settlement so events stay inert and recovery can run.
      if (drainingRef.current && !drainTimerRef.current) settleDrain('timed-out');
    }
  }, [beginDrain, settleDrain]);

  const stopListening = useCallback(() => {
    // Invalidate every start still awaiting permission or language.
    startGenerationRef.current += 1;
    // Mark the stop as user-initiated BEFORE invoking engine stop so the
    // silence-restart path in `end` sees the flag and exits cleanly rather
    // than re-arming a session the user just cancelled.
    userStoppedRef.current = true;
    inFlightRef.current = false;
    SpeechModule?.stop();
  }, []);

  return {
    isRecognizing,
    transcript,
    error,
    isAvailable,
    startListening,
    stopListening,
  };
}
