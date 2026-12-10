/**
 * PermissionPrompt — tool permission request with countdown timer.
 *
 * Ports addPermissionPrompt() from dashboard-app.js (lines 685-753).
 * Countdown, urgent styling at <=30s, expired state, allow/deny buttons.
 *
 * #2833: the resolved decision is read from the dashboard store
 * (`resolvedPermissions[requestId]`) so tab switches that unmount/remount
 * the component preserve the answered state instead of re-rendering as
 * an unanswered prompt.
 *
 * #2834: adds a third "Allow for Session" button for rule-eligible tools
 * (Read, Write, Edit, NotebookEdit, Glob, Grep) that mirrors the mobile
 * app's pattern — sends wire decision 'allow' plus a follow-up
 * set_permission_rules message (handled in sendPermissionResponse).
 *
 * #2852: guards Allow / Deny / Allow for Session and the keyboard shortcuts
 * behind a local `submitting` flag so double-click and key-repeat cannot
 * fire onRespond twice before the store's answered state catches up.
 *
 * #7466 — SECOND SURFACE. The cross-session notification banner
 * (NotificationBanners.tsx) offers Allow/Deny for the same requests and must
 * honour the same three gates: answered, expiry, and `connected`. It cannot
 * share this component's code — the countdown below is anchored to a monotonic
 * `performance.now()` taken at THIS prompt's mount (#3619), and a banner has no
 * mount lifetime to anchor one to, so it answers from store state
 * (`isLivePermissionPrompt` over the prompt ChatMessage) instead. Same three
 * gates, two vantage points. Changing `respond()`'s bail conditions or
 * `showButtons` here means changing `permissionNotificationStatus` there; the
 * banner had NONE of the three until #7466 and shipped a live Allow for an
 * already-expired request for the rest of its five minutes.
 */
import { useState, useEffect, useRef, useCallback } from 'react'
import { useConnectionStore, isRuleEligibleTool, isRuleEligibleProvider, isDenyReasonHonoredProvider, DENY_REASON_MAX_LENGTH } from '../store/connection'
import type { PermissionDecision } from '../store/types'
import { isMacPlatform } from '../utils/platform'
import { PreWriteDiffReview, isReviewableTool } from './PreWriteDiffReview'
import { PermissionCommandEdit, isEditableCommandTool } from './PermissionCommandEdit'
import { ASK_USER_QUESTION_TOOL, AskUserQuestionPermissionBody, askUserQuestionSummary } from './AskUserQuestionPermissionBody'
import { PermissionOutcomeRecord, permissionDecisionLabel } from './PermissionOutcomeRecord'
import { stripExpiredNote } from '../utils/stripExpiredNote'
import type { PermissionEditedInput } from '@chroxy/store-core'

// #7939: which of the three MCP config scopes a spawn-trust server came from
// (mirrors MCP_SERVER_SOURCE in packages/server/src/byok-mcp-config.js and
// the wire-side McpServerSourceSchema in packages/protocol). Human-readable
// labels live here, client-side — the wire only carries the closed enum
// value, never display text, so a future re-wording doesn't need a server
// deploy. The `project-mcp-json` label is worded to be unmissable: that
// scope is `<cwd>/.mcp.json`, checked into a cloned repository, so it is the
// one value this prompt must flag most visibly.
const MCP_SOURCE_LABELS: Record<string, string> = {
  local: 'Your local Claude config for this project',
  'project-mcp-json': "From this repository's .mcp.json",
  user: 'Your user-wide Claude config',
}

// #7974: tooltip + accessible name for the protected-path badge (title alone is invisible to touch and keyboard users).
const FLOORED_EXPLANATION =
  'This request touches a protected path (repo hooks, agent settings or a secret file), so it always needs a human decision.'

const NO_REASON_TOOLS = new Set([ASK_USER_QUESTION_TOOL, 'mcp_spawn', 'dev_preview'])

export interface PermissionPromptProps {
  requestId: string
  tool: string
  description: string
  remainingMs: number
  /**
   * #6543 (feature B): `editedInput` carries the operator's per-hunk narrowing /
   * edited Bash command for an approve (omitted for a plain Allow / a Deny). The
   * server whitelists which fields it merges.
   * #6773: `reason` carries the operator's free-text deny note (only on a Deny) —
   * the server feeds it back to the agent as the denial message.
   */
  onRespond: (requestId: string, decision: PermissionDecision, editedInput?: PermissionEditedInput | null, reason?: string) => void
  /**
   * #5667 — human label for the session that asked (e.g. "ltl · CLI"),
   * derived by the renderer from the message's `originSessionId`. Rendered as
   * a badge so an operator running multiple agents can tell which one is
   * requesting before approving. Omitted when only one session exists (no
   * ambiguity to disambiguate).
   */
  sessionLabel?: string
  /**
   * #7939 — the raw (already broadcast-redacted) tool input, currently read
   * ONLY for `tool === 'mcp_spawn'` (`input.mcpServer.source`) to show which
   * config scope a spawn-trust request came from. Optional and otherwise
   * unused: every other tool's detail still renders from `description` alone
   * (the #6543/#6773 pre-write review pulls its OWN full input separately —
   * this is the already-broadcast, possibly-truncated `toolInput` the store
   * already has on the message, not a second network round trip).
   */
  toolInput?: Record<string, unknown>
  /**
   * #7974 — the permission floor's verdict (#7971): `true` when the protected-path
   * / secret-read floor forced this prompt to a human. Shows a "Protected path"
   * marker for `true` only; `false` and absent (a server older than the field)
   * render nothing.
   */
  floored?: boolean
}

function formatCountdown(ms: number): string {
  const totalSecs = Math.floor(ms / 1000)
  const mins = Math.floor(totalSecs / 60)
  const secs = totalSecs % 60
  return `${mins}:${secs < 10 ? '0' : ''}${secs}`
}

export function PermissionPrompt({ requestId, tool, description, remainingMs, onRespond, sessionLabel, toolInput, floored }: PermissionPromptProps) {
  const [remaining, setRemaining] = useState(remainingMs)
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null)
  // #3619: anchor on monotonic `performance.now()` so an NTP sync /
  // manual wall-clock change doesn't make the countdown snap or drift.
  // `remainingMs` is a delta computed by the parent against a local
  // wall-clock receipt-time anchor (the dashboard store sets
  // `expiresAt = Date.now() + msg.remainingMs` in message-handler.ts on
  // `permission_request` arrival — see #3619 for the receipt-time
  // boundary). Only the in-component countdown needs the monotonic
  // clock; the receipt-time anchor stays on `Date.now()`.
  const expiresAtRef = useRef(performance.now() + remainingMs)
  // #2852: guard against double-click / key-repeat races. The store-backed
  // `answered` flag only flips after sendPermissionResponse -> markPermissionResolved
  // completes a React render cycle, so rapid clicks or held-Enter can fire
  // onRespond twice before the store state updates. Synchronous ref flips
  // immediately on the first click and blocks subsequent invocations.
  const submittingRef = useRef(false)
  const [submitting, setSubmitting] = useState(false)

  // Read the answered state from the store (#2833). Falls back to null when
  // no resolution is recorded yet. Selecting by requestId keeps this a
  // primitive subscription — useShallow / stable refs not needed.
  const answered = useConnectionStore((s) => s.resolvedPermissions?.[requestId] ?? null)

  // #5699 — only allow answering while connected. The store's
  // sendPermissionResponse refuses to send (or optimistically resolve) a
  // permission answer when the socket is down, because the server expires the
  // request on disconnect and a queued answer is silently lost. Disable the
  // buttons so the operator gets visible feedback instead of a dead click.
  const connected = useConnectionStore((s) => s.connectionPhase === 'connected')

  // #3072: gate the "Allow for Session" affordance on whether the active
  // session's provider supports session-scoped permission rules. Without
  // this, the button shows for every prompt and clicking on a non-supporting
  // provider (codex, gemini, claude-cli) hits a server "not supported" error.
  const activeProvider = useConnectionStore((s) => {
    const id = s.activeSessionId
    if (!id) return null
    const session = s.sessions.find((sess) => sess.sessionId === id)
    return session?.provider ?? null
  })
  const availableProviders = useConnectionStore((s) => s.availableProviders)
  const providerSupportsRules = isRuleEligibleProvider(activeProvider, availableProviders)

  // #6888 — the free-text deny-reason textarea's "(sent with Deny)" hint only
  // holds true on providers whose respondToPermission path actually forwards
  // the reason to the agent (SDK/BYOK). codex (message dropped in
  // _routeApproval, tracked by #6885) and legacy-CLI (no in-process
  // PermissionManager at all) silently discard it, so the honest fix is to
  // hide the affordance rather than promise a delivery that never happens.
  const denyReasonHonored = isDenyReasonHonoredProvider(activeProvider, availableProviders)

  // #7939 — for an MCP spawn-trust prompt, surface WHICH config scope the
  // server was resolved from (`input.mcpServer.source`) so an operator can
  // tell "my own config" from "a repository I just cloned" apart. Reads the
  // already-broadcast `toolInput` prop (no pull) — the field is a handful of
  // bytes, never truncated by the ~10K broadcast cap. An unrecognized/absent
  // source (older server, or a cfg that predates #7939) renders nothing,
  // same as any other optional field this component treats as absent.
  const mcpServerSource =
    tool === 'mcp_spawn' && toolInput && typeof toolInput.mcpServer === 'object' && toolInput.mcpServer !== null
      ? (toolInput.mcpServer as Record<string, unknown>).source
      : undefined
  const mcpSourceLabel = typeof mcpServerSource === 'string' ? MCP_SOURCE_LABELS[mcpServerSource] : undefined

  // #6543 (feature B): per-hunk pre-write review. Gated on the server's `ide`
  // capability (features.ide) + a reviewable tool (Write/Edit). When eligible we
  // PULL the full redacted tool input (the broadcast one is truncated), then
  // render a diff whose dropped hunks become `editedInput` on Approve.
  const ideEnabled = useConnectionStore((s) => Boolean(s.serverCapabilities?.ide))
  const requestPermissionInput = useConnectionStore((s) => s.requestPermissionInput)
  const pulledInput = useConnectionStore((s) => s.permissionInputs?.[requestId])
  const reviewEligible = ideEnabled && isReviewableTool(tool)
  // #6773 — Bash command edit reuses the same features.ide gate + full-input pull
  // as the Write/Edit review (the broadcast command is truncated to 200 chars).
  const commandEditEligible = ideEnabled && isEditableCommandTool(tool)
  const [editedInput, setEditedInput] = useState<PermissionEditedInput | null>(null)
  // #6773 — free-text deny reason (tool-agnostic, NOT ide-gated). Sent only on Deny.
  const [denyReason, setDenyReason] = useState('')

  // Pull the input once when a reviewable / command-edit prompt appears (before
  // it's answered) — both need the full untruncated (still redacted) tool input.
  useEffect(() => {
    if ((reviewEligible || commandEditEligible) && !answered && pulledInput === undefined) {
      requestPermissionInput(requestId)
    }
  }, [reviewEligible, commandEditEligible, answered, pulledInput, requestPermissionInput, requestId])

  useEffect(() => {
    if (intervalRef.current) clearInterval(intervalRef.current)
    setRemaining(remainingMs)

    // #2852: if the prompt is already resolved at mount (tab-switch remount
    // of an answered prompt), skip the 1s interval entirely — the countdown
    // won't render and the ticks would just cause wasted re-renders.
    if (remainingMs <= 0 || answered) {
      return
    }
    expiresAtRef.current = performance.now() + remainingMs

    intervalRef.current = setInterval(() => {
      const left = Math.max(0, expiresAtRef.current - performance.now())
      setRemaining(left)
      if (left <= 0 && intervalRef.current) {
        clearInterval(intervalRef.current)
      }
    }, 1000)

    return () => {
      if (intervalRef.current) clearInterval(intervalRef.current)
    }
  }, [remainingMs, answered])

  const respond = useCallback((decision: PermissionDecision) => {
    // #2852: submittingRef short-circuits duplicate invocations from
    // double-click or keyboard auto-repeat before React re-renders with the
    // store's answered state.
    // #5699: also bail when disconnected — this is the single choke point for
    // BOTH the buttons and the keyboard shortcuts (Cmd+Y / Cmd+Shift+Y / Escape).
    // sendPermissionResponse refuses to send/resolve while the socket is down, so
    // if we latched `submitting` here the prompt would wedge permanently
    // (`submitting` only resets when `answered` flips, which never happens). Bail
    // before the latch so the prompt stays actionable once reconnected.
    if (submittingRef.current || answered || remaining <= 0 || !connected) return
    submittingRef.current = true
    setSubmitting(true)
    // 'allowSession' / 'allowAlways' (#6771) are only meaningful when both the
    // tool is rule-eligible (#2834) AND the active provider supports session
    // rules (#3072). Either gate failing means the server would reject the rule;
    // silently coerce to a plain 'allow' so keyboard shortcut users on an
    // ineligible prompt still get an Allow-equivalent decision.
    const ruleOk = isRuleEligibleTool(tool) && providerSupportsRules
    const effective: PermissionDecision =
      (decision === 'allowSession' || decision === 'allowAlways') && !ruleOk ? 'allow' : decision
    if (intervalRef.current) clearInterval(intervalRef.current)
    // #6543: carry the per-hunk / command edits on an approve only (never on deny).
    // #6773: carry the free-text deny reason on a deny only (trimmed; the reason
    // arg is passed ONLY when non-blank so a plain deny keeps the 3-arg call shape
    // and the server falls back to its default 'User denied').
    const isDeny = effective === 'deny'
    const trimmedReason = denyReason.trim()
    if (isDeny && trimmedReason.length > 0) {
      onRespond(requestId, effective, null, trimmedReason)
    } else {
      onRespond(requestId, effective, isDeny ? null : editedInput)
    }
  }, [requestId, onRespond, answered, remaining, tool, providerSupportsRules, connected, editedInput, denyReason])

  // #6287 — the Cmd/Ctrl+Y, Cmd/Ctrl+Shift+Y and Escape keyboard shortcuts moved
  // to a SINGLE document-level listener (useChatKeyboard, wired in App.tsx) that
  // targets only the FIRST unanswered prompt in the active session. Each
  // PermissionPrompt previously registered its own keydown listener, so with
  // multiple live prompts (parallel SDK tool calls) one keystroke answered EVERY
  // mounted prompt at once — a security hazard. The buttons below still call
  // `respond` directly.

  const isExpired = remaining <= 0
  const isUrgent = remaining > 0 && remaining <= 30000
  const showButtons = !answered && !isExpired
  const showAllowSession = showButtons && isRuleEligibleTool(tool) && providerSupportsRules
  // #6771 — "Always allow (this project)" shares the same eligibility gate as
  // "Allow for Session" (rule-eligible tool + provider that supports rules).
  const showAllowAlways = showAllowSession
  // #8230 — why session approval is withheld on a live card, derived from the
  // SAME inputs as `showAllowSession` so the line shows exactly when the buttons
  // are live but the session options are not. Cards with their own bespoke body
  // (a question, MCP spawn-trust, dev_preview consent) get no line.
  const sessionApprovalReason: string | null =
    showButtons && !showAllowSession && !NO_REASON_TOOLS.has(tool)
      ? !isRuleEligibleTool(tool)
        ? tool === 'Bash'
          ? "Session-wide approval isn't offered for shell commands."
          : "Session-wide approval isn't offered for this tool."
        : "This provider doesn't support session-wide approval."
      : null
  // #7353: dismissal lives in the store (not component state) so it survives a
  // remount, and it COLLAPSES the card to a record instead of removing it.
  const dismissed = useConnectionStore((s) => Boolean(s.dismissedExpiredPermissions?.[requestId]))
  const dismissExpiredPermission = useConnectionStore((s) => s.dismissExpiredPermission)
  // Clicking Dismiss unmounts the focused button, which would drop focus to
  // <body>. Remember that THIS instance was dismissed by a click (a remount of an
  // already-dismissed prompt must not steal focus) and, once the record has
  // rendered, move focus to its tabIndex=-1 element so keyboard and
  // screen-reader position is kept.
  const focusRecordRef = useRef(false)
  const showsDroppedRecord = dismissed && isExpired && !answered
  useEffect(() => {
    if (showsDroppedRecord && focusRecordRef.current) {
      focusRecordRef.current = false
      document.getElementById(`perm-desc-${requestId}`)?.focus()
    }
  }, [showsDroppedRecord, requestId])

  // #2840: keyboard hint labels near the Allow / Allow-for-Session buttons
  // so the Cmd/Ctrl+Y and Cmd/Ctrl+Shift+Y shortcuts are discoverable.
  const isMac = isMacPlatform()
  const allowHint = isMac ? '\u2318Y' : 'Ctrl+Y'
  const allowSessionHint = isMac ? '\u2318\u21E7Y' : 'Ctrl+Shift+Y'

  // #7353: Dismiss clears the interactive affordance, never the history. The
  // expired card is the only place a dropped tool call is visible (no
  // notification fired, the audit log is in-memory), so it collapses to a
  // compact muted record — tool, description, outcome — with no controls.
  // It keeps the `perm-desc-<id>` anchor so the end-of-turn expired summary's
  // "Jump to prompt" link still lands on it.
  if (showsDroppedRecord) {
    // #8264: an AskUserQuestion's `description` is its tool input as truncated
    // JSON; the dropped record names the question instead.
    const droppedDescription = tool === ASK_USER_QUESTION_TOOL
      ? askUserQuestionSummary(toolInput)
      : stripExpiredNote(description) || 'Permission requested'
    // #8348: the same line a replayed `permission_outcome` renders, so the two
    // cannot drift.
    return <PermissionOutcomeRecord requestId={requestId} tool={tool} description={droppedDescription} outcome="expired" />
  }

  return (
    // #5731 (a11y): a permission request is a time-critical decision that
    // auto-DENIES on timeout, but the bare div announced nothing to a
    // screen-reader user reading the dashboard. Mark it as an assertive
    // alertdialog with an accessible name + description so it's spoken the moment
    // it appears (the OS-notification fallback only fires when the window is
    // unfocused, leaving the in-focus SR case uncovered).
    <div
      className={`permission-prompt${answered ? ' answered' : ''}`}
      data-testid="permission-prompt"
      role="alertdialog"
      aria-live="assertive"
      aria-label={`Permission request${sessionLabel ? ` from ${sessionLabel}` : ''}`}
      aria-describedby={`perm-desc-${requestId}`}
    >
      {sessionLabel && (
        <div className="perm-session" data-testid="perm-session" title={`Requested by ${sessionLabel}`}>
          {sessionLabel}
        </div>
      )}
      {floored === true && (
        <div
          className="perm-floored"
          data-testid="perm-floored"
          role="note"
          aria-label={FLOORED_EXPLANATION}
          title={FLOORED_EXPLANATION}
        >
          Protected path
        </div>
      )}
      {/* #7365 review (S1) — `tabIndex={-1}` makes this a valid focus target
          for `PermissionExpiredSummary`'s jump link: it is a plain `div`
          (not natively focusable), so without this `.focus()` silently
          no-ops for keyboard/screen-reader users — only the visual scroll
          would land, never the focus. `-1` keeps it out of normal Tab
          order (it's not a control), reachable only via `.focus()`. */}
      <div className="perm-desc" id={`perm-desc-${requestId}`} tabIndex={-1}>
        {tool === ASK_USER_QUESTION_TOOL ? (
          // #8264: the question itself, readable — never the tool input as JSON.
          <AskUserQuestionPermissionBody toolInput={toolInput} />
        ) : (
          <><span className="perm-tool">{tool}</span>: {stripExpiredNote(description) || 'Permission requested'}</>
        )}
      </div>

      {tool === 'dev_preview' && toolInput && (
        <div className="dev-preview-consent" data-testid="dev-preview-consent">
          <strong>Allow once for this connection</strong>
          <pre>{JSON.stringify(toolInput.target, null, 2)}</pre>
          <p>{String(toolInput.exposure || 'Public HTTP URL. No authentication added. No WebSockets or reconnect.')}</p>
        </div>
      )}

      {/* #7939: MCP spawn-trust prompts name which config scope the server
          came from. The repo-provided `.mcp.json` case gets the distinct
          `perm-mcp-source-repo` class (attacker-influenceable content —
          flagged, not just labeled the same as every other scope). */}
      {mcpSourceLabel && (
        <div className="perm-mcp-source" data-testid="perm-mcp-source">
          <span className="perm-mcp-source-label">Configured from:</span>{' '}
          <span
            className={mcpServerSource === 'project-mcp-json' ? 'perm-mcp-source-repo' : undefined}
            data-testid="perm-mcp-source-value"
          >
            {mcpSourceLabel}
          </span>
        </div>
      )}

      {/* #6543 (feature B): per-hunk pre-write review for a Write/Edit when
          features.ide is on. Renders once the pulled input lands; dropped hunks
          become `editedInput` sent on Approve. A refusal / not-yet-pulled state
          simply shows no review (the plain Allow/Deny still work). */}
      {reviewEligible && showButtons && pulledInput?.found && pulledInput.input && (
        <PreWriteDiffReview
          tool={tool}
          input={pulledInput.input as Record<string, unknown>}
          onEditedInputChange={setEditedInput}
        />
      )}

      {/* #6773: editable Bash command before Approve (features.ide on). Renders
          once the full input lands; a genuine edit becomes `editedInput` on
          Approve. A refusal / not-yet-pulled state simply shows no editor. */}
      {commandEditEligible && showButtons && pulledInput?.found && pulledInput.input && (
        <PermissionCommandEdit
          input={pulledInput.input as Record<string, unknown>}
          onEditedInputChange={setEditedInput}
        />
      )}

      {/* #8229: once expired, the expiry is stated ONCE, by `perm-expired-info`
          below -- no "Timed out" countdown label and no appended "(Expired ...)"
          note beside it. */}
      {!answered && !isExpired && (
        <div
          className={`perm-countdown${isUrgent ? ' urgent' : ''}`}
          data-testid="perm-countdown"
          // #5731 (a11y): the countdown ticks every second INSIDE the assertive
          // alertdialog container. Without muting it, the live region would
          // re-announce the changing time every second (worse than silence — the
          // #4873 reconnect-storm spam class). aria-live="off" excludes the tick
          // from announcements while the container still announces the request
          // ONCE on appearance. The visual urgent styling is unaffected.
          aria-live="off"
          // #8230: say what the number is and what happens at zero, instead of a bare
          // "1:59". Worded as what the dashboard observes (the request expires and
          // can no longer be approved), not the per-provider outcome.
          aria-label={`Expires in ${formatCountdown(remaining)}; at zero this request can no longer be approved`}
          role="timer"
        >
          <span className="perm-countdown-label">Expires in </span>
          {formatCountdown(remaining)}
        </div>
      )}

      {showButtons && (
        <>
          {/* #6773/#6888: optional free-text deny reason (tool-agnostic). When
              the operator types here and clicks Deny, the note is fed back to
              the agent as the denial message so it can adjust without a fresh
              turn (desktop-app "tell Claude what to do differently" parity).
              Ignored on Allow. Gated on denyReasonHonored (#6888) — only
              rendered when the active provider's respondToPermission path
              actually forwards the reason (SDK/BYOK); hidden entirely on
              codex / legacy-CLI / other providers that silently drop it, so
              the affordance never overpromises delivery. */}
          {denyReasonHonored && (
            <textarea
              className="perm-deny-reason"
              data-testid="perm-deny-reason"
              value={denyReason}
              rows={2}
              maxLength={DENY_REASON_MAX_LENGTH}
              placeholder="Optional note, sent with Deny"
              aria-label="Deny reason (optional)"
              onChange={(e) => setDenyReason(e.target.value)}
              disabled={submitting || !connected}
            />
          )}
          <div className="perm-buttons">
            <button
              className="btn-allow"
              onClick={() => respond('allow')}
              type="button"
              aria-label={`Allow ${tool}`}
              title={`Allow (${allowHint})`}
              disabled={submitting || !connected}
            >
              Allow
            </button>
            {showAllowSession && (
              <button
                className="btn-allow-session"
                onClick={() => respond('allowSession')}
                type="button"
                aria-label={`Allow ${tool} for this session`}
                data-testid="btn-allow-session"
                title={`Allow for Session (${allowSessionHint})`}
                disabled={submitting || !connected}
              >
                Allow for Session
              </button>
            )}
            {showAllowAlways && (
              <button
                className="btn-allow-always"
                onClick={() => respond('allowAlways')}
                type="button"
                aria-label={`Always allow ${tool} for this project`}
                data-testid="btn-allow-always"
                title="Always allow this tool for this project (persists across restarts)"
                disabled={submitting || !connected}
              >
                Always allow
              </button>
            )}
            <button
              className="btn-deny"
              onClick={() => respond('deny')}
              type="button"
              aria-label={`Deny ${tool}`}
              disabled={submitting || !connected}
            >
              Deny
            </button>
          </div>
          {sessionApprovalReason && (
            // #8230 — session / always-allow approval is withheld on this live
            // card (same condition `showAllowSession` uses), so say why rather
            // than leave it looking inconsistent with Write/Edit.
            <div className="perm-no-session-reason" data-testid="perm-no-session-reason">
              {sessionApprovalReason}
            </div>
          )}
          {!connected && (
            // #5699 — explain why the buttons are disabled so a disconnected tap
            // isn't a silent no-op. The prompt stays actionable once reconnected.
            <div className="perm-disconnected-hint" data-testid="perm-disconnected-hint" role="status">
              Disconnected — reconnect to answer.
            </div>
          )}
          <div className="perm-shortcut-hints" data-testid="perm-shortcut-hints" aria-hidden="true">
            <span className="perm-shortcut">
              <kbd className="perm-kbd">{allowHint}</kbd>
              <span className="perm-shortcut-label">allow</span>
            </span>
            {showAllowSession && (
              <span className="perm-shortcut">
                <kbd className="perm-kbd">{allowSessionHint}</kbd>
                <span className="perm-shortcut-label">session</span>
              </span>
            )}
          </div>
        </>
      )}

      {isExpired && !answered && (
        <div className="perm-expired-info" data-testid="perm-expired-info">
          <span className="perm-expired-msg">Permission expired — this request was not approved</span>
          <button className="btn-dismiss" onClick={() => { focusRecordRef.current = true; dismissExpiredPermission(requestId) }} type="button" aria-label="Dismiss expired permission">
            Dismiss
          </button>
        </div>
      )}

      {answered && (
        <div className="perm-answer" data-testid="perm-answer">
          {permissionDecisionLabel(answered)}
        </div>
      )}
    </div>
  )
}
