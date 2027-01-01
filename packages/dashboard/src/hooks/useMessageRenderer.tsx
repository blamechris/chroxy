import { useCallback, Fragment } from 'react'
import type { ReactNode } from 'react'
import type { ChatMessage, SessionInfo, ExpiredPermissionTurnSummary } from '@chroxy/store-core'
import { providerSupportsSingleMultiSelect, isRetryableAskUserQuestionError, resolvedPermissionOutcome, lastSentUserInput } from '@chroxy/store-core'
import type { ChatViewMessage } from '../components/ChatView'
import type { ConnectionState } from '../store/connection'
import type { ProviderCapabilities } from '../store/types'
import { ToolGroup } from '../components/ToolGroup'
import { ToolBubble } from '../components/ToolBubble'
import { PermissionPrompt } from '../components/PermissionPrompt'
import { stripExpiredNote } from '../utils/stripExpiredNote'
import { PermissionOutcomeRecord } from '../components/PermissionOutcomeRecord'
import { PermissionRecordGroup } from '../components/PermissionRecordGroup'
import { PermissionExpiredSummary } from '../components/PermissionExpiredSummary'
import { QuestionPrompt } from '../components/QuestionPrompt'
import { EvaluatorRewriteBanner } from '../components/EvaluatorPrompts'
import { CompactionMarker } from '../components/CompactionMarker'
import { TurnOutcomeMarker } from '../components/TurnOutcomeMarker'
import { MissingWorkspaceNotice } from '../components/MissingWorkspaceNotice'
import { EarlierHistoryNote } from '../components/EarlierHistoryNote'
import { McpPromptExpansionMarker } from '../components/McpPromptExpansionMarker'
import { StreamStallChip } from '../components/StreamStallChip'
import { AskUserQuestionStallChip } from '../components/AskUserQuestionStallChip'
import { ResumeUnknownChip } from '../components/ResumeUnknownChip'
import { AuthRequiredChip } from '../components/AuthRequiredChip'
import { formatQuestionAnswerSummary } from '../utils/questionAnswerSummary'

export interface UseMessageRendererArgs {
  storeMsgMap: Map<string, ChatMessage>
  chatToolGroupPayloads: Map<string, { messages: ChatMessage[]; isActive: boolean }>
  /**
   * #7365 — synthetic `permission-expired-summary` row id -> the turn's
   * aggregated expired-permission payload. Same shape as
   * `chatToolGroupPayloads`: the row's `id` has no store-side message to look
   * up in `storeMsgMap`, so it is handled before that lookup.
   */
  permissionExpiredSummaries: Map<string, ExpiredPermissionTurnSummary>
  /**
   * #6894 — synthetic `permission-group` row id -> the store message ids of the
   * identical resolved prompts it stands for. Same shape as
   * `chatToolGroupPayloads`' lookup; absent/empty means no group rows exist.
   */
  permissionPromptGroups?: Map<string, string[]>
  chatTailMessageId: string | null
  sendPermissionResponse: ConnectionState['sendPermissionResponse']
  sendUserQuestionResponse: ConnectionState['sendUserQuestionResponse']
  markPromptAnswered: ConnectionState['markPromptAnswered']
  storeMessages: ChatMessage[]
  sendInput: ConnectionState['sendInput']
  streamStallTimeoutMs: number | null
  allowMultiQuestionForm: boolean
  activeSessionProvider: string | null
  // #5791 — the active provider's advertised capabilities, used to gate the
  // claude-tui single-multiSelect form on the server's `multiSelectReinject` bit.
  activeSessionCaps?: ProviderCapabilities | null
  setViewMode: ConnectionState['setViewMode']
  stalledPromptIds: Set<string>
  gatedQuestionIds: ReadonlySet<string>
  /** #9072 — question cards to show as a disabled "Waiting for permission" placeholder. */
  waitingQuestionIds?: ReadonlySet<string>
  /**
   * #5667 — all connected sessions, used to label a permission prompt with the
   * session that asked (from the message's `originSessionId`). Only consulted
   * when more than one session exists.
   */
  sessions: SessionInfo[]
}

/**
 * #5667 — build a short "which session is asking" label, e.g. "ltl · CLI",
 * from a prompt's `originSessionId`. Returns undefined when there's no origin,
 * the session is unknown, or only one session exists (nothing to disambiguate).
 */
function buildSessionLabel(
  originSessionId: string | undefined,
  sessions: SessionInfo[],
): string | undefined {
  if (!originSessionId || sessions.length <= 1) return undefined
  const session = sessions.find(s => s.sessionId === originSessionId)
  if (!session) return undefined
  const name = session.name?.trim() || originSessionId
  const provider = session.provider?.trim()
  return provider ? `${name} · ${provider}` : name
}

/**
 * #6626 — recover the RAW permission description from a prompt message's stored
 * `content`. `handlePermissionRequest` composes `content` as `"${tool}: ${description}"`
 * (or the bare `tool` when the description is empty — see message-handler.ts).
 * `PermissionPrompt` re-prepends `"${tool}: "` itself, so feeding it the composed
 * `content` as its `description` prop doubled the tool label — the reported
 * `shell: shell: …` on Codex shell approvals (and any provider's prompt). Inverting
 * the exact composition here keeps the single source of truth in the message-handler
 * while stripping the redundant leading `"${tool}: "` before the card re-adds it.
 * Only the FIRST occurrence of the prefix is removed, so a description that itself
 * legitimately begins with `"${tool}: "` is preserved intact.
 */
export function permissionPromptDescription(content: string, tool?: string): string {
  if (!tool) return content
  if (content === tool) return ''
  const prefix = `${tool}: `
  return content.startsWith(prefix) ? content.slice(prefix.length) : content
}

/**
 * #6894 — the description a resolved-permission record shows.
 *
 * A prompt answered AFTER it expired (the #2833 race) carries the "(Expired ...)"
 * note `permission_expired` appended; the record states the outcome itself, so the
 * note is stripped as `PermissionPrompt` does for its own record. A recorded
 * `permissionOutcome` (a replay, a Stop) is shown as stored.
 */
function resolvedPermissionDescription(m: ChatMessage): string {
  const raw = permissionPromptDescription(m.content, m.tool)
  return (m.permissionOutcome ? raw : stripExpiredNote(raw)) || 'Permission requested'
}

/**
 * The compact record for a permission prompt that has ENDED, or `null` if `m`
 * has not (pending, a question, a placeholder, not a permission prompt).
 *
 * Two sources, one line:
 *   - #8348: rebuilt from the server's durable `permission_outcome` history entry
 *     (a session switch or a reload — the live card is not replayed);
 *   - #6630: ANSWERED while live — the `permission_resolved` echo stamps `answered`.
 * The same event, so the same collapsed DOM (`replay-parity-dom.test.tsx` pins it).
 *
 * #6894: every record expands to the full detail (the line clamps a long command
 * at three lines; the detail does not). Mobile's answered pill expands and its
 * replayed record does not, but here the two must stay byte-identical, so the
 * control is on both; a replayed record just knows less to show (`allowed`, not
 * "allowed for session").
 *
 * Never actionable, never pending, whatever fields a later write leaves on it.
 */
function renderResolvedPermissionRecord(m: ChatMessage, sessions: SessionInfo[]): ReactNode | null {
  const outcome = resolvedPermissionOutcome(m)
  if (!outcome) return null
  return (
    <PermissionOutcomeRecord
      requestId={m.requestId!}
      tool={m.tool || 'Unknown'}
      description={resolvedPermissionDescription(m)}
      outcome={outcome}
      detail={{
        // Only a decision outcome has a decision to name; a no-decision outcome
        // (expired, stopped) never reads one off a stray `answered`.
        decision: outcome === 'allowed' || outcome === 'denied' ? m.answered : undefined,
        sessionLabel: buildSessionLabel(m.originSessionId, sessions),
        toolInput: m.toolInput,
      }}
    />
  )
}

/**
 * The custom chat-message renderer (#5560): permission prompts, question
 * prompts, tool bubbles/groups, the evaluator-rewrite banner, and the
 * stream-stall / ask-user-question-stall / resume-unknown chips.
 *
 * Pure move out of App.tsx — the branch ladder, every prop, and the 14-entry
 * deps array are byte-identical to the inline `renderMessage` useCallback. The
 * renderer components are imported here instead of in App.
 */
export function useMessageRenderer(args: UseMessageRendererArgs): (msg: ChatViewMessage) => ReactNode {
  const {
    storeMsgMap,
    chatToolGroupPayloads,
    permissionExpiredSummaries,
    permissionPromptGroups,
    chatTailMessageId,
    sendPermissionResponse,
    sendUserQuestionResponse,
    markPromptAnswered,
    storeMessages,
    sendInput,
    streamStallTimeoutMs,
    allowMultiQuestionForm,
    activeSessionProvider,
    activeSessionCaps,
    setViewMode,
    stalledPromptIds,
    gatedQuestionIds,
    waitingQuestionIds,
    sessions,
  } = args

  return useCallback((msg: ChatViewMessage) => {
    // Tool-group synthetic row (#3747) — id is a group key, not a store id.
    if (msg.type === 'tool_group') {
      const payload = chatToolGroupPayloads.get(msg.id)
      if (!payload) return null
      // #4305 — keep the trailing group expanded so the Chat tab matches
      // Output-tab chronology when a turn ends on a tool run with no
      // follow-up summary.
      return (
        <ToolGroup
          messages={payload.messages}
          isActive={payload.isActive}
          isTail={msg.id === chatTailMessageId}
        />
      )
    }

    // #7365 — end-of-turn summary for permission prompts that expired
    // unanswered. Synthetic row (#7365, mirrors `tool_group`'s shape): id is
    // a turn-keyed row id, not a store id.
    if (msg.type === 'permission-expired-summary') {
      const summary = permissionExpiredSummaries.get(msg.id)
      if (!summary || summary.requestIds.length === 0) return null
      return (
        <PermissionExpiredSummary
          count={summary.count}
          tools={summary.tools}
          firstRequestId={summary.requestIds[0]!}
        />
      )
    }
    // #6894 — one counted line for a run of identical RESOLVED permission
    // prompts (synthetic row, payload lookup like `tool_group`). Members are
    // re-checked here: a pending prompt is never drawn as a record, so a payload
    // that has drifted from the store degrades to fewer lines, not a wrong one.
    if (msg.type === 'permission-group') {
      const ids = permissionPromptGroups?.get(msg.id)
      if (!ids) return null
      const members: ChatMessage[] = []
      for (const id of ids) {
        const m = storeMsgMap.get(id)
        if (m && resolvedPermissionOutcome(m)) members.push(m)
      }
      const first = members[0]
      if (!first) return null
      if (members.length === 1) return renderResolvedPermissionRecord(first, sessions)
      return (
        <PermissionRecordGroup
          groupId={msg.id}
          requestIds={members.map((m) => m.requestId!)}
          tool={first.tool || 'Unknown'}
          description={resolvedPermissionDescription(first)}
          outcome={resolvedPermissionOutcome(first)!}
          count={members.length}
          // The key includes the tool input, so every member has the same one.
          toolInput={first.toolInput}
          renderMembers={() => (
            <>
              {members.map((m) => (
                <Fragment key={m.id}>{renderResolvedPermissionRecord(m, sessions)}</Fragment>
              ))}
            </>
          )}
        />
      )
    }
    const storeMsg = storeMsgMap.get(msg.id)
    if (!storeMsg) return null

    // A permission prompt that has ENDED -- rebuilt from a replayed
    // `permission_outcome` (#8348) or answered while live (#6630) -- is a compact
    // record. Ahead of the live-prompt branch so a record can never be read as
    // one, and ahead of everything else because nothing below matches an answered
    // prompt: it used to fall through to the default assistant-styled row reading
    // "Bash: rm -rf build", text the assistant never said. Only a real decision
    // token qualifies as answered (`'(resolved)'` and the like are not one).
    {
      const record = renderResolvedPermissionRecord(storeMsg, sessions)
      if (record) return record
    }

    // Permission prompt
    if (storeMsg.requestId && storeMsg.expiresAt && !storeMsg.answered) {
      // #3619 wall-clock site (kept on `Date.now()` intentionally).
      // `storeMsg.expiresAt` is computed at receipt as
      // `Date.now() + msg.remainingMs` in `message-handler.ts`, so this
      // subtraction is wall-clock-vs-wall-clock — both sides use the
      // same clock, no mixing. Switching this site to `performance.now()`
      // would subtract a process-local monotonic clock from a wall-clock
      // anchor and produce garbage. Wall-clock jumps after receipt do
      // change `Date.now()` and therefore affect each re-computation
      // here — that is correct behavior for a wall-clock anchor.
      // Whatever value falls out is what feeds `<PermissionPrompt>`'s
      // local countdown anchor as its initial `remainingMs` prop.
      const remainingMs = Math.max(0, storeMsg.expiresAt - Date.now())
      return (
        <PermissionPrompt
          requestId={storeMsg.requestId}
          tool={storeMsg.tool || 'Unknown'}
          // #6626 — pass the RAW description, not the composed `"<tool>: <desc>"`
          // `content`; PermissionPrompt re-prepends `"<tool>: "` (double label otherwise).
          description={permissionPromptDescription(storeMsg.content, storeMsg.tool)}
          remainingMs={remainingMs}
          onRespond={(reqId, decision, editedInput, reason) => sendPermissionResponse(reqId, decision, editedInput, reason)}
          sessionLabel={buildSessionLabel(storeMsg.originSessionId, sessions)}
          // #7939 — already-broadcast tool input (no extra pull); currently
          // read only for an mcp_spawn prompt's `mcpServer.source`.
          toolInput={storeMsg.toolInput}
          // #7974 — the permission floor's verdict (#7971).
          floored={storeMsg.floored}
        />
      )
    }

    // Question prompt (options or free-text fallback)
    if (storeMsg.type === 'prompt' && storeMsg.options && !storeMsg.requestId) {
      // #4615 — suppress unanswered prompts that have been invalidated by
      // a subsequent ASK_USER_QUESTION_STALL. The chip rendered for the
      // stall error carries the retry affordance; leaving the interactive
      // prompt visible would let the user submit answers into a dead
      // _pendingUserAnswer slot. Already-answered prompts still render
      // (their answer summary is part of chat history).
      if (stalledPromptIds.has(storeMsg.id)) return null
      return (
        <QuestionPrompt
          question={storeMsg.content}
          options={storeMsg.options}
          questions={storeMsg.questions}
          answered={storeMsg.answered}
          // #4735 / #4731 — SDK / BYOK / Codex / Gemini sessions get the
          // interactive MultiQuestionForm; TUI / CLI sessions keep the
          // #4666 deferred notice (their permission-hook still denies
          // multi-question forms per #4648). Derivation lives at
          // `allowMultiQuestionForm` above so the flag flips correctly
          // on session-switch without a full re-render of every prompt.
          allowMultiQuestion={allowMultiQuestionForm}
          // #5776 — render a SINGLE-question multiSelect as a checkbox form.
          // True wherever a structured multi-answer can be consumed: the
          // SDK-family providers AND claude-tui via the multi-select reinject
          // path. The plain CLI providers (claude-cli, docker-cli) are excluded
          // because their respondToQuestion takes only a single text answer
          // with no answersMap channel. #5795 — single source of truth in
          // @chroxy/store-core (keyed off the registered provider `type`).
          allowSingleMultiSelect={providerSupportsSingleMultiSelect(activeSessionProvider, activeSessionCaps)}
          // #4685 — gate the question content render on the matching
          // AskUserQuestion permission_request being resolved. Pre-fix
          // the user_question card rendered the moment the wire event
          // arrived (which the server emits in parallel with the
          // permission_request), leaking the model-supplied question
          // text + options before the user had a chance to click Allow.
          // `gatedQuestionIds` (store-core `deriveGatedQuestionIds`) pairs this
          // card with its OWN AskUserQuestion permission and holds it while
          // that one is pending or denied. An earlier denied or expired
          // permission no longer hides a later question. Already-answered
          // prompts skip the gate so post-answer history renders normally.
          pendingPermission={gatedQuestionIds.has(storeMsg.id)}
          awaitingPermission={waitingQuestionIds?.has(storeMsg.id) ?? false}
          onSelect={(answer) => {
            // #4604 Chunk B / #4735 — answer is `string` for
            // single-question / free-text paths and
            // `Record<string, string | string[]>` for multi-question
            // forms (multi-select values are native arrays on the
            // widened wire). sendUserQuestionResponse handles both
            // shapes; markPromptAnswered records a string summary on
            // the bubble so the post-answer collapse UI has something
            // readable to show.
            sendUserQuestionResponse(answer, storeMsg.toolUseId)
            markPromptAnswered(storeMsg.id, formatQuestionAnswerSummary(answer))
          }}
        />
      )
    }

    // Tool bubble
    if (storeMsg.type === 'tool_use' && storeMsg.toolUseId) {
      // #4313 — singleton activity runs (a single trailing tool_use)
      // bypass the ToolGroup path entirely: `chatToolGroupPayloads`
      // only collapses contiguous runs of 2+ messages (see above,
      // ~line 897). Pass the same `isTail` signal that ToolGroup uses
      // (#4309) so the Chat tab's last item matches Output-tab
      // chronology in the 1-tool case too. Without this, a turn
      // shaped `summary text -> 1 trailing tool` skipped the #4309
      // mitigation entirely and the trailing tool rendered collapsed
      // while Output still showed it inline.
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
          terminatedReason={storeMsg.toolResultTerminatedReason}
          resultIsError={storeMsg.toolResultIsError === true}
        />
      )
    }

    // #3188: auto-evaluator rewrite banner. The system message is pushed
    // by the dashboard's `evaluator_rewrite` handler and persisted in
    // the per-session localStorage cache (`sessionMessagesKey` in
    // packages/dashboard/src/store/persistence.ts). Reconnect/replay
    // re-renders the banner from that cached metadata — no need to
    // re-fire the transient wire event.
    if (storeMsg.type === 'system' && storeMsg.evaluator?.kind === 'rewrite') {
      return <EvaluatorRewriteBanner meta={storeMsg.evaluator} />
    }

    // #6768: distinct "Context compacted" marker for a parsed
    // compact_boundary SDK/CLI event (sdk-session.js / cli-session.js),
    // replacing the generic muted system bubble that used to show the
    // literal string `compact_boundary`.
    if (storeMsg.type === 'system' && storeMsg.compactMetadata) {
      return <CompactionMarker meta={storeMsg.compactMetadata} />
    }

    // #7326: the chip for a turn that was truncated, refused or stopped. Built
    // from the `result` frame by store-core's `appendTurnOutcomeMarker`; the
    // pipeline lets this one `system` row into the chat flow.
    if (storeMsg.type === 'system' && storeMsg.turnOutcome) {
      return <TurnOutcomeMarker outcome={storeMsg.turnOutcome} timestamp={storeMsg.timestamp} />
    }

    if (storeMsg.type === 'system' && storeMsg.missingWorkspace) {
      return <MissingWorkspaceNotice text={storeMsg.content} />
    }

    // #9541: the notes around a taken-over conversation's earlier turns.
    if (storeMsg.type === 'system' && storeMsg.earlierHistory) {
      return <EarlierHistoryNote text={storeMsg.content} />
    }

    // #6845: honesty marker for a server-controlled MCP-prompt expansion
    // (byok-session.js). Surfaces the actual text the MCP server's `prompts/get`
    // injected as the user turn — with explicit provenance — so the transcript
    // is honest about what the model received instead of only the raw
    // `/mcp__…` command the user typed.
    if (storeMsg.type === 'system' && storeMsg.mcpPromptExpansion) {
      return <McpPromptExpansionMarker meta={storeMsg.mcpPromptExpansion} />
    }

    // #4476: distinct chip for stream-stall errors (server PR #4475 emits
    // `error{code: 'stream_stall'}` after the configured inactivity window).
    // Generic red bubble reads as "broken"; this affordance signals
    // "recoverable, just retry" and offers a one-tap resend of the last
    // user message. Only render the retry button when the stall is the
    // most recent bubble (chatTailMessageId) — replayed historical stalls
    // surface the chip text + tooltip for diagnostics, but resending an
    // ancient user_input from a long-finished turn would be misleading.
    //
    // #4603: thread the active session's provider through so the chip
    // headline can carry a short label ("SDK · ...", "CLI · ...") for
    // one-glance triage, and hand the View-logs affordance a closure
    // that switches the view to the System pane (where session-level
    // context lives). The View-logs button is only shown on the tail
    // entry — replaying historical stalls shouldn't offer to jump the
    // operator out of the chat for an old event.
    if (storeMsg.type === 'error' && storeMsg.code === 'stream_stall') {
      const isTail = msg.id === chatTailMessageId
      const lastUserInput = isTail
        ? lastSentUserInput(storeMessages)
        : undefined
      return (
        <StreamStallChip
          errorText={storeMsg.content}
          onRetry={lastUserInput ? () => sendInput(lastUserInput.content) : undefined}
          // #8223: prefer the window the server says actually fired (claude-tui's
          // first-output watchdog is 90s; auth_ok advertises the 5-minute mid-turn
          // one). Falls back to the connection-wide value for older servers and
          // for providers that don't tag their stalls.
          timeoutMs={storeMsg.timeoutMs ?? streamStallTimeoutMs ?? undefined}
          provider={activeSessionProvider ?? undefined}
          onViewLogs={isTail ? () => setViewMode('system') : undefined}
          retrySafe={storeMsg.retrySafe}
        />
      )
    }

    // #4615 / #5793: dedicated chip for retryable AskUserQuestion teardown
    // errors. The server emits ASK_USER_QUESTION_STALL (PR #4614) plus five
    // MULTISELECT/MULTI_QUESTION codes (see `isRetryableAskUserQuestionError`)
    // when the Claude TUI never acknowledges an AskUserQuestion answer or
    // denies a multi-select / multi-question form — all carry "Tap Retry" in
    // their copy. Generic red toast reads as "broken"; this affordance
    // signals "recoverable, just retry your original request" and offers a
    // one-tap resend of the last user message. Mirrors the StreamStallChip
    // pattern (#4476): retry only on tail entries so replayed historical
    // stalls show the chip + tooltip for diagnostics but don't offer a
    // misleading resend button.
    if (storeMsg.type === 'error' && isRetryableAskUserQuestionError(storeMsg.code)) {
      const isTail = msg.id === chatTailMessageId
      const lastUserInput = isTail
        ? lastSentUserInput(storeMessages)
        : undefined
      return (
        <AskUserQuestionStallChip
          errorText={storeMsg.content}
          onRetry={lastUserInput ? () => sendInput(lastUserInput.content) : undefined}
        />
      )
    }

    // #4947 / #5006: dedicated chip for the two resume-failure error codes:
    //   - `error{code: 'resume_unknown'}` (server PR #4944) — RECOVERABLE.
    //     CliSession has ALREADY auto-fallen-back to a fresh conversation
    //     by the time this lands; chip renders the polite "starting fresh"
    //     copy.
    //   - `error{code: 'resume_unknown_exhausted'}` (server PR #5004) —
    //     TERMINAL. The post-fallback retry ALSO failed; the server has
    //     stopped auto-respawning and the chip renders the "auto-recovery
    //     exhausted, start a fresh session manually" copy + assertive
    //     `role="alert"` so AT users get the urgency signal.
    // Both variants surface `attemptedResumeId` as subtext for operator
    // correlation against `~/.chroxy/session-state.json.resumeConversationId`.
    // Distinct from the stream_stall / ASK_USER_QUESTION_STALL chips
    // because no retry affordance is needed (recoverable: fresh conversation
    // already running; exhausted: user must start a new session manually).
    if (
      storeMsg.type === 'error' &&
      (storeMsg.code === 'resume_unknown' || storeMsg.code === 'resume_unknown_exhausted')
    ) {
      return (
        <ResumeUnknownChip
          variant={storeMsg.code === 'resume_unknown_exhausted' ? 'exhausted' : 'recoverable'}
          errorText={storeMsg.content}
          attemptedResumeId={storeMsg.attemptedResumeId}
        />
      )
    }

    // #8223: the claude CLI on the host is logged out or its login expired
    // (claude-tui, claude-sdk). No Retry — resending cannot help until someone
    // signs in on the host — so the chip shows the registry headline, the
    // server's message, and the command that fixes it.
    if (storeMsg.type === 'error' && storeMsg.code === 'AUTH_REQUIRED') {
      return <AuthRequiredChip errorText={storeMsg.content} authCause={storeMsg.authCause} />
    }

    // Default rendering
    return null
  }, [storeMsgMap, chatToolGroupPayloads, permissionExpiredSummaries, permissionPromptGroups, chatTailMessageId, sendPermissionResponse, sendUserQuestionResponse, markPromptAnswered, storeMessages, sendInput, streamStallTimeoutMs, allowMultiQuestionForm, activeSessionProvider, activeSessionCaps, setViewMode, stalledPromptIds, gatedQuestionIds, waitingQuestionIds, sessions])
}
