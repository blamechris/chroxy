/**
 * MultiTerminalView — manages per-session xterm.js terminals.
 *
 * Each session gets its own TerminalView that persists for the session's
 * lifetime. Hidden tabs use display:none (no destroy/recreate), so scroll
 * position and content are preserved across tab switches.
 *
 * On session switch: hide old → show new → fitAddon.fit().
 */
import { useEffect, useRef, useCallback, useState } from 'react'
import { CLAUDE_TUI_PTY_SIZE, USER_SHELL_PROVIDER } from '@chroxy/protocol'
import { TerminalView, type TerminalHandle } from './TerminalView'
import { TerminalSendToAgent } from './TerminalSendToAgent'
import { useConnectionStore } from '../store/connection'
import { getSharedShortcutRegistry } from '../shortcuts/useShortcutRegistry'
import { formatBindingForDisplay } from '../shortcuts/registry'
import { isMacPlatform } from '../utils/platform'
import { hasSelectionText, resolveExcerptTargets, type ExcerptCandidate } from '../lib/terminal-excerpt'

/** The registry id of the "Send to agent" shortcut (#8312). */
export const SEND_SELECTION_SHORTCUT_ID = 'terminal.sendSelection'

// #5835 (PR2): the live claude-tui PTY mirror is a fixed grid server-side
// (claude-tui-session.js spawns the PTY at CLAUDE_TUI_PTY_SIZE). The Output pane
// is claude-tui-only, so render every terminal here at that exact size,
// letterboxed, to keep the mirror 1:1 faithful. Single-sourced from @chroxy/
// protocol (#5839) so server + dashboard can't drift.
//
// #5835 Phase 2: the size is now DYNAMIC — the server reports the authoritative
// grid per session via terminal_size (stored on sessionStates[id].terminalSize),
// and the viewer measures its pane and asks the server to resize the real PTY
// (terminal_resize). MIRROR_DEFAULT is just the pre-terminal_size fallback.
const MIRROR_DEFAULT = CLAUDE_TUI_PTY_SIZE

/** What the "Send to agent" action reports back: added, or refused with a reason to show. */
export type SendSelectionResult = { ok: true } | { ok: false; reason: string }

export interface MultiTerminalViewProps {
  /** Name, provider and activity are used to pick where a terminal selection can be sent (#8312). */
  sessions: (Pick<ExcerptCandidate, 'sessionId'> & Partial<ExcerptCandidate>)[]
  activeSessionId: string | null
  className?: string
  /**
   * #8254: whether the terminal view is the tab on screen. The parent keeps this
   * component mounted (display: none) while another tab such as Chat is showing,
   * and a hidden pane must never ask the server to resize the real PTY — it
   * measures a collapsed box. Defaults to true.
   */
  visible?: boolean
  /**
   * #8312 — add the selected text of `sourceSessionId`'s terminal to
   * `targetSessionId`'s composer as an excerpt chip. The caller owns the composer;
   * this only reads the selection and reports the outcome. It sends nothing and
   * writes nothing to any PTY. Omit to hide the "Send to agent" action.
   */
  onSendSelection?: (args: {
    sourceSessionId: string
    targetSessionId: string
    selection: string
    terminalName: string
  }) => SendSelectionResult
  /**
   * #8312 — receives the action the keyboard shortcut runs (null on unmount). It
   * returns true when it handled the key (there was a selection to send).
   */
  registerSendSelection?: (run: (() => boolean) | null) => void
}

export function MultiTerminalView({ sessions, activeSessionId, className, visible = true, onSendSelection, registerSendSelection }: MultiTerminalViewProps) {
  const handlesRef = useRef(new Map<string, TerminalHandle>())
  const setTerminalWriteCallback = useConnectionStore(s => s.setTerminalWriteCallback)
  const requestTerminalResize = useConnectionStore(s => s.requestTerminalResize)
  // #6313: manual "refresh terminal" — forces the server to repaint the live PTY
  // if the viewer notices a desynced grid (a backpressure-dropped frame the
  // stateless mirror can't otherwise recover).
  const requestTerminalResync = useConnectionStore(s => s.requestTerminalResync)
  const sendTerminalInput = useConnectionStore(s => s.sendTerminalInput)
  // #5835 Phase 2: per-session authoritative sizes (server terminal_size). Reads
  // the whole map so a size change re-renders and the new fixedSize flows to the
  // affected TerminalView (which resizes its xterm in place).
  const sessionStates = useConnectionStore(s => s.sessionStates)

  // Track whether active session has terminal data for empty state
  const activeBuffer = useConnectionStore(s => {
    if (!activeSessionId) return ''
    return s.sessionStates[activeSessionId]?.terminalRawBuffer || ''
  })

  // #5835 Phase 2: forward a pane measurement to the server as a resize request.
  // Only the ACTIVE (visible) session drives the shared PTY — hidden panes are
  // display:none and measure 0, but guard on live activeSessionId anyway. Dedupe
  // identical sizes so we don't re-send the same grid (the server also no-ops an
  // unchanged size, but this saves the round trip). TerminalView already debounces
  // the measurement itself.
  const lastSentRef = useRef(new Map<string, string>())
  // #8254: the latest `visible`, for the stable measure callback.
  const visibleRef = useRef(visible)
  visibleRef.current = visible
  const connectionPhase = useConnectionStore(s => s.connectionPhase)
  // #8254: the server puts the PTY back at its default size when the last viewer
  // of its terminal leaves (leaving this tab, or the socket dropping). The size we
  // sent before is then stale, so forget it: otherwise coming back with the same
  // pane size would be deduped away and the PTY would stay at the default.
  useEffect(() => {
    if (!visible || connectionPhase !== 'connected') lastSentRef.current.clear()
  }, [visible, connectionPhase])
  // #8254: the same goes for a session that stops being the active one. Switching
  // A -> B on the Output tab unsubscribes A's mirror, and the server puts A's PTY
  // back at the default; coming back to A measures the same pane size, which the
  // dedupe would drop. Keep only the active session's entry.
  useEffect(() => {
    for (const id of [...lastSentRef.current.keys()]) {
      if (id !== activeSessionId) lastSentRef.current.delete(id)
    }
  }, [activeSessionId])
  const handleMeasure = useCallback((sessionId: string, cols: number, rows: number) => {
    // #8254: only the terminal tab that is actually on screen sizes the PTY.
    if (!visibleRef.current) return
    const state = useConnectionStore.getState()
    if (state.activeSessionId !== sessionId) return
    // Include the session's authority role in the dedupe key (Copilot review): if
    // we measured while an observer (the server ignored the resize) and later
    // become primary/unclaimed, the role flips and the same grid re-sends — so
    // claiming primary takes effect without needing a pane-size change.
    const role = state.sessionStates[sessionId]?.sessionRole ?? 'none'
    const key = `${cols}x${rows}@${role}`
    if (lastSentRef.current.get(sessionId) === key) return
    lastSentRef.current.set(sessionId, key)
    requestTerminalResize(sessionId, cols, rows)
  }, [requestTerminalResize])

  // #5835 Phase 3: forward a keystroke from a terminal to the server. Only the
  // ACTIVE (visible, focusable) session can emit onData, but guard on live
  // activeSessionId anyway. Role gating happens upstream (TerminalView's
  // `interactive` disables stdin for an observer, so onData never fires), and the
  // server is the final authority — this is the thin forwarding seam.
  const handleInput = useCallback((sessionId: string, data: string) => {
    if (useConnectionStore.getState().activeSessionId !== sessionId) return
    sendTerminalInput(sessionId, data)
  }, [sendTerminalInput])

  // Get initial data for a session from the store (one-time, at mount)
  const getInitialData = useCallback((sessionId: string) => {
    const state = useConnectionStore.getState()
    const ss = state.sessionStates[sessionId]
    return ss?.terminalRawBuffer || ''
  }, [])

  // Wire the active session's terminal to the store write callback
  useEffect(() => {
    if (!activeSessionId) return
    const handle = handlesRef.current.get(activeSessionId)
    if (handle) {
      setTerminalWriteCallback(handle.write)
      handle.fit()
    }
    return () => { setTerminalWriteCallback(null) }
  }, [activeSessionId, setTerminalWriteCallback])

  const handleReady = useCallback((sessionId: string, handle: TerminalHandle) => {
    handlesRef.current.set(sessionId, handle)
    // Use getState() for a fresh read — avoids stale closure from TerminalView's mount-once effect
    const currentActive = useConnectionStore.getState().activeSessionId
    if (sessionId === currentActive) {
      setTerminalWriteCallback(handle.write)
      handle.fit()
    }
  }, [setTerminalWriteCallback])

  // Clean up handles + last-sent sizes for removed sessions
  useEffect(() => {
    const currentIds = new Set(sessions.map(s => s.sessionId))
    for (const id of handlesRef.current.keys()) {
      if (!currentIds.has(id)) {
        handlesRef.current.delete(id)
      }
    }
    for (const id of lastSentRef.current.keys()) {
      if (!currentIds.has(id)) {
        lastSentRef.current.delete(id)
      }
    }
  }, [sessions])

  // #5835 Phase 3: the active session is read-only iff this client observes it
  // (another device holds primary) — same predicate as each pane's `interactive`,
  // named once for the badge.
  const activeIsObserver = !!activeSessionId && sessionStates[activeSessionId]?.sessionRole === 'observer'

  // #8312 — "Send to agent". `selectedText` records, per session, whether the
  // terminal holds non-blank selected text (the button shows only then).
  const [selectedText, setSelectedText] = useState<Record<string, boolean>>({})
  const [menuOpen, setMenuOpen] = useState(false)
  const [sendStatus, setSendStatus] = useState<string | null>(null)
  const selectedRef = useRef(selectedText)
  selectedRef.current = selectedText
  const sessionsRef = useRef(sessions)
  sessionsRef.current = sessions
  const activeIdRef = useRef(activeSessionId)
  activeIdRef.current = activeSessionId
  const visibleSendRef = useRef(visible && !!onSendSelection)
  visibleSendRef.current = visible && !!onSendSelection

  const handleSelectionChange = useCallback((sessionId: string) => {
    const text = handlesRef.current.get(sessionId)?.getSelection?.() ?? ''
    const has = hasSelectionText(text)
    setSelectedText(prev => (prev[sessionId] === has ? prev : { ...prev, [sessionId]: has }))
    setSendStatus(null)
    if (!has) setMenuOpen(false)
  }, [])

  // The selection belongs to the session it was made in: another session's tab
  // never inherits an open menu or a stale refusal.
  useEffect(() => {
    setMenuOpen(false)
    setSendStatus(null)
  }, [activeSessionId])

  const targetsFor = useCallback((sessionId: string) => {
    const all = sessionsRef.current.map(s => ({ ...s, name: s.name ?? s.sessionId }))
    const source = all.find(s => s.sessionId === sessionId) ?? { sessionId, name: sessionId }
    return resolveExcerptTargets(source, all, USER_SHELL_PROVIDER)
  }, [])

  const submitSelection = useCallback((targetSessionId: string) => {
    const sourceId = activeIdRef.current
    if (!sourceId || !onSendSelection) return
    // Read the selection again at the moment of the send, not when the button appeared.
    const selection = handlesRef.current.get(sourceId)?.getSelection?.() ?? ''
    if (!hasSelectionText(selection)) {
      setMenuOpen(false)
      return
    }
    const source = sessionsRef.current.find(s => s.sessionId === sourceId)
    const result = onSendSelection({
      sourceSessionId: sourceId,
      targetSessionId,
      selection,
      terminalName: source?.name ?? sourceId,
    })
    setMenuOpen(false)
    setSendStatus(result.ok ? null : result.reason)
  }, [onSendSelection])

  // The keyboard path: same decision as the button, minus the click.
  const runSendSelection = useCallback((): boolean => {
    const sourceId = activeIdRef.current
    if (!sourceId || !visibleSendRef.current || !selectedRef.current[sourceId]) return false
    const targets = targetsFor(sourceId)
    if (targets.kind === 'none') {
      setSendStatus(targets.reason)
      return true
    }
    if (targets.kind === 'own') {
      submitSelection(targets.sessionId)
      return true
    }
    if (targets.candidates.length === 1) {
      submitSelection(targets.candidates[0]!.sessionId)
      return true
    }
    setMenuOpen(true)
    return true
  }, [targetsFor, submitSelection])

  useEffect(() => {
    registerSendSelection?.(runSendSelection)
    return () => registerSendSelection?.(null)
  }, [registerSendSelection, runSendSelection])

  // xterm must not turn the shortcut into PTY input while there is something to send.
  const swallowSendKey = useCallback((sessionId: string, event: KeyboardEvent): boolean => {
    if (!selectedRef.current[sessionId] || !visibleSendRef.current) return false
    return getSharedShortcutRegistry().matchEvent(event, 'global') === SEND_SELECTION_SHORTCUT_ID
  }, [])

  const sendBinding = getSharedShortcutRegistry().get(SEND_SELECTION_SHORTCUT_ID)?.binding
  const sendShortcutLabel = sendBinding ? formatBindingForDisplay(sendBinding, isMacPlatform()) : undefined
  const showSend = !!onSendSelection && visible && !!activeSessionId && !!selectedText[activeSessionId]

  return (
    <div className={className} data-testid="multi-terminal-container" style={{ position: 'relative' }}>
      {sessions.map(session => (
        <div
          key={session.sessionId}
          data-testid={`terminal-pane-${session.sessionId}`}
          style={{
            display: session.sessionId === activeSessionId ? 'block' : 'none',
            width: '100%',
            height: '100%',
          }}
        >
          <TerminalView
            className="terminal-container"
            initialData={getInitialData(session.sessionId)}
            onReady={(handle) => handleReady(session.sessionId, handle)}
            fixedSize={sessionStates[session.sessionId]?.terminalSize ?? MIRROR_DEFAULT}
            onMeasure={(cols, rows) => handleMeasure(session.sessionId, cols, rows)}
            visible={visible && session.sessionId === activeSessionId}
            remeasureKey={connectionPhase}
            // #5835 Phase 3: interactive (keystrokes → PTY) unless this client is
            // an OBSERVER of the session — another device holds primary. The
            // server is the final authority; this keeps an observer's keys from
            // spamming input_conflict and reflects read-only in the cursor/focus.
            interactive={sessionStates[session.sessionId]?.sessionRole !== 'observer'}
            onInput={(data) => handleInput(session.sessionId, data)}
            onSelectionChange={() => handleSelectionChange(session.sessionId)}
            swallowKey={(event) => swallowSendKey(session.sessionId, event)}
          />
        </div>
      ))}
      {activeSessionId && activeBuffer && !activeIsObserver && (
        <button
          type="button"
          className="terminal-resync-button"
          data-testid="terminal-resync-button"
          title="Refresh terminal — force a fresh repaint if the view looks out of sync"
          aria-label="Refresh terminal"
          onClick={() => requestTerminalResync(activeSessionId)}
          style={{ position: 'absolute', top: 8, right: 8, zIndex: 2 }}
        >
          ⟳
        </button>
      )}
      {showSend && activeSessionId && (
        <TerminalSendToAgent
          targets={targetsFor(activeSessionId)}
          menuOpen={menuOpen}
          onMenuOpenChange={setMenuOpen}
          onSend={submitSelection}
          status={sendStatus}
          shortcutLabel={sendShortcutLabel}
        />
      )}
      {activeIsObserver && (
        <div className="terminal-readonly-badge" data-testid="terminal-readonly-badge">
          Read-only — another device is driving this session
        </div>
      )}
      {!activeBuffer && (
        <div className="terminal-empty-state" data-testid="terminal-empty-state">
          <p>No terminal output yet.</p>
          <p className="terminal-empty-hint">Output from the active session will appear here as it runs.</p>
        </div>
      )}
    </div>
  )
}
