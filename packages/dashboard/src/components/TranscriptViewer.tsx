/**
 * TranscriptViewer — read-only viewer for a closed conversation's transcript
 * (#6863, epic #6765).
 *
 * Opened via the "View" action added alongside "Resume" in
 * `ConversationSearch` and the sidebar's `resumable` right-click menu
 * (`sidebarContextMenuItems.ts`). The transcript itself comes from the
 * read-only `request_conversation_transcript` endpoint (#6860) — reading a
 * CLOSED conversation straight off disk, with NO `SessionManager` entry and
 * NO provider process spawned on either side of the wire. Works uniformly
 * for conversations from providers whose `capabilities.resume === false`
 * (BYOK, Codex, Gemini, user-shell), for which Resume is refused outright.
 *
 * Read-only is structural, not just visual:
 *  - No composer/input is rendered anywhere in this component tree.
 *  - `ChatView` is driven with `renderMessage={transcriptRenderMessage}`,
 *    which reuses only the PRESENTATIONAL branches of the live chat renderer
 *    (`useMessageRenderer` — tool groups/bubbles, compaction/evaluator/MCP
 *    markers). It deliberately OMITS the interactive branches
 *    (`PermissionPrompt`/`QuestionPrompt`, whose `onRespond`/`onSelect` send
 *    live decisions, and the stall chips' `onRetry`, which resends a
 *    message) — anything transcriptRenderMessage doesn't handle falls back
 *    to ChatView's default row (a plain markdown/text bubble), never an
 *    interactive control.
 *  - The messages themselves live in the store's dedicated `transcriptViewer`
 *    slice, never `sessionStates` — see message-handler.ts's
 *    `applyTranscriptFrame` for how the wire frames are kept out of the
 *    live-session path entirely.
 *  - There is no callback prop here that can send input or respond to a
 *    prompt. `onClose` and `onRetry` (re-fetch) never leave the read-only view.
 *
 * The one deliberate exception (#9649): a conversation another app still has
 * open cannot be resumed, so it can only be read here. Once it is free, the
 * optional `onTakeOver` prop lets the user resume it as a live session — a
 * single, explicit, user-initiated button press that sends nothing but the
 * server's own `resume_conversation` for the conversation being viewed. The
 * button reads "Resume" for a conversation nobody held during this view, and
 * "Take over" once a holder was seen (or a refusal came back). It is
 * disabled while another process holds the conversation, and it is absent
 * unless the caller passes `canTakeOver` (so every existing caller renders
 * exactly as before). Nothing else in this tree can spawn a session.
 */
import { useCallback, useMemo, useState } from 'react'
import type { ChatMessage, ExpiredPermissionTurnSummary } from '@chroxy/store-core'
import { Modal } from './Modal'
import { ChatView, type ChatViewMessage } from './ChatView'
import { ToolGroup } from './ToolGroup'
import { ToolBubble } from './ToolBubble'
import { CompactionMarker } from './CompactionMarker'
import { EvaluatorRewriteBanner } from './EvaluatorPrompts'
import { McpPromptExpansionMarker } from './McpPromptExpansionMarker'
import { PermissionExpiredSummary } from './PermissionExpiredSummary'
import { useChatMessages } from '../hooks/useChatMessages'
import type { TranscriptViewerState } from '../store/types'
import { conversationCanResume, resumeConversationLabel, resumeUnavailableMessage } from '../lib/conversation-provider'
import './TranscriptViewer.css'

export interface TranscriptViewerProps {
  conversationId: string
  status: TranscriptViewerState['status']
  messages: ChatMessage[]
  error: string | null
  onClose: () => void
  onRetry: () => void
  /** False when the answer was "unsupported": retrying cannot change it, so no Retry. */
  canRetry?: boolean
  /**
   * #9649 — everything below is optional and computed by the caller (this
   * component stays presentational). A caller passing none of it renders the
   * plain read-only viewer.
   *
   * The conversation is listed and one the sidebar would offer to resume: show
   * the Take over control.
   */
  canTakeOver?: boolean
  /** Another process currently holds the conversation (its list entry says `inUse`). */
  held?: boolean
  /** The holder's name for use in a sentence (`conversationHolderName`). */
  holderName?: string
  /** A takeover request is in flight. */
  takeoverPending?: boolean
  /** The server's refusal of the last takeover; null when none. */
  takeoverRefusal?: string | null
  onTakeOver?: () => void
  /** The conversation's provider as the listing recorded it; null when none was. */
  provider?: string | null
  /** Refresh the conversation list to see whether the holder let go. */
  onRecheck?: () => void
}

/**
 * Presentational-only reuse of `useMessageRenderer`'s tool-group / tool-bubble
 * / marker branches — see the module doc above for why the interactive
 * branches are intentionally left out. Exported for direct unit testing.
 */
export function transcriptRenderMessage(
  msg: ChatViewMessage,
  chatToolGroupPayloads: Map<string, { messages: ChatMessage[]; isActive: boolean }>,
  chatTailMessageId: string | null,
  storeMsgMap: Map<string, ChatMessage>,
  permissionExpiredSummaries?: Map<string, ExpiredPermissionTurnSummary>,
) {
  if (msg.type === 'tool_group') {
    const payload = chatToolGroupPayloads.get(msg.id)
    if (!payload) return null
    // A closed conversation has no in-flight activity — always inactive.
    return <ToolGroup messages={payload.messages} isActive={false} isTail={msg.id === chatTailMessageId} resultsNotRecorded />
  }
  // #7365 — the end-of-turn expired-permission summary is purely
  // presentational (no live decision, unlike PermissionPrompt/QuestionPrompt),
  // so a closed conversation gets it too: whether a turn ran without a tool
  // it asked for is exactly the kind of thing worth seeing when reviewing a
  // finished transcript, and the jump link is a harmless no-op here (the
  // read-only view renders permission prompts as plain text, not the
  // interactive `PermissionPrompt` whose `perm-desc-<requestId>` anchor the
  // link targets).
  if (msg.type === 'permission-expired-summary') {
    const summary = permissionExpiredSummaries?.get(msg.id)
    if (!summary || summary.requestIds.length === 0) return null
    return (
      <PermissionExpiredSummary
        count={summary.count}
        tools={summary.tools}
        firstRequestId={summary.requestIds[0]!}
      />
    )
  }
  const storeMsg = storeMsgMap.get(msg.id)
  if (!storeMsg) return null

  if (storeMsg.type === 'tool_use' && storeMsg.toolUseId) {
    return (
      <ToolBubble
        toolName={storeMsg.tool || 'Tool'}
        toolUseId={storeMsg.toolUseId}
        input={storeMsg.toolInput}
        inputPartial={storeMsg.toolInputPartial}
        result={storeMsg.toolResult}
        serverName={storeMsg.serverName}
        isTail={msg.id === chatTailMessageId}
        resultImages={storeMsg.toolResultImages}
        childAgentEvents={storeMsg.childAgentEvents}
        resultsNotRecorded
      />
    )
  }
  if (storeMsg.type === 'system' && storeMsg.compactMetadata) {
    return <CompactionMarker meta={storeMsg.compactMetadata} />
  }
  if (storeMsg.type === 'system' && storeMsg.evaluator?.kind === 'rewrite') {
    return <EvaluatorRewriteBanner meta={storeMsg.evaluator} />
  }
  if (storeMsg.type === 'system' && storeMsg.mcpPromptExpansion) {
    return <McpPromptExpansionMarker meta={storeMsg.mcpPromptExpansion} />
  }
  // Permission prompts, question prompts, error chips, etc. all fall through
  // to ChatView's plain default row — content is still visible (the prompt's
  // text, the resolved answer summary if one was recorded), just without any
  // interactive control.
  return null
}

/**
 * #9652 — a tool call in a closed transcript arrives exactly as
 * `jsonl-reader.js` records it: the tool's name in `tool`, the call's input as
 * a JSON string in `content`, and no tool-use id or structured input (the
 * on-disk log pairs results by id, but the replay frames carry neither). The
 * live renderers (ToolBubble, ToolGroup) read `toolUseId` / `toolInput`, so
 * without this a call fell through to the plain text row and showed its raw
 * input JSON with no tool name. Rebuild those fields from what the frame does
 * carry and let the one live renderer draw it — no second summarizer.
 *
 * Never throws: an empty `content` leaves no input, unparseable (or non-object)
 * `content` is kept as the streamed-input text (the plain-text summary), and a missing name is "Tool".
 * The call is left WITHOUT a result: the transcript records none, and the
 * renderers are told so (`resultsNotRecorded`, set in `transcriptRenderMessage`)
 * rather than being handed a fake empty one, which read as a success tick and
 * "(no result)" (#9667). Messages that are not bare tool calls
 * (live-shaped ones with an id or input already) are returned untouched.
 */
export function withTranscriptToolFields(messages: ChatMessage[]): ChatMessage[] {
  return messages.map((m) => {
    if (m.type !== 'tool_use' || m.toolUseId || m.toolInput) return m
    let toolInput: ChatMessage['toolInput']
    let toolInputPartial: string | undefined
    if (typeof m.content === 'string' && m.content.trim() !== '') {
      try {
        const parsed: unknown = JSON.parse(m.content)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          toolInput = parsed as Record<string, unknown>
        } else {
          toolInputPartial = m.content
        }
      } catch {
        toolInputPartial = m.content
      }
    }
    return {
      ...m,
      tool: m.tool || 'Tool',
      toolUseId: m.id,
      toolInput,
      ...(toolInputPartial !== undefined ? { toolInputPartial } : null),
    }
  })
}

const NO_MESSAGES: ChatMessage[] = []

export function TranscriptViewer({
  conversationId, status, messages, error, onClose, onRetry, canRetry = true,
  canTakeOver = false, held = false, holderName = 'another app',
  takeoverPending = false, takeoverRefusal = null, onTakeOver, onRecheck, provider = null,
}: TranscriptViewerProps) {
  // Whether this open of the viewer ever saw the holder banner: once it has, a
  // free conversation says it is no longer open elsewhere, so the banner going
  // away reads as a change and not as a glitch. (Set during render, the React
  // pattern for state derived from a prop.)
  const [sawHolder, setSawHolder] = useState(held)
  if (held && !sawHolder) setSawHolder(true)
  const showTakeOver = canTakeOver && !!onTakeOver
  // "Resume" for a conversation nobody held during this view (opened from search
  // or the menu); "Take over" once a holder was seen or a refusal came back.
  const neverHeld = !held && !sawHolder && !takeoverRefusal
  const showReason = held && !takeoverPending
  // #7828: Resume is not possible for every provider's conversation; the control
  // stays visible, disabled, with the reason tied to it.
  const resumeBlockedReason = resumeUnavailableMessage(provider)
  const resumeBlocked = !conversationCanResume(provider)
  const reasonText = resumeBlocked ? resumeBlockedReason : `Close it in ${holderName} to take over.`
  const showAnyReason = resumeBlocked || showReason

  // #9667: nothing is drawn until the transcript is ready, yet `messages` is a
  // new array on every replayed frame while loading — so the helper (a JSON
  // parse per tool call) ran over the whole list once per frame. Run it once,
  // when loading ends.
  const toolMessages = useMemo(
    () => (status === 'ready' ? withTranscriptToolFields(messages) : NO_MESSAGES),
    [status, messages],
  )

  // Same pure pipeline the live session view uses (filter system events,
  // group contiguous tool runs, flatten) — reuse, not a fork.
  const { chatMessages, chatToolGroupPayloads, chatTailMessageId, storeMsgMap, permissionExpiredSummaries } = useChatMessages({
    storeMessages: toolMessages,
    streamingMessageId: null,
    // #7365 (review round 3, Critical #1) — this data source is the raw
    // on-disk Claude Code JSONL transcript (jsonl-reader.js), which never
    // carries a `result` entry, so the default 'marker' mode would find zero
    // turnBoundary marks and collapse the whole conversation into one
    // summary. 'user_input' position is sound here specifically because
    // this is Claude Code's own log of what the CLI/SDK actually did, not
    // chroxy's queue bookkeeping — see permission-turn-summary.ts's doc.
    turnBoundarySource: 'user_input',
    // #6894 — a closed conversation has no resolved-permission state and no
    // group payloads to draw a `permission-group` row from.
    groupResolvedPermissions: false,
  })

  const renderMessage = useCallback(
    (msg: ChatViewMessage) =>
      transcriptRenderMessage(msg, chatToolGroupPayloads, chatTailMessageId, storeMsgMap, permissionExpiredSummaries),
    [chatToolGroupPayloads, chatTailMessageId, storeMsgMap, permissionExpiredSummaries],
  )

  return (
    <Modal open onClose={onClose} title="Conversation transcript" maxWidth="900px">
      <p className="transcript-viewer-readonly-badge" data-testid="transcript-viewer-readonly-badge">
        Read-only — viewing does not resume this conversation.
      </p>
      {held && (
        <p className="transcript-viewer-holder-banner" role="status" data-testid="transcript-viewer-holder-banner">
          {resumeBlocked
            ? `Open in ${holderName}. Read-only here.`
            : `Open in ${holderName}. Read-only here until it is closed there.`}
        </p>
      )}
      {!held && showTakeOver && (sawHolder || !!takeoverRefusal) && (
        <p className="transcript-viewer-holder-banner transcript-viewer-holder-free" role="status" data-testid="transcript-viewer-holder-free">
          No longer open elsewhere.
        </p>
      )}
      {takeoverRefusal && (
        <p className="transcript-viewer-takeover-refusal" role="alert" data-testid="transcript-viewer-takeover-refusal">
          {takeoverRefusal}
        </p>
      )}
      <div
        className="transcript-viewer-body"
        data-testid="transcript-viewer-body"
        data-conversation-id={conversationId}
      >
        {status === 'loading' && (
          <div className="transcript-viewer-status" data-testid="transcript-viewer-loading">
            Loading transcript…
          </div>
        )}
        {status === 'error' && (
          <div className="transcript-viewer-status transcript-viewer-error" data-testid="transcript-viewer-error">
            {error || 'Failed to load transcript.'}
          </div>
        )}
        {status === 'ready' && chatMessages.length === 0 && (
          <div className="transcript-viewer-status" data-testid="transcript-viewer-empty">
            No messages in this conversation.
          </div>
        )}
        {status === 'ready' && chatMessages.length > 0 && (
          // ChatView windows/virtualizes above its own row-count threshold
          // (#5561) — a very large transcript renders exactly like a long
          // live session and never locks the UI.
          <ChatView messages={chatMessages} isStreaming={false} renderMessage={renderMessage} openPathInFiles={false} />
        )}
      </div>
      <div className="transcript-viewer-footer">
        {showTakeOver && (
          <div className="transcript-viewer-takeover">
            <button
              type="button"
              className="transcript-viewer-button transcript-viewer-button-tall"
              data-testid="transcript-viewer-take-over"
              disabled={held || takeoverPending || resumeBlocked}
              aria-describedby={showAnyReason ? 'transcript-viewer-take-over-reason' : undefined}
              onClick={onTakeOver}
            >
              {neverHeld || resumeBlocked
                ? (takeoverPending ? 'Resuming…' : resumeConversationLabel(provider))
                : (takeoverPending ? 'Taking over…' : 'Take over')}
            </button>
            {showAnyReason && (
              <span
                id="transcript-viewer-take-over-reason"
                className="transcript-viewer-takeover-reason"
                data-testid="transcript-viewer-take-over-reason"
              >
                {reasonText}
              </span>
            )}
            {held && onRecheck && !resumeBlocked && (
              <button
                type="button"
                className="transcript-viewer-button transcript-viewer-button-tall"
                data-testid="transcript-viewer-recheck"
                onClick={onRecheck}
              >
                Check again
              </button>
            )}
          </div>
        )}
        {status === 'error' && canRetry && (
          <button
            type="button"
            className="transcript-viewer-button"
            data-testid="transcript-viewer-retry"
            onClick={onRetry}
          >
            Retry
          </button>
        )}
        <button
          type="button"
          className="transcript-viewer-button"
          data-testid="transcript-viewer-close"
          onClick={onClose}
        >
          Close
        </button>
      </div>
    </Modal>
  )
}
