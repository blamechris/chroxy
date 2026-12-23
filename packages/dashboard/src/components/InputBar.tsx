/**
 * InputBar — auto-expanding textarea with send/interrupt and slash command picker.
 *
 * Enter for newline, Cmd/Ctrl+Enter to send, Escape to interrupt.
 * Supports file picker (@ trigger), attachment chips, slash command picker (/ trigger),
 * image paste/drag-drop (#1288), and image preview thumbnails (#1289).
 */
import { useState, useEffect, useLayoutEffect, useMemo, useId, useRef, useCallback, type KeyboardEvent, type ChangeEvent, type ClipboardEvent, type DragEvent, type UIEvent, type SyntheticEvent } from 'react'
import { FilePicker, FILE_PICKER_DISPLAY_CAP, rankPickerFiles, rankPickerResources, type FilePickerItem } from './FilePicker'
import { AttachmentChip } from './AttachmentChip'
import { SlashCommandPicker } from './SlashCommandPicker'
import { matchSlashCommands } from '../utils/slash-command-match'
import { ImageThumbnail } from './ImageThumbnail'
import type { SlashCommand, EvaluatorResultPayload, MCPResourceItem } from '../store/types'
import { filterImageFiles } from '../utils/image-utils'
import { hasAttachableFile, isDocumentAttachment, type MediaAttachment } from '../utils/attachment-intake'
import { DocumentChip } from './DocumentChip'
import { FILE_PICKER_ACCEPT } from '../utils/document-utils'
import { shouldCollapsePaste, findActiveMarkerIds, formatComposerLozenge, type ChatActivityState } from '@chroxy/store-core'
import { PastedTextChip } from './PastedTextChip'
import { DisabledReason, describedBy, joinDescribedBy } from './DisabledReason'
import { tokenizeThinkingKeywords } from './thinking-keyword-tokens'
import { isImeComposing } from '../utils/ime'
import { isFreshKeyPress, suppressRepeatedActivation } from '../utils/keyboard'

/**
 * Convert a clipboard HTML payload to plain text. Used as a fallback when
 * a paste source (e.g. rendered markdown in WKWebView) only populates
 * `text/html` and leaves `text/plain` empty, which otherwise causes the
 * large-paste collapse path in handlePaste to skip the paste entirely.
 *
 * DOMParser handles entity decoding and tag stripping correctly; the
 * `<br>` / block-level normalisation keeps line counts close to the
 * visual original so the line-count threshold still triggers.
 */
function htmlToPlainText(html: string): string {
  if (!html) return ''
  try {
    const doc = new DOMParser().parseFromString(html, 'text/html')
    // Replace <br> with newlines and append a newline after block-level
    // close tags so visible line structure survives the strip.
    doc.querySelectorAll('br').forEach(el => el.replaceWith('\n'))
    const blockTags = 'p, div, li, tr, h1, h2, h3, h4, h5, h6, pre, blockquote'
    doc.querySelectorAll(blockTags).forEach(el => el.append('\n'))
    // #3842 — preserve leading whitespace (indented code blocks, YAML inside
    // `<pre>`, etc.). The block-tag normalisation above appends `\n` after
    // every block close, so a single trailing newline is an artefact worth
    // dropping; leading whitespace and interior whitespace must be left
    // intact because the collapsed-paste path sends this text verbatim.
    const out = doc.body.textContent ?? ''
    return out.endsWith('\n') ? out.slice(0, -1) : out
  } catch {
    return ''
  }
}

export interface FileAttachment {
  path: string
  name: string
}

export interface ImageAttachment {
  /** Absent for images; a `DocumentAttachment` carries `kind: 'document'` (#6763). */
  kind?: 'image'
  data: string // base64
  mediaType: string
  name: string
  /**
   * #6729 — a small, size-bounded `data:` URI thumbnail (see
   * `makeThumbnailDataUri` in utils/image-utils). Used as the transcript
   * preview URI so a resumed session can still render the thumbnail after the
   * full-size preview is stripped from localStorage. Undefined when generation
   * failed (off-DOM / oversized).
   */
  thumbnailDataUri?: string
}

export interface InputBarProps {
  onSend: (text: string, attachments?: FileAttachment[]) => void | boolean
  onInterrupt: () => void
  disabled?: boolean
  /** Inhibit submission without disabling draft editing or attachment controls. */
  sendInhibited?: boolean
  sendStatus?: string
  /**
   * #9708 — why Stop is disabled while the dashboard is not connected, worded for Stop.
   * Shown as visible text while a turn is running and `disabled` is set; Stop points at
   * it. An interrupt that cannot reach the server is refused, never held for a reconnect.
   */
  interruptStatus?: string
  isBusy?: boolean
  isStreaming?: boolean
  /** Chat redesign #6391: the canonical chat-activity state
   *  (idle/thinking/busy/waiting/error) from store-core's deriveChatActivity.
   *  Surfaced as a `data-activity-state` attribute so the live hairline +
   *  state-lozenge (slices 4-5) are pure CSS keyed off it. Typed to the real
   *  `ChatActivityState` union (matching FooterBar/Sidebar/AppHeader's props)
   *  so a typo'd/unknown state is a compile error at the call site. */
  chatActivityState?: ChatActivityState
  /** Chat redesign #6391 composer state lozenge (Phase 1 deferred item): the
   *  number of queue-while-processing follow-ups currently staged for this
   *  session (App.tsx's `queuedIds.size`). Combined with `chatActivityState`
   *  via `formatComposerLozenge` to render the top-left "◐ streaming ·
   *  +N queued" badge; omitted/0 just drops the queued suffix. */
  queuedCount?: number
  placeholder?: string
  filePickerFiles?: FilePickerItem[] | null
  /** #6823 — MCP-server resources surfaced in the `@`-picker (BYOK sessions). */
  mcpResources?: MCPResourceItem[] | null
  /**
   * #6975 — choosing an MCP resource in the `@`-picker attaches its CONTENT: the
   * parent fetches it and adds it to the composer as a chip, and the typed `@…`
   * token is removed rather than replaced by the URI. When omitted the picker
   * keeps its earlier behaviour and types the URI.
   */
  onAttachMcpResource?: (resource: MCPResourceItem) => void
  /** #6975 — resources being fetched for this composer; each shows a cancellable chip. */
  pendingMcpResources?: { id: string; label: string }[]
  onCancelMcpResource?: (id: string) => void
  onFileTrigger?: () => void
  attachments?: FileAttachment[]
  onRemoveAttachment?: (path: string) => void
  slashCommands?: SlashCommand[]
  onSlashTrigger?: () => void
  onImagePaste?: (files: File[]) => void
  onImageDrop?: (files: File[]) => void
  /**
   * #6763 — one intake for picked, pasted and dropped files (images AND
   * documents). When set it replaces `onImagePaste` / `onImageDrop` and enables
   * the attach button. Resolves with the refusal lines for files it did not
   * attach, which the composer shows until the next successful attach or send.
   */
  onAttachFiles?: (files: File[]) => Promise<{ rejected: string[] } | void> | { rejected: string[] } | void
  imageAttachments?: MediaAttachment[]
  onRemoveImage?: (index: number) => void
  onFileAttach?: (path: string) => void
  /** Controlled value for per-session draft persistence */
  controlledValue?: string
  /** Called when text changes (for per-session draft persistence). The parent
   *  must hand the text back as given: a `controlledValue` that differs from
   *  the composer's last write counts as replaced from outside (#8831). */
  onValueChange?: (value: string) => void
  /** When true, bare Enter sends; when false (default), Cmd/Ctrl+Enter sends. */
  sendOnEnter?: boolean
  /** Voice input state (from useVoiceInput hook) */
  voiceInput?: {
    isRecording: boolean
    isAvailable: boolean
    transcript: string
    /** #5668 — last recognition/helper error (e.g. mic permission denied,
     * helper spawn failure). Captured by `useVoiceInput` but previously
     * never surfaced, so a failed recording flipped the mic off silently.
     * Cleared on the next `start()`. */
    error: string | null
    start: () => void
    stop: (options?: { discardTranscript?: boolean }) => void
  }
  /** #3068 — When provided, renders an Evaluate button that runs the draft
   * through the prompt evaluator before sending. The result is shown inline;
   * for rewrite verdicts the user gets an "Apply rewrite" button that swaps
   * the input value. */
  onEvaluate?: (draft: string) => Promise<EvaluatorResultPayload>
  /** #3797 — large-paste collapse. When the user pastes text that meets the
   * shared `shouldCollapsePaste` threshold, the textarea intercepts the
   * paste, calls `onLargePaste(text)` so the parent can stash the content,
   * and splices the returned marker string into the draft at the cursor.
   * If the prop is omitted, paste behaviour is unchanged. */
  onLargePaste?: (text: string) => string
  /** #3797 — chips for collapsed pastes currently in the composer. */
  pastedTextBlocks?: { id: number; content: string; label?: string; source?: 'mcp-resource'; secretWarning?: boolean }[]
  /** #3797 — click handler for the eye / chip body (open the inspect modal). */
  onInspectPastedText?: (id: number) => void
  /** #3797 — × handler that removes the chip and strips the inline marker. */
  onRemovePastedText?: (id: number) => void
  /**
   * #3698 — terminal-style Up/Down history. **Oldest-first** list of the
   * user's previously sent message texts in the current session (i.e. the
   * natural array order from `messages.filter(m => m.type === 'user_input')`).
   * Up at caret==0 (or at caret==value.length with the caret collapsed)
   * recalls the most recent message; further Ups walk further back; Down
   * walks forward toward the most recent; Down past the newest restores the
   * in-progress draft.
   *
   * The component treats index `length-1` as the newest entry and `0` as the
   * oldest — this matches how App.tsx already orders messages by arrival, so
   * the caller can pass the filtered array verbatim without a reverse() copy.
   *
   * History is per-session: pass a fresh array reference when the active
   * session changes (App.tsx already does this since `messages` comes
   * from `getActiveSessionState()`). The component resets its cycling
   * index whenever this prop's array identity changes — so a fresh
   * session, a newly sent message (history grows), or any other reason
   * the parent rebuilds the array will start the next Up at the newest
   * entry rather than continuing from a stale index.
   *
   * Omit the prop (or pass `undefined`) to disable history navigation
   * entirely — Up/Down then revert to plain cursor movement.
   */
  userMessageHistory?: string[]
  /**
   * #4306 — when true, render the inline "thinking keyword" highlight
   * overlay (matches `ultrathink`, `megathink`, `think harder`, `think hard`,
   * `think` case-insensitively at word boundaries). Caller MUST gate this
   * on whether the active session's provider actually supports the
   * server-side escalation — currently the SDK provider only. Highlighting
   * on a provider that ignores the keyword would imply an escalation the
   * server does not perform; see #4306's "do not lie to the user" gate.
   *
   * When omitted / false, the overlay renders nothing and the textarea
   * behaves exactly as before (plain visible text, no transparency hack).
   */
  highlightThinkingKeywords?: boolean
}

type EvaluatorState =
  | { kind: 'idle' }
  | { kind: 'pending' }
  | { kind: 'result', result: EvaluatorResultPayload }
  | { kind: 'error', message: string }

// #5668 — Control-hold push-to-talk. Unlike the old Space gesture, Control is
// not text input, so we never suppress and re-insert characters in the
// controlled textarea. A short threshold gives normal Ctrl shortcuts time to
// cancel the arm before voice starts.
const CONTROL_PTT_HOLD_MS = 250
type ControlPttState = 'idle' | 'arming' | 'recording'

// #6637 — window-scoped push-to-talk must not hijack Control while the user is
// typing in some OTHER text field (a search box, a rename input, etc.). Only the
// composer textarea and non-editable focus targets (body, buttons, the chat
// scroller) arm voice; any other editable element is left to its own Control use.
function isEditableElement(el: Element | null): boolean {
  if (!el) return false
  const tag = el.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  return (el as HTMLElement).isContentEditable === true
}

// #8433 — the `@` file/resource trigger is the token AT THE CARET: scan back
// from the caret to the nearest qualifying `@` (at the start, or after
// whitespace), stopping at whitespace. Text after the caret never takes part,
// so typing `@R` in the middle of a draft filters on `R`, not `R and more…`.
// Returns the index of that `@`, or -1 when the caret is not inside one.
function findAtTrigger(text: string, caret: number): number {
  for (let i = Math.min(caret, text.length) - 1; i >= 0; i--) {
    const ch = text[i]!
    if (/\s/.test(ch)) return -1
    if (ch === '@' && (i === 0 || /\s/.test(text[i - 1]!))) return i
  }
  return -1
}

// Auto-expand the composer up to 5 lines, derived from computed styles (#1172,
// #1246). Measures the element's current DOM value, so it runs from one layout
// effect on `value`, after the commit has put the new value in the textarea
// (#8839).
function autoResizeComposer(el: HTMLTextAreaElement): void {
  el.style.height = 'auto'
  // A laid-out textarea's scrollHeight always includes its padding and one
  // line, so 0 means it has no layout (a `display: none` ancestor, or jsdom). A
  // px height computed from it would collapse the box to its border, while
  // 'auto' keeps its one-row height.
  const scrollHeight = el.scrollHeight
  if (scrollHeight === 0) return
  const computed = getComputedStyle(el)
  const lineHeight = parseFloat(computed.lineHeight) || 20
  const paddingY = (parseFloat(computed.paddingTop) || 0) + (parseFloat(computed.paddingBottom) || 0)
  const borderY = (parseFloat(computed.borderTopWidth) || 0) + (parseFloat(computed.borderBottomWidth) || 0)
  const maxLines = 5
  // Normalize to outer height (content + padding + border)
  const outerMax = lineHeight * maxLines + paddingY + borderY
  const outerScrollHeight = scrollHeight + borderY
  const outerHeight = Math.min(outerScrollHeight, outerMax)
  // Adjust for box-sizing: border-box includes padding+border in height,
  // content-box sets content height only (#1246)
  const assignedHeight = computed.boxSizing === 'border-box'
    ? outerHeight
    : outerHeight - paddingY - borderY
  el.style.height = assignedHeight + 'px'
}

export function InputBar({ onSend, onInterrupt, disabled, sendInhibited, sendStatus, interruptStatus, isBusy, isStreaming, chatActivityState, queuedCount, placeholder, filePickerFiles, mcpResources, onAttachMcpResource, pendingMcpResources, onCancelMcpResource, onFileTrigger, attachments, onRemoveAttachment, slashCommands, onSlashTrigger, onImagePaste, onImageDrop, onAttachFiles, imageAttachments, onRemoveImage, onFileAttach, controlledValue, onValueChange, sendOnEnter, voiceInput, onEvaluate, onLargePaste, pastedTextBlocks, onInspectPastedText, onRemovePastedText, userMessageHistory, highlightThinkingKeywords }: InputBarProps) {
  const [internalValue, setInternalValue] = useState('')
  const value = controlledValue !== undefined ? controlledValue : internalValue
  const writeValue = onValueChange || setInternalValue
  // #8831 — the last value the composer wrote itself. A `value` that differs
  // from it came from outside (a controlled parent replacing the draft) and
  // resets the draft state below. Initialised to the first value so mount is
  // not an outside write.
  const ownWriteRef = useRef(value)
  const setValue = useCallback((next: string) => {
    ownWriteRef.current = next
    writeValue(next)
  }, [writeValue])
  const dictationStartRef = useRef(0)
  // #5610 — text that sat *after* the dictation anchor when capture began.
  // The transcript is spliced between the prefix and this suffix so caret-
  // anchored dictation (voice shortcut mid-draft) doesn't truncate everything
  // past the caret. For the mic button the anchor is the end of the value, so
  // the suffix is empty and behaviour is unchanged.
  const dictationSuffixRef = useRef('')
  const controlPttStateRef = useRef<ControlPttState>('idle')
  const controlPttTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const voiceStopRef = useRef<(() => void) | undefined>(undefined)
  const stopVoice = voiceInput?.stop
  voiceStopRef.current = stopVoice
  // #6752 review — current armability, read at arm-timer fire so a `disabled` /
  // `isAvailable` / `isRecording` change DURING the 250ms arming window can't
  // still tip the mic on. A ref (not effect teardown) so a benign re-render
  // mid-arm never spuriously cancels a legitimate hold.
  const pttArmableRef = useRef(false)
  pttArmableRef.current = Boolean(voiceInput?.isAvailable) && !disabled && !voiceInput?.isRecording
  const [filePickerOpen, setFilePickerOpen] = useState(false)
  // #8433 — last known caret, fed from onChange/onSelect (null = unknown, treated
  // as the end of the value) and clamped at use because a controlled parent can
  // replace the value (draft restore on a session switch) without any event.
  const [caret, setCaret] = useState<number | null>(null)
  // Caret to apply once the value we just wrote has been committed to the DOM.
  const pendingCaretRef = useRef<{ value: string; caret: number } | null>(null)
  const [fileSelectedIndex, setFileSelectedIndex] = useState(0)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [selectedIndex, setSelectedIndex] = useState(0)
  const shortcutsId = useId()
  // #6763 — refusal lines for the last attach attempt, plus the hidden picker.
  const [attachNotice, setAttachNotice] = useState<string[]>([])
  const fileInputRef = useRef<HTMLInputElement>(null)
  const sendStatusId = useId()
  // #8222: the status line is the reason the composer's controls are disabled
  // while the dashboard is not connected, and for Send while the session is not
  // ready. A control points at it only while it is disabled AND the line renders.
  const disabledReasonId = disabled ? describedBy(sendStatusId, sendStatus) : undefined
  const sendReasonId = disabled || sendInhibited ? describedBy(sendStatusId, sendStatus) : undefined
  // #9708: Stop is disabled while the dashboard is not connected and says why in its own
  // sentence, in addition to the connection line the other controls point at.
  const stopStatusId = useId()
  const stopReason = disabled ? interruptStatus : undefined
  const stopDescribedBy = joinDescribedBy(describedBy(stopStatusId, stopReason), disabledReasonId)
  const textareaRef = useRef<HTMLTextAreaElement>(null)

  // #4306 — thinking-keyword highlight overlay. Mirror div behind a
  // transparent-text textarea; identical box metrics in CSS (font, padding,
  // line-height, white-space) so the overlay's <span>-wrapped keywords line
  // up pixel-perfect with the user's literal text.
  //
  // We hold an overlayRef and `useLayoutEffect`-sync `scrollTop` from the
  // textarea so multi-line drafts scroll the highlight along with the cursor.
  // (No `useState` for scrollTop — we'd re-render on every keystroke for a
  // value the DOM owns.)
  const overlayRef = useRef<HTMLDivElement>(null)
  const tokens = useMemo(
    () => highlightThinkingKeywords ? tokenizeThinkingKeywords(value) : null,
    [value, highlightThinkingKeywords]
  )

  // #3068 — manual prompt evaluator state machine. Lives in InputBar because
  // applying a rewrite has to swap the textarea value and re-focus it.
  const [evaluatorState, setEvaluatorState] = useState<EvaluatorState>({ kind: 'idle' })
  // #8832 — the draft's generation, bumped by dropEvaluation when the draft is
  // discarded or replaced (resetDraftState, or a history recall or restore —
  // #8837). handleEvaluate records it before the await, so a result that
  // resolves under a later generation is dropped instead of reopening the
  // panel. Evaluations cannot overlap otherwise: the button is disabled while
  // one is pending.
  const draftGenRef = useRef(0)

  // #3698 — terminal-style Up/Down history cycling. `historyIndex === null`
  // means we're not currently cycling (so the next Up may stash the in-
  // progress draft and step to the newest entry). A non-null index walks
  // newest → oldest as the user presses Up; Down steps back toward newest,
  // and Down past index 0 exits cycling and restores the stashed draft.
  //
  // Both pieces of state are intentionally ephemeral — they live in the
  // component (not the Zustand store) because they're pure UI state with no
  // persistence requirement. See the prop JSDoc above for the per-session
  // reset behaviour driven by `userMessageHistory` array identity.
  const [historyIndex, setHistoryIndex] = useState<number | null>(null)
  const [draftBeforeCycle, setDraftBeforeCycle] = useState<string>('')

  // Reset the cycling state whenever the history array reference changes.
  // This covers two natural triggers:
  //   1. The user sends a message → App.tsx pushes a new user_input entry,
  //      which rebuilds the filtered history array → identity changes → reset.
  //   2. The user switches sessions → activeSessionId flips →
  //      getActiveSessionState() returns a different messages array → reset.
  // We intentionally key only on the array reference, not its contents, so we
  // don't pay a deep-compare cost on every render.
  useEffect(() => {
    setHistoryIndex(null)
    setDraftBeforeCycle('')
  }, [userMessageHistory])

  const handleEvaluate = useCallback(async () => {
    if (!onEvaluate) return
    const draft = value.trim()
    if (!draft) return
    const gen = draftGenRef.current
    setEvaluatorState({ kind: 'pending' })
    try {
      const result = await onEvaluate(draft)
      if (gen !== draftGenRef.current) return
      setEvaluatorState({ kind: 'result', result })
    } catch (err) {
      if (gen !== draftGenRef.current) return
      setEvaluatorState({ kind: 'error', message: err instanceof Error ? err.message : String(err) })
    }
  }, [onEvaluate, value])

  // Drops the evaluator panel and any result still in flight (#8832), for a
  // draft that has been discarded or replaced: send, Cmd+L, an outside write,
  // or a history recall or restore (#8837). Recall ends the evaluation by
  // generation, not by comparing the result's evaluated text with the box: a
  // recall replaces the draft as an outside write does, whereas a text compare
  // would also fire on typing, which keeps the result (a clarify answer is
  // typed into the draft).
  const dropEvaluation = useCallback(() => {
    setEvaluatorState({ kind: 'idle' })
    draftGenRef.current++
  }, [])

  const dismissEvaluator = useCallback(() => {
    setEvaluatorState({ kind: 'idle' })
  }, [])

  const applyRewrite = useCallback((rewrite: string) => {
    setValue(rewrite)
    setEvaluatorState({ kind: 'idle' })
    textareaRef.current?.focus()
  }, [setValue])

  // The qualifying @ nearest the caret (#8433) and the filter between it and the caret.
  const effectiveCaret = Math.min(caret ?? value.length, value.length)
  const triggerAtIdx = useMemo(() => findAtTrigger(value, effectiveCaret), [value, effectiveCaret])

  const fileFilter = useMemo(() => {
    if (!filePickerOpen) return ''
    if (triggerAtIdx < 0) return ''
    return value.slice(triggerAtIdx + 1, effectiveCaret)
  }, [filePickerOpen, value, triggerAtIdx, effectiveCaret])

  // Filtered files for keyboard navigation bounds
  const filteredFiles = useMemo(() => {
    if (filePickerFiles === undefined) return []
    if (filePickerFiles === null) return []
    return rankPickerFiles(filePickerFiles, fileFilter)
  }, [filePickerFiles, fileFilter])

  // #6823 — MCP resources ranked by the same @-filter (uri OR name). The flat
  // keyboard-nav index runs files first, then resources (so a resource sits at
  // `filteredFiles.length + i`), matching FilePicker's render order.
  const filteredResources = useMemo(
    () => rankPickerResources(Array.isArray(mcpResources) ? mcpResources : [], fileFilter),
    [mcpResources, fileFilter],
  )

  // #6844 review: keyboard nav must span the rows the DOM actually renders.
  // FilePicker caps file rows at FILE_PICKER_DISPLAY_CAP (then shows an
  // overflow hint), so the navigable file count — and the offset where the
  // resource rows start — is the CAPPED count, not filteredFiles.length.
  const visibleFileCount = Math.min(filteredFiles.length, FILE_PICKER_DISPLAY_CAP)
  const pickerItemCount = visibleFileCount + filteredResources.length

  // Replaces only the token under the caret (the `@` through the end of that
  // whitespace-delimited word) and parks the caret right after the inserted text.
  const insertAtTrigger = useCallback((text: string) => {
    if (triggerAtIdx < 0) return
    const before = value.slice(0, triggerAtIdx)
    const afterCaret = value.slice(effectiveCaret)
    const nextWs = afterCaret.search(/\s/)
    const suffix = nextWs === -1 ? '' : afterCaret.slice(nextWs)
    const next = before + text + (suffix || ' ')
    // With no text after the token a trailing space is added; the caret sits
    // after it (the end), as before. Otherwise it sits right after the path.
    const nextCaret = before.length + text.length + (suffix ? 0 : 1)
    pendingCaretRef.current = { value: next, caret: nextCaret }
    setValue(next)
    setCaret(nextCaret)
    textareaRef.current?.focus()
  }, [value, triggerAtIdx, effectiveCaret, setValue])

  // Every write sizes the box: the composer's own (typing, history recall,
  // Apply rewrite, dictation, the paste marker), an outside one, and mount (a
  // Control Room round trip remounts the composer with its draft) — #8839. It
  // runs after the commit, so the measured DOM value is the new one. Declared
  // before the pending-caret effect so the box has its final height before the
  // caret is placed.
  useLayoutEffect(() => {
    if (textareaRef.current) autoResizeComposer(textareaRef.current)
  }, [value])

  // Apply the caret once the new value has reached the textarea. Runs after the
  // commit (controlled parent included), unlike a call made inside the handler.
  useLayoutEffect(() => {
    const pending = pendingCaretRef.current
    if (!pending) return
    pendingCaretRef.current = null
    const t = textareaRef.current
    if (t && t.value === pending.value) t.setSelectionRange(pending.caret, pending.caret)
  }, [value])

  const selectFile = useCallback((path: string) => {
    insertAtTrigger(path)
    onFileAttach?.(path)
    setFilePickerOpen(false)
    setFileSelectedIndex(0)
  }, [insertAtTrigger, onFileAttach])

  // #6823 — selecting an MCP resource. #6975: when the parent can attach it, the
  // typed `@…` token is removed and the parent fetches the content into a chip;
  // otherwise the URI is inserted as an @-reference, as before.
  const selectResource = useCallback((resource: MCPResourceItem) => {
    if (onAttachMcpResource) {
      insertAtTrigger('')
      onAttachMcpResource(resource)
    } else {
      insertAtTrigger(resource.uri)
    }
    setFilePickerOpen(false)
    setFileSelectedIndex(0)
  }, [insertAtTrigger, onAttachMcpResource])

  // Flat-index selection over the RENDERED rows: capped files [0..C), then
  // resources [C..C+M) — C = visibleFileCount (#6844 review).
  const selectPickerIndex = useCallback((idx: number) => {
    if (idx < visibleFileCount) {
      const f = filteredFiles[idx]
      if (f) selectFile(f.path)
      return
    }
    const r = filteredResources[idx - visibleFileCount]
    if (r) selectResource(r)
  }, [filteredFiles, visibleFileCount, filteredResources, selectFile, selectResource])

  // The palette is only live while it is open AND the value still starts with
  // "/": a value replaced from outside without an edit (a controlled draft that
  // changes on a session switch) must not leave it acting on plain text.
  // Shared by the filter and the visibility gate below so the two cannot drift
  // apart (#8799). #8831 now resets the picker state on such a change (the
  // outside-write layout effect below); the gate stays as the guard for the
  // render before that reset.
  const slashActive = pickerOpen && value.startsWith('/')

  // Derive slash filter from current value (text after "/")
  const slashFilter = slashActive ? value.slice(1) : ''

  // Single source of truth for filtered commands — the picker lists the same
  // matches through the same matcher (#8699)
  const slashMatch = useMemo(
    () => matchSlashCommands(slashCommands ?? [], slashFilter),
    [slashCommands, slashFilter]
  )
  const filteredCommands = slashMatch.commands
  // #8699 — once arguments follow a recognised command there is nothing left
  // to complete, so the palette hides and keeps its hands off the keyboard:
  // Enter must send `/cmd args`, not select the row and replace the arguments.
  // An unrecognised token keeps the palette open on "No commands found".
  const slashPickerVisible = slashActive &&
    !(slashMatch.tokenComplete && filteredCommands.length > 0)

  const dedupedAttachments = useMemo(() => {
    if (!attachments) return undefined
    const seen = new Set<string>()
    return attachments.filter(att => {
      if (seen.has(att.path)) return false
      seen.add(att.path)
      return true
    })
  }, [attachments])

  // #3903 — `canSubmit` mirrors every input mode that send() (or the parent's
  // handleSend) would actually dispatch: text, file attachments, image
  // attachments, or collapsed-paste blocks. Used both as the busy-state Send-
  // visibility gate (replaces the old `value.trim()`-only check, which hid
  // Send for attachment-only follow-ups while a turn was in flight) and as
  // a defensive guard inside send() itself. Images and pasted-text live in
  // App-state, not in InputBar's send() body, but they ride along on the
  // wire (App.tsx:1008) — so the button must light up for them too.
  //
  // #3984 — pasted blocks are *only* dispatched when their `[Pasted text #N]`
  // marker appears in `value` (App.tsx calls expandPasteMarkers(text, blocks),
  // which is a regex sweep over `text`). If the user deletes the marker but
  // the chip persists, treating `pastedTextBlocks.length > 0` as dispatchable
  // makes Send fire `onSend('')` and silently drop the paste. Gate paste
  // contribution to canSubmit on whether at least one block id is actually
  // referenced by an in-text marker.
  const hasReferencedPaste = useMemo(() => {
    if (!pastedTextBlocks || pastedTextBlocks.length === 0) return false
    const active = findActiveMarkerIds(value)
    if (active.size === 0) return false
    for (const blk of pastedTextBlocks) {
      if (active.has(blk.id)) return true
    }
    return false
  }, [value, pastedTextBlocks])
  const canSubmit = useMemo(() => {
    const hasText = value.trim().length > 0
    const hasAtts = (dedupedAttachments?.length ?? 0) > 0
    const hasImgs = (imageAttachments?.length ?? 0) > 0
    return hasText || hasAtts || hasImgs || hasReferencedPaste
  }, [value, dedupedAttachments, imageAttachments, hasReferencedPaste])

  const closePicker = useCallback(() => {
    setPickerOpen(false)
    setSelectedIndex(0)
  }, [])

  // #8799 — the composer-local state that belongs to the draft being
  // discarded: both pickers, history cycling and the evaluator panel — the
  // state of the draft apart from its text, shared with the outside-write
  // reset below. send() and clearComposer() (Cmd+L) both discard the draft, so
  // both reset through resetComposer; a value emptied without this leaves a
  // picker or a stashed history draft acting on text that is gone.
  const resetDraftState = useCallback(() => {
    setAttachNotice([])
    setFilePickerOpen(false)
    setFileSelectedIndex(0)
    closePicker()
    // #3068: drop any visible evaluator panel — its draft has been discarded so
    // the result no longer applies to the current input value. This also
    // drops a result still in flight, so it cannot reopen the panel (#8832).
    dropEvaluation()
    // #3698: discarding the draft exits cycling. On a send the
    // userMessageHistory effect also resets it once the parent rebuilds the
    // array; this is the immediate reset, and the only one on Cmd+L.
    setHistoryIndex(null)
    setDraftBeforeCycle('')
  }, [closePicker, dropEvaluation])

  const resetComposer = useCallback(() => {
    setValue('')
    resetDraftState()
  }, [setValue, resetDraftState])

  // #8831 — a value the composer did not write replaced the draft (session
  // switch, CI prefill, queued-message reopen, removed paste marker), so the
  // old draft's pickers, history cycling and evaluator panel no longer apply.
  // A layout effect, so the reset commits before the browser paints the new
  // draft (no test observes the paint: jsdom passes with useEffect too).
  // Adopting the value as the baseline means a later outside write of an
  // earlier own value still counts as outside. Known limit: a switch between
  // two sessions with identical drafts changes no `value`, so the state is
  // kept. The reset also drops an evaluation still pending here (#8832). The
  // box is re-sized to the new value by the `[value]` effect above, like every
  // other write (#8834, #8839).
  useLayoutEffect(() => {
    if (value === ownWriteRef.current) return
    ownWriteRef.current = value
    resetDraftState()
  }, [value, resetDraftState])

  const selectCommand = useCallback((name: string) => {
    setValue(`/${name} `)
    setPickerOpen(false)
    setSelectedIndex(0)
    textareaRef.current?.focus()
  }, [setValue])

  // #3853: Cmd+L / Ctrl+L — clear the composer (text + all queued attachments,
  // images, and pasted-text blocks). Returns true if something was cleared so
  // the keydown handler only preventDefault()s when the shortcut actually did
  // something (lets the browser's native Ctrl+L fall through for an empty
  // composer in environments like Chrome/Edge where the user might want the
  // address-bar focus).
  const clearComposer = useCallback((): boolean => {
    const hasText = (value ?? '').length > 0
    const hasAtts = (attachments?.length ?? 0) > 0
    const hasImgs = (imageAttachments?.length ?? 0) > 0
    const hasPastes = (pastedTextBlocks?.length ?? 0) > 0
    if (!hasText && !hasAtts && !hasImgs && !hasPastes) return false

    // #8799 — resets everything send() resets (see resetComposer).
    resetComposer()
    if (attachments && onRemoveAttachment) {
      for (const att of attachments) onRemoveAttachment(att.path)
    }
    if (imageAttachments && onRemoveImage) {
      // Iterate from end so callers that splice on each call don't re-index
      // pending items.
      for (let i = imageAttachments.length - 1; i >= 0; i--) onRemoveImage(i)
    }
    if (pastedTextBlocks && onRemovePastedText) {
      for (const blk of pastedTextBlocks) onRemovePastedText(blk.id)
    }
    textareaRef.current?.focus()
    return true
  }, [value, attachments, imageAttachments, pastedTextBlocks, onRemoveAttachment, onRemoveImage, onRemovePastedText, resetComposer])

  // #3698 — recall a history entry by depth (0 = newest, 1 = one back, …).
  // Walks the textarea value through the parent's setValue (so controlled
  // mode stays in sync) and parks the caret at the end on the next animation
  // frame so the user can immediately edit at the tail of the recalled text —
  // matches shell `up-arrow` UX. The array is oldest-first, so depth maps to
  // `length - 1 - depth`.
  const recallHistoryAtDepth = useCallback((depth: number) => {
    const entries = userMessageHistory
    if (!entries || entries.length === 0) return
    const arrayIdx = entries.length - 1 - depth
    if (arrayIdx < 0 || arrayIdx >= entries.length) return
    const entry = entries[arrayIdx]
    if (entry === undefined) return
    setValue(entry)
    setHistoryIndex(depth)
    // #8837 — the recalled entry replaces the evaluated draft.
    dropEvaluation()
    // #8699 — recall is reachable while the palette is open but hidden (a
    // command with arguments). Close it so a recalled `/cmd` is sent by Enter
    // rather than completed, as it is when recalled with the palette closed.
    closePicker()
    // Park the caret at the end on the next frame, after React applies the
    // controlled-value update. Without rAF the setSelectionRange runs before
    // the new value is reflected in textarea.value, so the caret ends up at
    // the wrong spot.
    requestAnimationFrame(() => {
      const t = textareaRef.current
      if (!t) return
      const end = t.value.length
      t.setSelectionRange(end, end)
    })
  }, [userMessageHistory, setValue, closePicker, dropEvaluation])

  // Exit history cycling and put the stashed draft back (ArrowDown past the
  // newest entry, Escape while cycling). #8837 — the restore replaces the
  // recalled text, so it ends any evaluation of that text like a recall does.
  const restoreDraftBeforeCycle = useCallback(() => {
    setValue(draftBeforeCycle)
    setHistoryIndex(null)
    dropEvaluation()
    // Mirror recallHistoryAtDepth's caret-at-end policy so the user
    // can immediately edit the restored draft without re-positioning.
    requestAnimationFrame(() => {
      const t = textareaRef.current
      if (!t) return
      const endPos = t.value.length
      t.setSelectionRange(endPos, endPos)
    })
  }, [draftBeforeCycle, setValue, dropEvaluation])

  // Voice keyboard shortcut. Space used to be a hold-to-talk trigger, but that
  // required suppressing and re-inserting native spaces in a controlled
  // textarea. Under fast typing this could reorder text or move the caret, so
  // voice now uses an explicit modifier chord and leaves Space entirely native.
  //
  // Known collision: Cmd/Ctrl+Shift+M is bound by some browsers/tools (e.g.
  // Firefox's Responsive Design Mode, VS Code). preventDefault() on a textarea
  // keydown cannot reliably beat a browser-chrome accelerator, so in those
  // environments the chord may both toggle voice AND trigger the browser tool.
  // Documented rather than remapped to keep the affordance familiar; revisit if
  // it proves annoying in practice.
  const isVoiceShortcut = useCallback((e: KeyboardEvent<HTMLTextAreaElement>) => {
    return (
      (e.key === 'm' || e.key === 'M') &&
      e.shiftKey &&
      !e.altKey &&
      (e.metaKey || e.ctrlKey)
    )
  }, [])

  const startVoiceAtCaret = useCallback(() => {
    if (!voiceInput) return
    const el = textareaRef.current
    const anchor = el?.selectionStart ?? value.length
    dictationStartRef.current = anchor
    dictationSuffixRef.current = value.slice(el?.selectionEnd ?? anchor)
    voiceInput.start()
  }, [voiceInput, value])

  const clearControlPttTimer = useCallback(() => {
    if (controlPttTimerRef.current !== null) {
      clearTimeout(controlPttTimerRef.current)
      controlPttTimerRef.current = null
    }
  }, [])

  const cancelControlPttArm = useCallback(() => {
    if (controlPttStateRef.current === 'arming') {
      clearControlPttTimer()
      controlPttStateRef.current = 'idle'
    }
  }, [clearControlPttTimer])

  const stopControlPttRecording = useCallback(() => {
    if (controlPttStateRef.current === 'recording') {
      controlPttStateRef.current = 'idle'
      voiceStopRef.current?.()
    }
  }, [])

  const send = useCallback(() => {
    const trimmed = value.trim()
    const hasAtts = dedupedAttachments && dedupedAttachments.length > 0
    if (!canSubmit || sendInhibited) return
    let accepted: void | boolean
    if (hasAtts) {
      accepted = onSend(trimmed, dedupedAttachments)
    } else {
      accepted = onSend(trimmed)
    }
    if (accepted === false) return
    clearControlPttTimer()
    controlPttStateRef.current = 'idle'
    stopVoice?.({ discardTranscript: true })
    resetComposer()
  }, [value, onSend, dedupedAttachments, canSubmit, sendInhibited, clearControlPttTimer, stopVoice, resetComposer])

  // Shared arming primitive for both the composer-scoped handler and the
  // window-scoped one (#6637). `focusComposerFirst` moves focus into the
  // composer before recording tips in, so a window-scoped hold (fired while
  // focus was elsewhere) still lands its transcript in the composer at the
  // caret/end anchor.
  const armControlPtt = useCallback((focusComposerFirst: boolean) => {
    if (controlPttStateRef.current !== 'idle') return
    controlPttStateRef.current = 'arming'
    clearControlPttTimer()
    controlPttTimerRef.current = setTimeout(() => {
      controlPttTimerRef.current = null
      if (controlPttStateRef.current !== 'arming') return
      // #6752 review: voice may have been disabled / made unavailable / already
      // started during the hold — never open the mic in that case.
      if (!pttArmableRef.current) {
        controlPttStateRef.current = 'idle'
        return
      }
      controlPttStateRef.current = 'recording'
      if (focusComposerFirst) textareaRef.current?.focus()
      startVoiceAtCaret()
    }, CONTROL_PTT_HOLD_MS)
  }, [clearControlPttTimer, startVoiceAtCaret])

  const handleControlPttKeyDown = useCallback((e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== 'Control') return false
    if (!voiceInput?.isAvailable || disabled || voiceInput.isRecording) return false
    if (e.metaKey || e.altKey || e.shiftKey) return false
    if (controlPttStateRef.current !== 'idle') return true

    armControlPtt(false)
    return true
  }, [voiceInput, disabled, armControlPtt])

  const handleControlPttKeyUp = useCallback((e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== 'Control') return
    if (controlPttStateRef.current === 'arming') {
      clearControlPttTimer()
      controlPttStateRef.current = 'idle'
    } else {
      stopControlPttRecording()
    }
  }, [clearControlPttTimer, stopControlPttRecording])

  const handleControlPttBlur = useCallback(() => {
    cancelControlPttArm()
    stopControlPttRecording()
  }, [cancelControlPttArm, stopControlPttRecording])

  // A pointer press while Control is held means Control was a click-modifier
  // (e.g. macOS Ctrl+click / right-click), NOT a push-to-talk hold. Mouse events
  // fire no keydown, so without this an armed Control-hold would still tip into
  // recording ~250ms later and open the mic. Cancelling the arm (and stopping an
  // already-live Control-hold capture) on pointer-down closes that gesture hole.
  // A mic-button recording is unaffected — it never enters the 'recording' state
  // this guards on.
  const handleControlPttPointerDown = useCallback(() => {
    cancelControlPttArm()
    stopControlPttRecording()
  }, [cancelControlPttArm, stopControlPttRecording])

  // #6637 — window-scoped push-to-talk. The composer-scoped textarea handlers
  // above only fire when the composer is focused; this document-level listener
  // extends the Control-hold gesture to anywhere in the Chroxy window. It stays
  // out of the way when focus is in the composer (its own handler owns that) or
  // in some OTHER editable element (never hijack another field's Control), and
  // on fire it focuses the composer so the transcript lands there. Voice
  // availability + the shared `controlPttStateRef` mean the two handlers can't
  // double-arm, and keyup/pointerdown teardown is idempotent across both.
  useEffect(() => {
    if (!voiceInput?.isAvailable || disabled) return

    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      // Any non-Control key during an arm/recording is a chord (Ctrl+Shift+…) or
      // a shortcut, not a push-to-talk hold — cancel the arm and stop a live
      // capture, mirroring the composer-scoped handler. Without this, pressing
      // Ctrl then Shift would still tip into recording ~250ms later (#6752
      // review). The cancel/stop helpers are internally guarded, so this is a
      // no-op unless we're actually arming/recording.
      if (e.key !== 'Control') {
        cancelControlPttArm()
        stopControlPttRecording()
        return
      }
      if (e.metaKey || e.altKey || e.shiftKey) return
      if (voiceInput.isRecording) return
      if (controlPttStateRef.current !== 'idle') return
      const active = document.activeElement
      if (active === textareaRef.current) return   // composer handler owns it
      if (isEditableElement(active)) return          // don't hijack another field
      armControlPtt(true)
    }
    const onKeyUp = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Control') return
      if (controlPttStateRef.current === 'arming') {
        clearControlPttTimer()
        controlPttStateRef.current = 'idle'
      } else {
        stopControlPttRecording()
      }
    }
    const onPointerDown = () => {
      cancelControlPttArm()
      stopControlPttRecording()
    }

    document.addEventListener('keydown', onKeyDown)
    document.addEventListener('keyup', onKeyUp)
    document.addEventListener('pointerdown', onPointerDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('keyup', onKeyUp)
      document.removeEventListener('pointerdown', onPointerDown)
    }
  }, [voiceInput?.isAvailable, voiceInput?.isRecording, disabled, armControlPtt, clearControlPttTimer, stopControlPttRecording, cancelControlPttArm])

  useEffect(() => {
    return () => {
      clearControlPttTimer()
      stopControlPttRecording()
      controlPttStateRef.current = 'idle'
    }
  }, [clearControlPttTimer, stopControlPttRecording])

  const toggleVoiceFromKeyboard = useCallback(() => {
    if (!voiceInput) return
    if (voiceInput.isRecording) {
      voiceInput.stop()
    } else {
      startVoiceAtCaret()
    }
  }, [voiceInput, startVoiceAtCaret])

  const handleKeyDown = useCallback((e: KeyboardEvent<HTMLTextAreaElement>) => {
    // #8064 — while an IME composition is in progress, the key that commits
    // the candidate (typically Enter) must not be treated as a composer
    // command. `isComposing` is the standard signal; Safari doesn't set it
    // reliably so `keyCode === 229` (the historical "still composing"
    // sentinel) is checked as a fallback. Bail out before any Enter/Tab/
    // arrow/Escape handling below — pickers, history recall, send, and
    // interrupt all live after this point.
    if (isImeComposing(e)) return

    if (e.key === 'Control') {
      if (handleControlPttKeyDown(e)) return
    } else {
      cancelControlPttArm()
      stopControlPttRecording()
    }

    if (voiceInput?.isAvailable && !disabled && isVoiceShortcut(e)) {
      e.preventDefault()
      toggleVoiceFromKeyboard()
      return
    }

    // Slash command picker keyboard handling
    if (slashPickerVisible) {
      if (e.key === 'Escape') {
        e.preventDefault()
        closePicker()
        return
      }
      if (e.key === 'Enter' && !e.metaKey && !e.ctrlKey) {
        if (filteredCommands.length > 0) {
          e.preventDefault()
          const idx = Math.min(selectedIndex, filteredCommands.length - 1)
          selectCommand(filteredCommands[idx]!.name)
          return
        }
        // #4342 — empty filtered list ("No commands found"). Close the picker
        // and fall through to the normal Enter handling below (sendOnEnter,
        // modifier checks, newline). Pre-fix this branch always
        // preventDefault'd + return'd, trapping the user with no way to send.
        closePicker()
      }
      // #7370 — Tab completes the highlighted command into the composer
      // WITHOUT sending (unlike Enter, which selects-and-sends nothing itself
      // but leaves the user one Enter away from dispatch — Tab is the
      // explicit two-step "accept, don't send" affordance). Reuses the exact
      // same insertion path as Enter/click (`selectCommand`) rather than a
      // second copy. Shift+Tab is excluded so it keeps moving focus backward
      // (never completes) — the picker only ever intercepts plain Tab.
      if (e.key === 'Tab' && !e.shiftKey) {
        if (filteredCommands.length > 0) {
          e.preventDefault()
          const idx = Math.min(selectedIndex, filteredCommands.length - 1)
          selectCommand(filteredCommands[idx]!.name)
          return
        }
        // Nothing to complete (e.g. "No commands found") — close the picker
        // and let Tab fall through to default focus behaviour, mirroring the
        // #4342 empty-filter Enter handling above.
        closePicker()
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setSelectedIndex(i => Math.min(i + 1, filteredCommands.length - 1))
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        setSelectedIndex(i => Math.max(0, i - 1))
        return
      }
    }

    // File picker keyboard handling
    if (filePickerOpen) {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        // #6823: bound spans files + MCP resources.
        setFileSelectedIndex(i => pickerItemCount === 0 ? 0 : Math.min(i + 1, pickerItemCount - 1))
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        setFileSelectedIndex(i => Math.max(0, i - 1))
        return
      }
      if (e.key === 'Enter') {
        e.preventDefault()
        if (pickerItemCount > 0) {
          selectPickerIndex(fileSelectedIndex)
        }
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        setFilePickerOpen(false)
        setFileSelectedIndex(0)
        return
      }
      // #7370 — same Tab-completes-without-sending affordance as the slash
      // picker above, so the two pickers behave identically. Reuses the
      // Enter/click insertion path (`selectPickerIndex`). Shift+Tab is
      // excluded so it keeps moving focus backward.
      if (e.key === 'Tab' && !e.shiftKey) {
        if (pickerItemCount > 0) {
          e.preventDefault()
          selectPickerIndex(fileSelectedIndex)
          return
        }
        // Nothing to complete (e.g. still loading, or no matches) — close
        // the picker and let Tab fall through to default focus behaviour.
        setFilePickerOpen(false)
        setFileSelectedIndex(0)
      }
    }

    // #3698 — terminal-style Up/Down history. Only fires when:
    //   - both pickers are closed (handled above, which return early),
    //   - history exists,
    //   - selection is collapsed (no text selected — preserves shift-select),
    //   - and the caret is at a textarea boundary (start for Up, end for Down,
    //     mirroring the "first line / last line" heuristic).
    // We use absolute caret positions (`selectionStart === 0` for Up,
    // `selectionStart === value.length` for Down) so a multi-line draft only
    // recalls history when the user is *already* at the very top or bottom —
    // line-up / line-down movement inside the textarea still works normally.
    if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && userMessageHistory && userMessageHistory.length > 0) {
      const ta = e.currentTarget
      const start = ta.selectionStart
      const end = ta.selectionEnd
      const collapsed = start === end
      const atStart = start === 0
      const atEnd = start === value.length
      if (collapsed) {
        if (e.key === 'ArrowUp' && (atStart || atEnd)) {
          // `historyIndex` is a depth: 0 = newest, length-1 = oldest. Up walks
          // deeper into history; we silently swallow Up at the oldest entry
          // rather than wrapping (matches bash/zsh).
          if (historyIndex === null) {
            e.preventDefault()
            setDraftBeforeCycle(value)
            recallHistoryAtDepth(0)
            return
          }
          if (historyIndex < userMessageHistory.length - 1) {
            e.preventDefault()
            recallHistoryAtDepth(historyIndex + 1)
            return
          }
          // At the oldest entry — preventDefault so the caret doesn't jump out
          // of the textarea, but don't update value.
          e.preventDefault()
          return
        }
        if (e.key === 'ArrowDown' && atEnd && historyIndex !== null) {
          e.preventDefault()
          if (historyIndex > 0) {
            recallHistoryAtDepth(historyIndex - 1)
          } else {
            // Down past the newest entry → exit cycling, restore draft.
            restoreDraftBeforeCycle()
          }
          return
        }
      }
    }

    if (e.key === 'Enter') {
      if (sendOnEnter && !e.shiftKey) {
        e.preventDefault()
        send()
      } else if (!sendOnEnter && (e.metaKey || e.ctrlKey)) {
        e.preventDefault()
        send()
      }
    } else if (e.key === 'Escape') {
      // #3698 — while cycling history, Escape exits cycling and restores the
      // stashed draft instead of firing the interrupt. Once cycling is reset,
      // Escape resumes its original behaviour (`onInterrupt`).
      if (historyIndex !== null) {
        e.preventDefault()
        restoreDraftBeforeCycle()
        return
      }
      e.preventDefault()
      // #9243 — a held key auto-repeats; one physical press interrupts once.
      if (!isFreshKeyPress(e)) return
      // #9708: not connected, the interrupt cannot reach the server, and Stop is disabled.
      if (disabled) return
      onInterrupt()
    } else if ((e.key === 'l' || e.key === 'L') && (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey) {
      // #3853: Cmd+L (mac) / Ctrl+L (linux/win) clears the composer. Only
      // preventDefault on a non-empty composer so the browser's native
      // Ctrl+L (address-bar focus on Chrome/Edge) still works when there's
      // nothing to clear.
      if (clearComposer()) {
        e.preventDefault()
      }
    }
  }, [handleControlPttKeyDown, cancelControlPttArm, stopControlPttRecording, voiceInput?.isAvailable, disabled, isVoiceShortcut, toggleVoiceFromKeyboard, slashPickerVisible, filePickerOpen, filteredFiles, fileSelectedIndex, selectFile, send, onInterrupt, closePicker, selectCommand, filteredCommands, selectedIndex, sendOnEnter, clearComposer, userMessageHistory, value, historyIndex, recallHistoryAtDepth, restoreDraftBeforeCycle, pickerItemCount, selectPickerIndex])

  const handleChange = useCallback((e: ChangeEvent<HTMLTextAreaElement>) => {
    const newValue = e.target.value
    setValue(newValue)

    // #3698 — any direct user edit exits cycling. We only reset when the new
    // value isn't the one we just recalled (recallHistoryAtDepth's setValue()
    // flows through the parent and re-renders, but onChange itself doesn't
    // fire for controlled updates). The cheap guard is "did `historyIndex`
    // get set?" — programmatic recall sets it; real user typing leaves it
    // untouched before this handler runs. The recalled-text equality check
    // covers the edge case where the user retypes the recalled string
    // verbatim (rare).
    if (historyIndex !== null && userMessageHistory) {
      const recalled = userMessageHistory[userMessageHistory.length - 1 - historyIndex]
      if (newValue !== recalled) {
        setHistoryIndex(null)
        setDraftBeforeCycle('')
      }
    }

    // Slash command detection: "/" at start of input
    if (slashCommands && newValue.startsWith('/')) {
      if (!pickerOpen) {
        setPickerOpen(true)
        setSelectedIndex(0)
        onSlashTrigger?.()
      }
    } else {
      if (pickerOpen) {
        closePicker()
      }
    }

    // Detect @ trigger: the qualifying @ at the caret (#8433)
    const caretNow = e.target.selectionStart ?? newValue.length
    setCaret(caretNow)
    const atCaret = findAtTrigger(newValue, caretNow) >= 0
    if (filePickerFiles !== undefined && atCaret && !filePickerOpen) {
      setFilePickerOpen(true)
      setFileSelectedIndex(0)
      onFileTrigger?.()
    }

    // Close file picker once the caret is no longer inside an @ token
    if (filePickerOpen && !atCaret) {
      setFilePickerOpen(false)
      setFileSelectedIndex(0)
    }
  }, [slashCommands, pickerOpen, closePicker, onSlashTrigger, filePickerFiles, filePickerOpen, onFileTrigger, historyIndex, userMessageHistory, setValue])

  // #8433 — caret moves without an edit (arrows, click): keep the filter in step
  // and close the picker once the caret leaves its @ token. Reads the live
  // textarea value, not a render closure that may not have caught up yet.
  const handleSelect = useCallback((e: SyntheticEvent<HTMLTextAreaElement>) => {
    const { value: text, selectionStart } = e.currentTarget
    setCaret(selectionStart)
    if (filePickerOpen && findAtTrigger(text, selectionStart) < 0) {
      setFilePickerOpen(false)
      setFileSelectedIndex(0)
    }
  }, [filePickerOpen])

  // Merge voice transcript into input value via effect (not during render)
  const prevTranscriptRef = useRef('')
  useEffect(() => {
    if (voiceInput?.isRecording && voiceInput.transcript && voiceInput.transcript !== prevTranscriptRef.current) {
      prevTranscriptRef.current = voiceInput.transcript
      const prefix = value.slice(0, dictationStartRef.current)
      const separator = prefix.length > 0 && !prefix.endsWith(' ') ? ' ' : ''
      // #5610 — preserve any text that followed the anchor so caret-anchored
      // dictation splices in place instead of truncating the rest of the draft.
      const suffix = dictationSuffixRef.current
      const trailing = suffix.length > 0 && !suffix.startsWith(' ') ? ' ' : ''
      setValue(prefix + separator + voiceInput.transcript + trailing + suffix)
    }
    if (!voiceInput?.isRecording && prevTranscriptRef.current) {
      prevTranscriptRef.current = ''
    }
  }, [voiceInput?.isRecording, voiceInput?.transcript, value])

  const handleMicPress = useCallback(() => {
    if (!voiceInput) return
    if (voiceInput.isRecording) {
      voiceInput.stop()
    } else {
      dictationStartRef.current = value.length
      dictationSuffixRef.current = ''
      voiceInput.start()
    }
  }, [voiceInput, value.length])

  const hasChips = dedupedAttachments && dedupedAttachments.length > 0

  // #6763 — hand files to the intake and keep its refusal lines on screen until
  // the next successful attach or send. A thrown intake is reported, not lost.
  const attachFiles = useCallback(async (files: File[]) => {
    if (!onAttachFiles || files.length === 0) return
    try {
      const result = await onAttachFiles(files)
      setAttachNotice(result?.rejected ?? [])
    } catch {
      setAttachNotice(['Could not attach the selected files.'])
    }
  }, [onAttachFiles])

  const handlePickedFiles = useCallback((e: ChangeEvent<HTMLInputElement>) => {
    const picked = e.target.files ? Array.from(e.target.files) : []
    // Reset first so choosing the same file again fires another change event.
    e.target.value = ''
    if (picked.length > 0) void attachFiles(picked)
  }, [attachFiles])

  const handlePaste = useCallback((e: ClipboardEvent<HTMLTextAreaElement>) => {
    if (disabled) return
    // Image paste takes priority — only fall through to text handling when
    // the clipboard has no image payload.
    const files = e.clipboardData?.files
    if (onAttachFiles && files && files.length > 0) {
      // #6763 — clipboard files are always validated, so a refusal is never
      // silent. The paste is taken over when at least one file can be attached
      // or there is no text to fall back to. A clipboard with text and only
      // unsupported files (a file manager copy: the file plus its name as text)
      // still pastes the text as before, and the files are named in the notice.
      const clipboardText = e.clipboardData?.getData?.('text/plain') ?? ''
      const picked = Array.from(files)
      if (hasAttachableFile(files) || !clipboardText) {
        e.preventDefault()
        void attachFiles(picked)
        return
      }
      void attachFiles(picked)
    } else if (onImagePaste && files && files.length > 0) {
      const imageFiles = filterImageFiles(files)
      if (imageFiles.length > 0) {
        e.preventDefault()
        onImagePaste(imageFiles)
        return
      }
    }
    // #3797 — large text paste → collapse to inline marker.
    if (onLargePaste) {
      let text = e.clipboardData?.getData('text/plain') ?? ''
      // Fallback for sources that put HTML on the clipboard with an empty
      // text/plain payload — common when copying rendered markdown out of
      // Tauri's WKWebView (the visible chat view in chroxy itself) or out
      // of other WebKit/Mac apps. Strip tags and reuse the same threshold.
      // #3844 — also fall through when text/plain is present but
      // whitespace-only (some Electron apps / browser extensions emit
      // `"   "` or `"\n\n"` alongside meaningful HTML).
      if (!text.trim()) {
        const html = e.clipboardData?.getData('text/html') ?? ''
        if (html) text = htmlToPlainText(html)
      }
      if (text && shouldCollapsePaste(text)) {
        e.preventDefault()
        const marker = onLargePaste(text)
        const el = textareaRef.current
        const start = el?.selectionStart ?? value.length
        const end = el?.selectionEnd ?? value.length
        const next = value.slice(0, start) + marker + value.slice(end)
        setValue(next)
        // Position the cursor immediately after the inserted marker on the
        // next tick so React has re-rendered with the new value.
        requestAnimationFrame(() => {
          const t = textareaRef.current
          if (!t) return
          const caret = start + marker.length
          t.setSelectionRange(caret, caret)
          t.focus()
        })
      }
    }
  }, [disabled, onImagePaste, onAttachFiles, attachFiles, onLargePaste, value, setValue])

  const [dragging, setDragging] = useState(false)

  const dropEnabled = Boolean(onAttachFiles || onImageDrop)

  const handleDragOver = useCallback((e: DragEvent<HTMLDivElement>) => {
    e.preventDefault()
    if (e.dataTransfer) {
      e.dataTransfer.dropEffect = disabled || !dropEnabled ? 'none' : 'copy'
    }
  }, [disabled, dropEnabled])

  const handleDragEnter = useCallback((e: DragEvent<HTMLDivElement>) => {
    if (!dropEnabled) return
    e.preventDefault()
    setDragging(true)
  }, [dropEnabled])

  const handleDragLeave = useCallback((_e: DragEvent<HTMLDivElement>) => {
    if (!dropEnabled) return
    setDragging(false)
  }, [dropEnabled])

  const handleDrop = useCallback((e: DragEvent<HTMLDivElement>) => {
    e.preventDefault()
    setDragging(false)
    if (disabled || !dropEnabled) return
    const files = e.dataTransfer?.files
    if (!files || files.length === 0) return
    if (onAttachFiles) {
      // #6763 — every dropped file goes to the intake, which attaches the good
      // ones and reports the rest; nothing is silently filtered out.
      void attachFiles(Array.from(files))
      return
    }
    const imageFiles = filterImageFiles(files)
    if (imageFiles.length > 0) {
      onImageDrop?.(imageFiles)
    }
  }, [disabled, dropEnabled, onAttachFiles, attachFiles, onImageDrop])

  // #4403 — keep the overlay scroll-sync handler referentially stable so
  // every keystroke (while the highlight overlay is on) doesn't allocate a
  // fresh function. Only `overlayRef` is read, which is a ref, so this has
  // no closure deps.
  const handleOverlayScrollSync = useCallback((e: UIEvent<HTMLTextAreaElement>) => {
    const ov = overlayRef.current
    if (ov) ov.scrollTop = e.currentTarget.scrollTop
  }, [])

  const hasImages = imageAttachments && imageAttachments.length > 0
  // #6763 — the tray holds images and documents in one list; indices passed to
  // `onRemoveImage` are positions in that combined list.
  const trayImages = (imageAttachments ?? []).flatMap((att, index) => isDocumentAttachment(att) ? [] : [{ att, index }])
  const trayDocuments = (imageAttachments ?? []).flatMap((att, index) => isDocumentAttachment(att) ? [{ att, index }] : [])

  // Chat redesign #6391 composer state lozenge (Phase 1 deferred item): a
  // pure text formatter (shared with the mobile twin via store-core) so the
  // dashboard and mobile copy can't drift. Hidden entirely at idle/undefined
  // — `null` here means "render nothing", not an empty badge.
  const lozengeText = useMemo(
    () => formatComposerLozenge(chatActivityState, queuedCount ?? 0),
    [chatActivityState, queuedCount],
  )

  return (
    <div
      className={`input-bar${dragging ? ' dragging' : ''}${lozengeText ? ' input-bar--with-lozenge' : ''}`}
      data-testid="input-bar"
      data-activity-state={chatActivityState}
      onDragOver={handleDragOver}
      onDragEnter={handleDragEnter}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {/* Chat redesign #6391 (composer state lozenge, Phase 1): absolutely-
          positioned badge on the composer's top-left edge, straddling the
          live hairline above. Presentational only (aria-hidden) — it repeats
          the hairline's `data-activity-state` color as a label + the queued
          count, it doesn't introduce new information a screen-reader user
          would be missing (the Stop/Send controls and ActivityIndicator
          already cover turn-active state accessibly). */}
      {lozengeText && (
        <span className="input-bar-lozenge" data-testid="input-bar-lozenge" aria-hidden="true">
          {lozengeText}
        </span>
      )}
      {filePickerOpen && filePickerFiles !== undefined && (
        <FilePicker
          files={filePickerFiles}
          resources={mcpResources}
          filter={fileFilter}
          onSelect={selectFile}
          onSelectResource={selectResource}
          onClose={() => { setFilePickerOpen(false); setFileSelectedIndex(0) }}
          selectedIndex={fileSelectedIndex}
        />
      )}
      {hasChips && (
        <div className="attachment-chips" data-testid="attachment-chips">
          {dedupedAttachments.map(att => (
            <AttachmentChip
              key={att.path}
              name={att.name}
              path={att.path}
              onRemove={() => onRemoveAttachment?.(att.path)}
            />
          ))}
        </div>
      )}
      {hasImages && trayImages.length > 0 && (
        <div className="image-thumbnails" data-testid="image-thumbnails">
          {trayImages.map(({ att, index }) => (
            <ImageThumbnail
              key={`${att.name}-${index}`}
              data={att.data}
              mediaType={att.mediaType}
              name={att.name}
              onRemove={() => onRemoveImage?.(index)}
            />
          ))}
          {trayImages.length > 1 && (
            <span className="image-count">{trayImages.length} images</span>
          )}
        </div>
      )}
      {trayDocuments.length > 0 && (
        <div className="attachment-chips document-chips" data-testid="document-chips">
          {trayDocuments.map(({ att, index }) => (
            <DocumentChip
              key={`${att.name}-${index}`}
              name={att.name}
              size={att.size}
              onRemove={() => onRemoveImage?.(index)}
            />
          ))}
        </div>
      )}
      {attachNotice.length > 0 && (
        <div className="input-bar-attach-notice" role="alert" data-testid="attach-notice">
          {attachNotice.map((line, i) => (
            <div key={i}>{line}</div>
          ))}
        </div>
      )}
      {pendingMcpResources && pendingMcpResources.length > 0 && (
        <div className="attachment-chips mcp-resource-pending-chips" data-testid="mcp-resource-pending-chips">
          {pendingMcpResources.map(p => (
            <span key={p.id} className="attachment-chip" data-testid="mcp-resource-pending-chip" role="status">
              <span className="chip-filename">Fetching MCP resource · {p.label}…</span>
              <button
                type="button"
                className="chip-remove"
                data-testid="mcp-resource-pending-cancel"
                aria-label={`Cancel fetching ${p.label}`}
                onClick={() => onCancelMcpResource?.(p.id)}
              >
                &times;
              </button>
            </span>
          ))}
        </div>
      )}
      {pastedTextBlocks && pastedTextBlocks.length > 0 && (
        <div className="attachment-chips pasted-text-chips" data-testid="pasted-text-chips">
          {pastedTextBlocks.map(block => {
            let lineCount = 1
            for (let i = 0; i < block.content.length; i++) {
              if (block.content.charCodeAt(i) === 10) lineCount++
            }
            return (
              <PastedTextChip
                key={block.id}
                id={block.id}
                lineCount={lineCount}
                charCount={block.content.length}
                label={block.label}
                source={block.source}
                secretWarning={block.secretWarning}
                onInspect={onInspectPastedText ?? (() => {})}
                onRemove={onRemovePastedText ?? (() => {})}
              />
            )
          })}
        </div>
      )}
      <span id={shortcutsId} className="sr-only">
        {sendOnEnter ? 'Press Enter to send, Shift+Enter for newline, Escape to interrupt' : 'Press Cmd/Ctrl+Enter to send, Escape to interrupt'}
        {voiceInput?.isAvailable ? ', hold Control for voice input, Cmd/Ctrl+Shift+M to toggle voice input' : ''}
      </span>
      {slashPickerVisible && slashCommands && (
        <SlashCommandPicker
          commands={slashCommands}
          filter={slashFilter}
          onSelect={selectCommand}
          onClose={closePicker}
          selectedIndex={selectedIndex}
        />
      )}
      {isBusy && !isStreaming && (
        <div className="thinking-indicator" data-testid="thinking-indicator">
          <span className="thinking-dot" /><span className="thinking-dot" /><span className="thinking-dot" />
          <span className="thinking-text">Thinking...</span>
        </div>
      )}
      {evaluatorState.kind !== 'idle' && (
        <EvaluatorPanel
          state={evaluatorState}
          onApplyRewrite={applyRewrite}
          onDismiss={dismissEvaluator}
        />
      )}
      {/* #5668 — surface voice recognition/helper failures instead of
          flipping the mic off silently. `voiceInput.error` is cleared on the
          next start(), so retrying dismisses it. role="alert" announces it to
          screen readers (the failure is otherwise invisible). */}
      {voiceInput?.error && (
        <div className="voice-error" data-testid="voice-error" role="alert">
          <span className="voice-error-icon" aria-hidden="true">⚠</span>
          <span className="voice-error-text">{voiceInput.error}</span>
        </div>
      )}
      <div className={`input-bar-textarea-wrap${tokens ? ' has-overlay' : ''}`}>
        {tokens && (
          // Mirror div behind the textarea (#4306). Identical box metrics
          // (font, padding, line-height, white-space) are enforced in CSS
          // via the .input-bar-textarea-wrap.has-overlay selector pair so
          // the overlay characters land in the same x/y as the textarea's
          // own characters. aria-hidden because the textarea is the
          // authoritative input — the overlay is purely visual.
          <div
            ref={overlayRef}
            className="input-bar-textarea-overlay"
            aria-hidden="true"
            data-testid="thinking-keyword-overlay"
          >
            {tokens.map((tok, i) => (
              tok.kind === 'keyword'
                ? <span key={i} className="thinking-keyword" data-testid="thinking-keyword">{tok.text}</span>
                : <span key={i}>{tok.text}</span>
            ))}
            {/* Trailing whitespace handling: a trailing newline at the end
                of the textarea content doesn't create a new line in a
                contenteditable-style div without an explicit terminator.
                Append a zero-width space inside a span so the overlay's
                height matches the textarea's when the user ends with `\n`. */}
            {value.endsWith('\n') && <span>{'​'}</span>}
          </div>
        )}
        <textarea
          ref={textareaRef}
          value={value}
          onChange={handleChange}
          onSelect={handleSelect}
          onKeyDown={handleKeyDown}
          onKeyUp={handleControlPttKeyUp}
          onBlur={handleControlPttBlur}
          onMouseDown={handleControlPttPointerDown}
          onPaste={handlePaste}
          // Scroll-sync the overlay to the textarea so multi-line drafts
          // keep keyword highlights aligned as the user scrolls within the
          // textarea. Direct DOM write (not state) — same reason as
          // autoResizeComposer. Handler is memoised (#4403)
          // so it doesn't churn a fresh function per keystroke.
          onScroll={tokens ? handleOverlayScrollSync : undefined}
          disabled={disabled}
          placeholder={isBusy && !disabled ? 'Type to send follow-up...' : placeholder}
          aria-label="Message input"
          aria-describedby={joinDescribedBy(shortcutsId, disabledReasonId)}
          rows={1}
        />
      </div>
      {sendStatus && (
        // #8222: a disabled composer's line describes the connection phase, which
        // ConnectionAnnouncer already announces; only the session-readiness
        // sentences (composer enabled) are a live region.
        <div id={sendStatusId} className="input-bar-send-status" role={disabled ? undefined : 'status'} data-testid="input-bar-send-status">
          {sendStatus}
        </div>
      )}
      {(isStreaming || isBusy) && (
        <DisabledReason id={stopStatusId} reason={stopReason} testId="input-bar-stop-status" />
      )}
      <div className="input-bar-actions">
        {/* Chat redesign #6391 (slice 5): always-visible Enter-mode keyhint so
            the send key is never a guess. aria-hidden — the sr-only
            #shortcutsId span above carries the full hint for screen readers. */}
        <span className="input-bar-keyhint" aria-hidden="true" data-testid="input-bar-keyhint">
          {sendOnEnter ? '⏎ send · ⇧⏎ newline' : '⌘⏎ send'}
        </span>
        {onAttachFiles && (
          <>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              hidden
              accept={FILE_PICKER_ACCEPT}
              data-testid="attach-file-input"
              onChange={handlePickedFiles}
              tabIndex={-1}
              aria-hidden="true"
            />
            <button
              data-testid="attach-button"
              className="btn-attach"
              type="button"
              onClick={() => fileInputRef.current?.click()}
              disabled={disabled}
              aria-label="Attach files"
              aria-describedby={disabledReasonId}
              title="Attach images, PDF, txt, md, csv or json files"
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48" />
              </svg>
            </button>
          </>
        )}
        {voiceInput?.isAvailable && (
          <button
            data-testid="mic-button"
            className={`btn-mic${voiceInput.isRecording ? ' recording' : ''}`}
            onClick={handleMicPress}
            disabled={disabled}
            aria-describedby={disabledReasonId}
            type="button"
            aria-label={voiceInput.isRecording ? 'Stop recording' : 'Start voice input'}
            aria-keyshortcuts="Control Meta+Shift+M Control+Shift+M"
            title={voiceInput.isRecording ? 'Stop recording' : 'Hold Control to dictate, or Cmd/Ctrl+Shift+M to toggle'}
          >
            {voiceInput.isRecording ? (
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <rect x="6" y="6" width="12" height="12" rx="2" />
              </svg>
            ) : (
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
                <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
                <line x1="12" x2="12" y1="19" y2="22" />
              </svg>
            )}
          </button>
        )}
        {onEvaluate && !((isStreaming || isBusy) && !value.trim()) && (
          <button
            data-testid="evaluate-button"
            className="btn-evaluate"
            onClick={handleEvaluate}
            disabled={disabled || !value.trim() || evaluatorState.kind === 'pending'}
            aria-describedby={disabledReasonId}
            type="button"
            aria-label="Evaluate this draft before sending"
            title="Evaluate this draft message — Claude opus will check it for clarity before you send."
          >
            {evaluatorState.kind === 'pending' ? 'Evaluating…' : 'Evaluate'}
          </button>
        )}
        {/* #3850: while a turn is in flight, Stop must stay reachable even
            when the user has typed a follow-up. Pre-fix, the toggle was
            gated on `!value.trim()` — typing anything hid Stop and forced
            users to either clear the input or hit Escape (undiscoverable).
            Now both buttons appear side-by-side when busy + draft, mirroring
            Claude.ai / ChatGPT's queued-follow-up UX. Stop keeps the
            rightmost position so its location is stable across all
            busy states. */}
        {(isStreaming || isBusy) ? (
          <>
            {/* #3903 — gate on `canSubmit` (mirrors send()) so the Send
                button surfaces for attachment-only follow-ups (file picks,
                images, collapsed pastes) — not just typed text. Pre-fix,
                dragging a file in while a turn was in flight showed only
                Stop; the queue affordance was unreachable until the user
                typed a character or waited for the turn to end. */}
            {canSubmit && (
              <button
                data-testid="send-button"
                className="btn-send"
                onClick={send}
                disabled={disabled || sendInhibited}
                aria-describedby={sendReasonId}
                type="button"
                aria-label="Send follow-up"
              >
                Send
              </button>
            )}
            <button
              data-testid="interrupt-button"
              className="btn-interrupt"
              onClick={onInterrupt}
              // #9271: a held Enter must not click once per auto-repeat.
              onKeyDown={suppressRepeatedActivation}
              // #9708: not connected, the interrupt cannot reach the server; say why instead of
              // pressing a control that does nothing, or holding the press for a reconnect.
              disabled={disabled}
              aria-describedby={stopDescribedBy}
              type="button"
              aria-label="Stop generation"
            >
              Stop
            </button>
          </>
        ) : (
          <button
            data-testid="send-button"
            className="btn-send"
            onClick={send}
            disabled={disabled || sendInhibited}
            aria-describedby={sendReasonId}
            type="button"
            aria-label="Send message"
          >
            Send
          </button>
        )}
      </div>
    </div>
  )
}

// #3100: map upstream HTTP status to an actionable recovery hint. Returns
// null when there's no specific guidance to add — the generic error message
// is enough on its own.
function evaluatorRecoveryHint(status: number | undefined): string | null {
  if (status === 401 || status === 403) {
    return 'Check your ANTHROPIC_API_KEY.'
  }
  if (status === 429) {
    return 'Try again in a moment.'
  }
  if (typeof status === 'number' && status >= 500 && status < 600) {
    return 'Anthropic upstream is unavailable — try again shortly.'
  }
  return null
}

/**
 * Inline evaluator result panel (#3068). Renders one of:
 *   - pending spinner
 *   - error banner
 *   - verdict-specific result UI (forward / rewrite / clarify)
 */
function EvaluatorPanel({
  state,
  onApplyRewrite,
  onDismiss,
}: {
  state: Exclude<EvaluatorState, { kind: 'idle' }>
  onApplyRewrite: (rewrite: string) => void
  onDismiss: () => void
}) {
  if (state.kind === 'pending') {
    return (
      <div
        className="evaluator-panel evaluator-panel--pending"
        data-testid="evaluator-panel"
        role="status"
        aria-live="polite"
        aria-busy="true"
      >
        <span className="evaluator-spinner" aria-hidden="true" />
        <span className="evaluator-text">Evaluating draft…</span>
      </div>
    )
  }

  if (state.kind === 'error') {
    return (
      <div className="evaluator-panel evaluator-panel--error" data-testid="evaluator-panel" role="alert">
        <span className="evaluator-label">Evaluator error:</span>
        <span className="evaluator-text">{state.message}</span>
        <button type="button" className="evaluator-dismiss" onClick={onDismiss} aria-label="Dismiss">×</button>
      </div>
    )
  }

  // state.kind === 'result'
  const { result } = state

  if (result.error) {
    return (
      <div className="evaluator-panel evaluator-panel--error" data-testid="evaluator-panel" role="alert">
        <span className="evaluator-label">Evaluator error ({result.error.code}):</span>
        <span className="evaluator-text">{result.error.message}</span>
        {(() => {
          // #3100: surface a specific recovery hint when the upstream API
          // returned a known status. The server passes the numeric status
          // through `error.status` so we can branch without parsing the
          // sanitized `message` string.
          const hint = evaluatorRecoveryHint(result.error.status)
          if (!hint) return null
          return (
            <span className="evaluator-hint" data-testid="evaluator-hint">{hint}</span>
          )
        })()}
        <button type="button" className="evaluator-dismiss" onClick={onDismiss} aria-label="Dismiss">×</button>
      </div>
    )
  }

  const verdict = result.verdict
  const reasoning = result.reasoning || ''

  if (verdict === 'forward') {
    return (
      <div
        className="evaluator-panel evaluator-panel--forward"
        data-testid="evaluator-panel"
        data-verdict="forward"
        role="status"
        aria-live="polite"
      >
        <span className="evaluator-label">Looks clear.</span>
        {reasoning && <span className="evaluator-text">{reasoning}</span>}
        <button type="button" className="evaluator-dismiss" onClick={onDismiss} aria-label="Dismiss">×</button>
      </div>
    )
  }

  if (verdict === 'rewrite' && result.rewritten) {
    return (
      <div
        className="evaluator-panel evaluator-panel--rewrite"
        data-testid="evaluator-panel"
        data-verdict="rewrite"
        role="status"
        aria-live="polite"
      >
        <div className="evaluator-row">
          <span className="evaluator-label">Suggested rewrite</span>
          {reasoning && <span className="evaluator-text">— {reasoning}</span>}
        </div>
        <pre className="evaluator-rewrite-text">{result.rewritten}</pre>
        <div className="evaluator-actions">
          <button
            type="button"
            className="btn-evaluator-apply"
            data-testid="evaluator-apply"
            onClick={() => onApplyRewrite(result.rewritten!)}
          >
            Apply rewrite
          </button>
          <button type="button" className="btn-evaluator-dismiss" onClick={onDismiss}>
            Keep original
          </button>
        </div>
      </div>
    )
  }

  if (verdict === 'clarify' && result.clarification) {
    return (
      <div
        className="evaluator-panel evaluator-panel--clarify"
        data-testid="evaluator-panel"
        data-verdict="clarify"
        role="status"
        aria-live="polite"
      >
        <div className="evaluator-row">
          <span className="evaluator-label">Clarification needed</span>
          {reasoning && <span className="evaluator-text">— {reasoning}</span>}
        </div>
        <p className="evaluator-clarification">{result.clarification}</p>
        <div className="evaluator-actions">
          <button type="button" className="btn-evaluator-dismiss" onClick={onDismiss}>
            Got it
          </button>
        </div>
      </div>
    )
  }

  // Unknown shape — fail safe by surfacing the raw reasoning.
  return (
    <div
      className="evaluator-panel evaluator-panel--forward"
      data-testid="evaluator-panel"
      role="status"
      aria-live="polite"
    >
      <span className="evaluator-text">{reasoning || 'Evaluator returned an unexpected response.'}</span>
      <button type="button" className="evaluator-dismiss" onClick={onDismiss} aria-label="Dismiss">×</button>
    </div>
  )
}
