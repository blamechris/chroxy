/**
 * TerminalView — React wrapper for xterm.js with direct DOM integration.
 *
 * Uses xterm.js as a direct npm import (not WebView like mobile).
 * FitAddon handles responsive sizing. Write batching coalesces
 * rapid writes into single xterm.write() calls.
 */
import { useEffect, useRef, useCallback } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'

export interface TerminalHandle {
  write: (data: string) => void
  clear: () => void
  fit: () => void
  /**
   * #8312 — the text currently selected in the terminal ('' when nothing is).
   * Read-only: it never touches the PTY. This is the one seam the "Send to
   * agent" action reads the selection through, so a test can stub it.
   */
  getSelection: () => string
}

export interface TerminalViewProps {
  className?: string
  initialData?: string
  onReady?: (handle: TerminalHandle) => void
  /**
   * #5835 (PR2): pin the terminal to a cols×rows grid and letterbox it (centered,
   * no FitAddon stretch). Used for the live claude-tui PTY mirror, whose server
   * PTY is a fixed grid — rendering at exactly that size keeps the mirror 1:1
   * faithful (the authenticity surface) instead of scaling the xterm to the pane
   * and misaligning the TUI's absolute cursor positioning. Omit for the normal
   * fit-to-pane behaviour.
   *
   * #5835 Phase 2: this is now DYNAMIC — when it changes (the server reports a new
   * authoritative size via terminal_size) the live terminal is resized in place,
   * preserving scrollback. Pair with `onMeasure` to drive the size from the pane.
   */
  fixedSize?: { cols: number; rows: number }
  /**
   * #5835 Phase 2: in mirror (fixedSize) mode, called with the cols×rows that
   * would fit the current pane (measured via FitAddon, never auto-applied) on
   * mount and whenever the pane resizes. The parent debounces/dedupes and asks
   * the server to resize the real PTY (terminal_resize); the authoritative size
   * comes back via `fixedSize`. No-op in normal fit-to-pane mode.
   */
  onMeasure?: (cols: number, rows: number) => void
  /**
   * #8254: whether the pane is actually on screen. A pane hidden with
   * `display: none` (the Terminal tab while the Chat tab is showing) must NOT
   * measure: FitAddon reads the container's COMPUTED width/height, and for an
   * element in a `display: none` subtree those are the specified `100%`, which
   * `parseInt` reads as 100px — a plausible-looking 10x6 grid that the server then
   * applied to the real PTY. Defaults to true; the owner of the show/hide flips it.
   * Becoming visible (or a change of `remeasureKey`) takes a fresh measurement.
   */
  visible?: boolean
  /**
   * #8254: change this to force a fresh measurement while visible — e.g. after a
   * reconnect, when the server has put the PTY back at its default size.
   */
  remeasureKey?: unknown
  /**
   * #5835 Phase 3: when true (mirror mode only), the terminal accepts keystrokes
   * and forwards them via `onInput` — true remote control. When false the mirror
   * stays read-only (an observer, or a non-claude-tui pane). Toggled at runtime
   * (xterm `disableStdin`) so a role change (primary↔observer) flips interactivity
   * without remounting / losing scrollback.
   */
  interactive?: boolean
  /**
   * #5835 Phase 3: called with raw terminal bytes for each keystroke (xterm
   * `onData`) when interactive. The parent forwards them to the server as
   * `terminal_input`. Only fires in mirror mode while interactive.
   */
  onInput?: (data: string) => void
  /**
   * #8312 — called whenever the selection changes, with whether the terminal now
   * has any selected text. Drives the "Send to agent" button.
   */
  onSelectionChange?: (hasSelection: boolean) => void
  /**
   * #8312 — asked first for every key event while the terminal has focus; return
   * true to keep xterm from handling it (so it never becomes PTY input). The
   * event still bubbles to the window-level shortcut dispatcher.
   */
  swallowKey?: (event: KeyboardEvent) => boolean
}

export const BATCH_INTERVAL = 50 // ms — coalesce rapid writes
const RESIZE_DEBOUNCE = 150 // ms — debounce resize/fit calls

/**
 * #8254: backstop floor for a pane measurement. The real guard is `visible`; this
 * stops any other collapsed/degenerate measurement from becoming a resize request.
 * Deliberately far below a usable terminal (the server clamps to 80x24 for
 * claude-tui) so a genuinely narrow pane is still reported and the server decides.
 */
export const MIN_MEASURE_COLS = 20
export const MIN_MEASURE_ROWS = 5

/** Safely call fit() — can throw when container is hidden or has zero size */
function safeFit(fit: FitAddon) {
  try { fit.fit() } catch { /* container not visible */ }
}

/** #9234 — proposeDimensions() runs synchronously inside React effects; an xterm
 *  internal throw there would reach the top-level ErrorBoundary. */
function safeProposeDimensions(fit: FitAddon) {
  try { return fit.proposeDimensions() } catch { return undefined }
}

export function TerminalView({ className, initialData, onReady, fixedSize, onMeasure, visible = true, remeasureKey, interactive = false, onInput, onSelectionChange, swallowKey }: TerminalViewProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const termRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const batchRef = useRef<string[]>([])
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const disposedRef = useRef(false)
  // #5835 Phase 2/3: keep the latest onMeasure/onInput callbacks in refs so the
  // mount-once effect's handlers always call the current ones (the parent recreates
  // the closures each render, but the terminal lifecycle is mount-once).
  const onMeasureRef = useRef(onMeasure)
  onMeasureRef.current = onMeasure
  const onInputRef = useRef(onInput)
  onInputRef.current = onInput
  const onSelectionChangeRef = useRef(onSelectionChange)
  onSelectionChangeRef.current = onSelectionChange
  const swallowKeyRef = useRef(swallowKey)
  swallowKeyRef.current = swallowKey
  // #8254: the latest `visible`, readable from the mount-once handlers, and the
  // mount-once effect's measurement routine, callable from the visibility effect.
  const visibleRef = useRef(visible)
  visibleRef.current = visible
  const measureRef = useRef<(() => void) | null>(null)
  // Whether this terminal is a fixed-size letterboxed mirror. Mode is fixed at
  // MOUNT — the xterm is constructed with mode-specific options (convertEol,
  // initial cols/rows) and the mount-once onResize handler closes over this — so
  // a caller must NOT toggle `fixedSize` between defined/undefined for a live
  // terminal (the size VALUE may change freely; that's the resize effect below).
  // The only consumer (MultiTerminalView) always passes a fixedSize.
  const isMirror = !!fixedSize

  const flush = useCallback(() => {
    if (disposedRef.current) {
      batchRef.current = []
      timerRef.current = null
      return
    }
    if (batchRef.current.length > 0 && termRef.current) {
      const data = batchRef.current.join('')
      batchRef.current = []
      termRef.current.write(data)
    }
    timerRef.current = null
  }, [])

  const write = useCallback((data: string) => {
    if (disposedRef.current) return
    batchRef.current.push(data)
    if (!timerRef.current) {
      timerRef.current = setTimeout(flush, BATCH_INTERVAL)
    }
  }, [flush])

  const clear = useCallback(() => {
    batchRef.current = []
    if (timerRef.current) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
    termRef.current?.clear()
  }, [])

  const fit = useCallback(() => {
    if (fitRef.current) safeFit(fitRef.current)
  }, [])

  const getSelection = useCallback(() => {
    if (disposedRef.current || !termRef.current) return ''
    try { return termRef.current.getSelection() } catch { return '' }
  }, [])

  useEffect(() => {
    if (!containerRef.current) return

    disposedRef.current = false

    const term = new Terminal({
      disableStdin: true,
      // A fixed-size mirror reproduces the server PTY's exact line layout, so
      // DON'T translate \n→\r\n (the PTY already emits the control bytes). For
      // the normal fit mode keep convertEol for plain text streams.
      convertEol: !fixedSize,
      scrollback: 5000,
      fontSize: 13,
      fontFamily: "'SF Mono', 'Fira Code', 'Cascadia Code', Menlo, Monaco, Consolas, monospace",
      ...(fixedSize ? { cols: fixedSize.cols, rows: fixedSize.rows } : {}),
      theme: {
        background: '#000000',
        foreground: '#e0e0e0',
        cursor: '#4a9eff',
        selectionBackground: '#4a9eff44',
      },
    })

    // #5835 (PR2): a fixedSize mirror renders at exactly cols×rows and is
    // centered/letterboxed by the container — it must NOT stretch the xterm to
    // the pane (that would make its grid disagree with the server PTY and
    // misrender the TUI). #5835 Phase 2: still load a FitAddon in mirror mode,
    // but ONLY to MEASURE the pane (proposeDimensions) — never fit() — so the
    // parent can drive the server PTY to the pane's size. fit() (auto-apply) is
    // still only for the normal fit-to-pane mode.
    const fitAddon = new FitAddon()
    term.loadAddon(fitAddon)
    term.open(containerRef.current)
    if (!fixedSize) safeFit(fitAddon)

    termRef.current = term
    // #5835 Phase 2 (Copilot review): the exposed fit() handle must be a NO-OP in
    // mirror mode — MultiTerminalView calls handle.fit() on tab switch, and now
    // that a FitAddon is always loaded (for measurement) that would stretch the
    // letterboxed mirror and break 1:1 PTY fidelity. Only publish the addon via
    // fitRef (which fit() uses) in normal fit-to-pane mode; measurement below uses
    // the local `fitAddon` directly, so it still works in mirror mode.
    fitRef.current = fixedSize ? null : fitAddon

    // #5835 Phase 3: forward keystrokes (true remote control). onData fires only
    // when stdin is enabled (the interactive effect below toggles disableStdin),
    // so an observer / non-interactive mirror never reaches here. Mirror mode only;
    // the normal read-only output pane has no input path.
    if (fixedSize) {
      term.onData((data) => onInputRef.current?.(data))
    }

    // #8312: selection reads and the shortcut are routed through refs so the
    // mount-once terminal always calls the current handlers.
    term.onSelectionChange(() => {
      if (disposedRef.current) return
      onSelectionChangeRef.current?.(term.hasSelection())
    })
    term.attachCustomKeyEventHandler((event) => {
      // false = xterm ignores the event (no bytes to the PTY); true = normal handling.
      if (event.type === 'keydown' && swallowKeyRef.current?.(event)) return false
      return true
    })

    // Write initial data if provided
    if (initialData) {
      term.write(initialData)
    }

    // Notify parent
    onReady?.({ write, clear, fit, getSelection })

    // Debounced resize handler — prevents excessive reflows during drag-resize.
    // Normal mode: fit() the xterm to the pane. #5835 Phase 2 mirror mode: MEASURE
    // the pane (proposeDimensions, no fit) and report the fitting cols×rows up so
    // the parent can drive the server PTY — the xterm itself is resized only when
    // the authoritative size comes back (the fixedSize effect below).
    let resizeTimer: ReturnType<typeof setTimeout> | null = null
    let resizeObserver: ResizeObserver | undefined
    // #8254: report the pane's fitting grid to the parent, but only from a pane that
    // is on screen and only when the grid is not degenerate (see `visible`).
    const measureAndReport = () => {
      if (disposedRef.current || !visibleRef.current) return
      const dims = safeProposeDimensions(fitAddon)
      if (dims && dims.cols >= MIN_MEASURE_COLS && dims.rows >= MIN_MEASURE_ROWS) {
        onMeasureRef.current?.(dims.cols, dims.rows)
      }
    }
    measureRef.current = isMirror ? measureAndReport : null
    const onResize = () => {
      if (disposedRef.current) return
      if (resizeTimer) clearTimeout(resizeTimer)
      resizeTimer = setTimeout(() => {
        if (disposedRef.current) return
        if (isMirror) {
          // Measure only — proposeDimensions returns the grid that fits the pane.
          measureAndReport()
        } else {
          safeFit(fitAddon)
        }
      }, RESIZE_DEBOUNCE)
    }

    window.addEventListener('resize', onResize)
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(onResize)
      resizeObserver.observe(containerRef.current)
    }
    // Mirror mode: take an initial measurement so the server can size the PTY to
    // the pane on first view (the ResizeObserver also fires on mount in most
    // browsers, but don't rely on it). Normal mode already fit() above.
    if (isMirror) measureAndReport()

    return () => {
      disposedRef.current = true
      window.removeEventListener('resize', onResize)
      resizeObserver?.disconnect()
      if (resizeTimer) clearTimeout(resizeTimer)
      if (timerRef.current) {
        clearTimeout(timerRef.current)
        timerRef.current = null
      }
      batchRef.current = []
      term.dispose()
      termRef.current = null
      fitRef.current = null
      measureRef.current = null
    }
    // Mount-once: onReady/initialData/write/clear are stable refs captured at
    // mount time. The terminal lifecycle is tied to the DOM container, not to
    // prop changes. Re-running this effect would destroy and recreate the
    // terminal instance, losing all scrollback.
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // #5835 Phase 2: when the authoritative mirror size changes (the server reports
  // a new terminal_size), resize the live xterm in place — preserving scrollback
  // and avoiding the mount-once teardown. Depend on the primitive cols/rows (not
  // the object identity) so a new {cols,rows} object with the same values is a
  // no-op. Normal fit-to-pane mode has no fixedSize and skips this.
  useEffect(() => {
    if (!fixedSize || disposedRef.current || !termRef.current) return
    try {
      termRef.current.resize(fixedSize.cols, fixedSize.rows)
    } catch { /* terminal not ready / disposed */ }
  }, [fixedSize?.cols, fixedSize?.rows]) // eslint-disable-line react-hooks/exhaustive-deps

  // #8254: a pane that was hidden when it last measured has nothing to report
  // until it is shown, and ResizeObserver only fires when the box actually changes
  // size. Take a fresh measurement when the pane becomes visible, and again when
  // the owner bumps `remeasureKey`. The first run is the mount, which the
  // mount-once effect already measured.
  const mountedRef = useRef(false)
  useEffect(() => {
    if (!mountedRef.current) {
      mountedRef.current = true
      return
    }
    if (visible) measureRef.current?.()
  }, [visible, remeasureKey])

  // #5835 Phase 3: toggle interactivity at runtime so a role change (primary↔
  // observer) flips the mirror between remote-control and read-only WITHOUT
  // remounting (which would lose scrollback). Only mirror mode (fixedSize) can be
  // interactive; the normal output pane and any non-interactive mirror stay
  // read-only (disableStdin = true).
  useEffect(() => {
    if (disposedRef.current || !termRef.current) return
    termRef.current.options.disableStdin = !(fixedSize && interactive)
    // Depend on the primitive cols/rows (mode is mount-fixed, so fixedSize
    // presence never changes) + interactive — consistent with the resize effect
    // above and avoids re-running on an unrelated new {cols,rows} object.
  }, [fixedSize?.cols, fixedSize?.rows, interactive]) // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div
      ref={containerRef}
      className={className}
      data-testid="terminal-container"
      // #5835 (PR2): letterbox a fixed-size mirror — center the 120×30 grid in
      // the pane, with scroll if the pane is smaller than the grid (faithful
      // beats wrap-distorted). Normal mode fills the pane for FitAddon.
      style={fixedSize
        ? { width: '100%', height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', overflow: 'auto', background: '#000000' }
        : { width: '100%', height: '100%' }}
    />
  )
}
