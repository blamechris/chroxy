/**
 * Per-session signals: focus/inactivity, multi-question, MCP servers, plan mode, cumulative usage, session list/restore/persist/stopped, provider list, auth bootstrap, tunnel url, skills list + skill-trust handshake.
 *
 * Domain slice of the server→client schema surface; re-exported verbatim by
 * ../server.ts (barrel). Split per #6201 Tier-3.
 */
import { z } from 'zod';
import { DeclaredStatusSchema, DecisionActivityStateSchema } from "../declared-status.js";
export const ServerSessionStatusSchema = z.object({
    type: z.literal('session_status'),
    sessionId: z.string(),
    declaredStatus: DeclaredStatusSchema,
});
import { MAX_SANE_DURATION_MS } from "./connection.js";
import { ServerPendingBackgroundShellSchema } from "./stream.js";
import { McpConfigScopeSchema } from "../client.js";
// #6901: single-source the Codex sandbox enum so the `codexSandbox` field below
// stays in lockstep with the create-time `create_session` control (client.ts)
// and the server's `resolveCodexSandbox` — same list, one place.
import { CODEX_SANDBOX_MODES } from "../../codex.js";
import { AgentConnectionSchema } from "../../agent-connection.js";
export const ServerClientFocusChangedSchema = z.object({
    type: z.literal('client_focus_changed'),
    clientId: z.string(),
    sessionId: z.string(),
    timestamp: z.number(),
});
// #3899: soft inactivity warning. Replaces the pre-#3899 kill-on-timeout
// behaviour with a check-in flow — the server fires this event after
// `resultTimeoutMs` of silence (default 30 min), the client renders a
// transient chip with a one-click `prefab` follow-up message ("Status
// update?"). The session stays alive (busy state preserved, pending
// permissions left pending). If silence continues past `hardTimeoutMs`
// (default 2h) with no user check-in, the existing kill path still fires
// — that's the absolute backstop for genuinely stuck sessions.
//
// `idleMs` is the elapsed silence at the moment the soft timer fired —
// equals `resultTimeoutMs` on the first warning but may differ on later
// firings if the server has been adjusted at runtime.
export const ServerInactivityWarningSchema = z.object({
    type: z.literal('inactivity_warning'),
    messageId: z.string(),
    // `idleMs` matches the duration-field discipline in this file: integer,
    // positive (zero is meaningless for an elapsed-silence value), finite,
    // bounded by MAX_SANE_DURATION_MS (24h). The soft window defaults to
    // 30 min and is operator-configurable down to 30s, so positive is the
    // correct floor — never zero, never negative, never NaN/Infinity.
    idleMs: z.number().int().positive().finite().max(MAX_SANE_DURATION_MS),
    prefab: z.string(),
});
// #4653: chroxy-side intervention surfaced to the user. Currently only the
// multi-question AskUserQuestion deny shipped in #4648 fires this event.
// The dashboard / mobile app append a SessionIntervention entry to the
// targeted session's interventions ring and render a FooterBar counter
// chip + (first-time only) inline system ChatMessage so users can tell
// chroxy intervened — without this surface the deny is invisible.
//
// `reason` is a discriminator that lets future intervention kinds land
// without a wire version bump (sibling-deny from #4668 would extend the
// enum here). `questionCount >= 2` because the permission-hook only
// denies multi-question forms — single-question is the happy path.
export const ServerMultiQuestionInterventionSchema = z.object({
    type: z.literal('multi_question_intervention'),
    // Stable id of the tool_use the hook denied. Dashboard dedups by this
    // so a stuck model re-emitting the same payload doesn't inflate the
    // counter falsely (the #4666 / #4668 failure mode).
    toolUseId: z.string(),
    // Question count from the denied AskUserQuestion form. Hook only fires
    // for length > 1, so the floor is 2 — defence-in-depth against a server
    // bug that would otherwise inject a "0 questions" entry into the UI.
    questionCount: z.number().int().min(2).finite(),
    reason: z.literal('multi_question'),
    // Server wall-clock when the deny happened. Allowed to be 0 (epoch) so
    // a clock-skewed dev environment doesn't bounce the event off the wire,
    // but typical values are 1.7e12+ (post-2023). The client renders relative
    // ("3s ago") from this.
    timestamp: z.number().int().min(0).finite(),
});
export const ServerMcpServersSchema = z.object({
    type: z.literal('mcp_servers'),
    // #6847: stamped by the event-normalizer on the multi-session path (live
    // emits + toggle re-emits) and by ws-history's snapshot-on-subscribe replay,
    // so a client subscribed to several sessions routes the list to the RIGHT
    // one instead of falling back to its active session. Omitted on the
    // legacy-cli path (single implicit session). Optional here — a validating
    // client must not have it stripped.
    sessionId: z.string().optional(),
    // #8561: present ONLY on the copy of the list sent to the one client whose
    // `remove_mcp_server` request succeeded. That copy is the request's
    // acknowledgement — a successful remove can leave the name in the list (the
    // in-effect definition was removed and a shadowed one took over), so absence
    // from the list cannot be the ack. Absent on ordinary broadcasts and on
    // snapshot-on-subscribe replays.
    requestId: z.string().max(128).optional(),
    // Requester-only caveat on a removal that succeeded: it may not survive a
    // crash, or the definition left on disk could not be attached.
    warning: z.string().optional(),
    servers: z.array(z.object({
        name: z.string(),
        status: z.string(),
        // #6824: per-server enable/disable. `enabled` is the toggle's on/off
        // state (false = the operator parked this server; distinct from a live
        // 'dead' status the operator never touched). `canToggle` gates whether a
        // client renders the toggle at all — only the BYOK lane (which runs an
        // in-daemon MCP fleet) sets it true; sdk/cli/tui emit a read-only list.
        // Both optional so pre-#6824 emitters (and other providers) round-trip.
        enabled: z.boolean().optional(),
        canToggle: z.boolean().optional(),
        // #6822: when a remote MCP server answered a connect with 401, the daemon
        // surfaces the browser authorization URL here alongside `status:
        // 'oauth-required'`. The client opens it (new-tab / Linking.openURL) and,
        // for a remote/tunneled daemon whose loopback callback the browser can't
        // reach, submits the pasted code back via `submit_mcp_auth_code`. Carries
        // ONLY the public authorization URL — never a token/verifier/secret.
        // Optional (present only on the oauth-required entry).
        authUrl: z.string().optional(),
        // #7028: the config scope this server is defined in, in the SAME vocabulary
        // `remove_mcp_server` / `add_mcp_server` take ('user' = root `mcpServers`,
        // 'project' = `projects[<cwd>].mcpServers`), so a client can hand it
        // straight back — removal is scope-exact (a wrong scope reports
        // MCP_SERVER_NOT_FOUND). Optional and ABSENT, never guessed, whenever it is
        // not known or not removable: a server reported by a provider runtime with
        // no config origin, or one defined only in `<cwd>/.mcp.json` (not a
        // writable scope). When a name is defined in more than one scope this is
        // the scope of the definition in effect (the highest-precedence one — the
        // one that actually runs); a shadowed same-name definition in another scope
        // is not reported. Also lets a pre-#7028 emitter round-trip.
        scope: McpConfigScopeSchema.optional(),
    })),
});
/**
 * Whether a session folder's project settings (`.mcp.json`, `.claude/settings.json`,
 * project `CLAUDE.md`, skills, agents, commands) are loaded. Nothing loads without
 * an owner decision: `trusted` means direct approval or a verified linked copy
 * of the main checkout's reviewed configuration. `summary` (display only;
 * environment values are never included) says what would run: its
 * `hasCommandBearingFiles` is false for a folder with nothing command-bearing, and
 * `untrustable` is true when the folder could not be reviewed completely (it cannot
 * be trusted). `digest` identifies the reviewed snapshot and is sent back by
 * `trust_folder`; these and all copy paths/review details are removed for a session-bound client. `appliesFrom` says when
 * a change reaches the running session: `next_turn` (claude-sdk), `restart`
 * (claude-cli, claude-tui and their docker variants) or `n/a` (a provider that does
 * not run claude).
 */
export const FolderTrustSummarySchema = z.object({
    files: z.array(z.object({ path: z.string(), linkTarget: z.string().optional() })),
    mcpServers: z.array(z.object({
        file: z.string(),
        name: z.string(),
        command: z.string().optional(),
        args: z.array(z.string()).optional(),
        url: z.string().optional(),
        type: z.string().optional(),
        envKeys: z.array(z.string()).optional(),
    })),
    hooks: z.array(z.object({ file: z.string(), event: z.string(), commands: z.array(z.string()) })),
    statusLine: z.array(z.object({ file: z.string(), command: z.string() })),
    enabledPlugins: z.array(z.object({ file: z.string(), plugin: z.string() })),
    counts: z.object({ agents: z.number(), skills: z.number(), commands: z.number() }),
    warnings: z.array(z.string()),
    hasCommandBearingFiles: z.boolean(),
    untrustable: z.boolean(),
});
const CopySummarySchema = z.object({
    counts: z.record(z.string(), z.number()),
    copyRefusals: z.array(z.object({ reason: z.string(), path: z.string().optional() })),
});
const CopyMismatchSchema = z.object({
    reason: z.enum(['main_untrusted', 'approval_stale', 'copy_differs', 'not_a_worktree', 'runs_commands', 'unverifiable', 'policy_old', 'denied', 'scan_error']),
    files: z.array(z.object({ ns: z.enum(['rel', 'anc', 'abs']), path: z.string(), change: z.enum(['changed', 'added', 'removed']) })).max(10),
    count: z.number().int().nonnegative(),
});
export const ServerFolderTrustStateSchema = z.object({
    type: z.literal('folder_trust_state'),
    via: z.enum(['direct', 'copy']).optional(),
    copyOf: z.string().optional(),
    copyMismatch: CopyMismatchSchema.optional(),
    // Copy review can be absent on failure while direct trust remains valid.
    copyDigest: z.string().optional(),
    copyPolicy: z.number().int().optional(),
    copySummary: CopySummarySchema.optional(),
    approvedAt: z.string().optional(),
    mainReview: z.object({
        path: z.string(), digest: z.string(), copyDigest: z.string(),
        summary: FolderTrustSummarySchema, copySummary: CopySummarySchema,
    }).optional(),
    sessionId: z.string(),
    status: z.enum(['trusted', 'untrusted']),
    summary: FolderTrustSummarySchema.optional(),
    digest: z.string().optional(),
    appliesFrom: z.enum(['next_turn', 'restart', 'n/a']),
    // claude-cli / claude-tui only: whether the RUNNING process was launched with project
    // settings loaded. It keeps them until it restarts, whatever the status is now.
    launchedWithProject: z.boolean().optional(),
});
/** Reply to `trust_folder` / `untrust_folder`. `error` is set when `ok` is false. */
export const ServerFolderTrustResultSchema = z.object({
    type: z.literal('folder_trust_result'),
    directWorktrees: z.array(z.string()).optional(),
    sessionId: z.string(),
    ok: z.boolean(),
    status: z.enum(['trusted', 'untrusted']),
    error: z.string().optional(),
    /** Set when the folder was trusted but a related follow-up step failed; trust itself was saved. */
    warning: z.string().optional(),
    requestId: z.string().optional(),
});
export const ServerPlanStartedSchema = z.object({
    type: z.literal('plan_started'),
});
export const ServerPlanReadySchema = z.object({
    type: z.literal('plan_ready'),
    allowedPrompts: z.array(z.any()).optional(),
});
// #4091: cumulative per-session token + cost totals. Emitted by
// _trackUsage on every priced result event; consumed by the dashboard
// sidebar cost badge (#4073) and mobile session-header badge (#4074).
//
// Token counts + turnsBilled are non-negative integers — they are
// monotonic counters that only grow on priced result events. costUsd
// is finite but intentionally kept unconstrained-sign: a refund /
// credit-adjustment turn (#4099) subtracts from the running total,
// and a session that received only refunds could legitimately end up
// with a negative cumulative.
//
// Declared up here (and not next to the other event-emit schemas
// further down the file) so it can be reused inline by
// `ServerSessionListEntrySchema` below — keeps the snapshot field and
// the event-emit shape in lockstep when either changes.
export const CumulativeUsageSchema = z.object({
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    cacheReadTokens: z.number().int().nonnegative(),
    cacheCreationTokens: z.number().int().nonnegative(),
    costUsd: z.number().finite(),
    // A superseded query may have incurred spend missing from this total.
    costApproximate: z.boolean().optional(),
    turnsBilled: z.number().int().nonnegative(),
});
/**
 * One entry in a `session_list` payload (and the equivalent shape returned
 * by `SessionManager.listSessions()` server-side).
 *
 * `passthrough()` so future field additions don't break older clients that
 * haven't bumped the schema yet — only the keys we care about for cross-
 * package validation are listed explicitly. New clients can rely on the
 * documented optional fields below; older clients see them as `undefined`
 * and fall back to their pre-existing defaults.
 *
 * Documented hydration fields:
 *   - `stdinForwardingDisabled` (#3540): latched stdin_disabled flag so
 *     reconnecting clients see the disabled state without waiting for a
 *     fresh `error` event.
 *   - `stdinDroppedBytes` / `stdinDroppedCount` (#3573): cumulative
 *     `stdin_dropped` byte / drop counters maintained for the session
 *     lifetime by SdkSession. Lets a dashboard / mobile client connecting
 *     after one or more drops happened paint the "X bytes lost over N
 *     drops" indicator immediately, instead of waiting for the next drop
 *     to fire the runtime `stdin_dropped_totals` event. Non-SDK providers
 *     (CliSession, Codex, Gemini) round-trip as `0`.
 */
export const ServerSessionListEntrySchema = z.object({
    declaredStatus: DeclaredStatusSchema.optional(),
    decisionActivity: DecisionActivityStateSchema.optional(),
    sessionId: z.string(),
    name: z.string(),
    // cwd is conventionally always set by the server, but the schema accepts
    // it as optional so test fixtures and minimal mock managers (which omit
    // it for brevity) still validate. Real session_list payloads always carry
    // a string `cwd`.
    cwd: z.string().optional(),
    model: z.string().nullable().optional(),
    permissionMode: z.string().optional(),
    // #8872: the provider's async start() has not settled, so the session is not
    // yet openable — and a restore whose start rejects is re-parked and leaves
    // the list. A list refresh follows when the start resolves. Optional because
    // older servers omit it; consumers treat `undefined` as `false`.
    starting: z.boolean().optional(),
    // #9808: the session's last turn ended with background subagents or shells
    // stopped (claude-sdk runs background work only within a turn), and no turn
    // has started since. A row whose declared status still reads `running` says
    // so instead of looking like work in progress. Optional: older servers omit
    // it, and it is omitted rather than sent as `false`.
    backgroundStopped: z.boolean().optional(),
    isBusy: z.boolean().optional(),
    // #8302: WHY the session is busy, beside the unchanged `isBusy`. `isBusy`
    // merges "the model is mid-turn" with "the model is idle but a background
    // shell is still tracked"; `busyReason` separates them so a client can say
    // "waiting on N background shell(s)" instead of "Working". `null` <=> not
    // busy; `'background-shells'` implies no turn is active and
    // `backgroundShellCount > 0`. Optional because pre-#8302 servers omit it —
    // consumers treat `undefined` as "unknown, fall back to isBusy". Nullable
    // (not just optional) because `null` is a real, positive "idle".
    busyReason: z.enum(['turn', 'background-shells']).nullable().optional(),
    // #8302: the background-shell tracker's size. NOT
    // `pendingBackgroundShells.length`: the advisory mtime sweep hides a quiesced
    // shell from that list while it still holds the session busy, which is the
    // exact case where this is > 0 and the list is `[]`.
    backgroundShellCount: z.number().int().nonnegative().optional(),
    createdAt: z.number().optional(),
    lastActivityAt: z.number().optional(),
    conversationId: z.string().nullable().optional(),
    provider: z.string().optional(),
    // #5630/#5629: per-session era-aware billing class (mirrors the provider
    // auth field) so the dashboard token view labels each session's cost row by
    // class. Optional — older servers omit it; the client falls back to deriving
    // it from `provider`.
    billingClass: z.enum(['api-key', 'subscription', 'programmatic-credit']).optional(),
    capabilities: z.record(z.string(), z.unknown()).optional(),
    worktree: z.boolean().optional(),
    repoCwd: z.string().nullable().optional(),
    isolation: z.string().optional(),
    promptEvaluator: z.boolean().optional(),
    // #3639: per-session skip-pattern source (or null when unset). The
    // dashboard can show / edit this; the server falls back to
    // `config.promptEvaluatorSkipPattern` when null.
    promptEvaluatorSkipPattern: z.union([z.string(), z.null()]).optional(),
    // #3805: per-session opt-in Chroxy context hint flag. Optional because
    // older servers (pre-#3805) omit the field; the dashboard treats
    // `undefined` as `false` (toggle off).
    chroxyContextHint: z.boolean().optional(),
    // #4660: per-session user-authored preamble (free text prepended to
    // the system prompt every turn). Optional because older servers
    // (pre-#4660) omit the field; the dashboard treats `undefined` as
    // empty string (no preamble injected).
    sessionPreamble: z.string().optional(),
    stdinForwardingDisabled: z.boolean().optional(),
    // #3573: cumulative stdin_dropped totals seeded into the handshake so a
    // late-joining client sees the running counter without waiting for the
    // next drop. SDK-backed sessions report real values; non-SDK providers
    // serialize as 0.
    stdinDroppedBytes: z.number().int().nonnegative().optional(),
    stdinDroppedCount: z.number().int().nonnegative().optional(),
    // #4091: per-session running token + cost totals included in the
    // session_list snapshot (#4072 / #4088). Optional because older
    // servers omit it entirely; consumers should treat `undefined` as
    // "no data yet" and an all-zero block as "session has had no priced
    // turns yet" (e.g. subscription-billed providers).
    //
    // Token counts + turnsBilled are non-negative integers; cumulative
    // costUsd is finite but intentionally allowed to be negative — a
    // refund / credit-adjustment turn (#4099) can subtract from the
    // running total, and a session that received only refunds could
    // legitimately end up with a negative cumulative.
    cumulativeUsage: CumulativeUsageSchema.optional(),
    // #4307: pending backgrounded shells. Empty array when no work is
    // pending — never `undefined` from a #4307-aware server (mirrors the
    // `cumulativeUsage` shape, which always carries a zero block once
    // present). Optional in the schema so pre-#4307 servers that omit
    // the field still parse; consumers should treat `undefined` as `[]`.
    pendingBackgroundShells: z.array(ServerPendingBackgroundShellSchema).optional(),
    // #6691 orchestration: when a session is an architect/worker of a delegation
    // run, these badge it so the client can link it to its run. Absent on all
    // non-orchestration sessions; populated by the engine via createSession
    // metadata (E-4).
    orchestrationRunId: z.string().nullable().optional(),
    orchestrationRole: z.string().nullable().optional(),
    // #6901: the active/resolved Codex sandbox mode for a running codex session
    // (`resolveCodexSandbox` on the exec + app-server paths — the env/default,
    // or the per-session create-time override from #6638/#6900). Present ONLY for
    // the codex provider; every other provider omits it. Display-only: Codex
    // applies the sandbox once at thread start, so changing it needs a NEW session
    // (see docs/design/codex-permission-model.md §5) — clients should render it
    // read-only. Older servers omit the field; treat `undefined` as "unknown".
    codexSandbox: z.enum(CODEX_SANDBOX_MODES).optional(),
    agentConnection: AgentConnectionSchema.optional(),
}).passthrough();
/** Startup-only summary for the unbound primary client. Recovery views own the records and actions. */
export const StartupRestoreReportSchema = z.object({
    id: z.string().regex(/^[0-9a-f]{32}$/),
    archivedInactive: z.number().int().nonnegative().safe(),
    failedRestore: z.number().int().nonnegative().safe(),
    unavailableDirectory: z.number().int().nonnegative().safe(),
}).strict().refine(report => (report.archivedInactive > 0 || report.failedRestore > 0) &&
    report.unavailableDirectory <= report.failedRestore);
export const ServerSessionListSchema = z.object({
    type: z.literal('session_list'),
    sessions: z.array(ServerSessionListEntrySchema),
    requestId: z.string().min(1).max(128).optional(),
    startupRestoreReport: StartupRestoreReportSchema.optional(),
});
/**
 * #7745 / #7835: provider runtime identity and instruction-customization seam.
 *
 * This is deliberately separate from `session_list`: the latter is durable
 * session metadata, while this frame describes the live provider adapter and
 * (when the runtime reports them) the binary serving this process. A reconnect,
 * tab switch, or late subscription gets a fresh frame from `sendSessionInfo`.
 *
 * Every vocabulary is finite and every collection/string is bounded. The
 * descriptor is display/compilation evidence, not an authorization claim:
 * `unknown` means the adapter cannot prove the behavior, and instruction
 * channels remain instructional unless `toolConstraints` says a runtime gate
 * exists.
 */
export const ProviderRuntimeCapabilityStateSchema = z.union([
    z.boolean(),
    z.literal('unknown'),
]);
const ProviderInstructionByteBudgetSchema = z.union([
    z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    z.enum(['unknown', 'unsupported']),
]);
export const ProviderCustomizationDescriptorSchema = z.object({
    nativeDiscovery: z.object({
        state: ProviderRuntimeCapabilityStateSchema,
        files: z.array(z.enum([
            'AGENTS.md',
            'AGENTS.override.md',
            'CLAUDE.md',
            'CLAUDE.local.md',
            'GEMINI.md',
            'provider-defined',
        ])).max(10),
        delivery: z.enum(['user-message', 'provider-context', 'none', 'unknown']),
        precedence: z.enum([
            'global-root-cwd',
            'global-project-subtree',
            'global-workspace-jit',
            'provider-defined',
            'none',
            'unknown',
        ]),
    }).strict(),
    chroxyChannels: z.array(z.object({
        channel: z.enum(['system-append', 'system-api', 'first-user-turn']),
        lifetime: z.enum(['each-turn', 'process-start', 'first-turn']),
        content: z.array(z.enum([
            'project-instructions',
            'session-preamble',
            'context-hint',
            'skills',
        ])).min(1).max(4),
    }).strict()).max(4),
    nativeSkills: ProviderRuntimeCapabilityStateSchema,
    runtimeToggles: ProviderRuntimeCapabilityStateSchema,
    toolConstraints: z.enum(['chroxy-runtime', 'provider-runtime', 'instructional', 'none', 'unknown']),
    policyDecisions: ProviderRuntimeCapabilityStateSchema,
    memoryProjection: z.enum(['provider-native', 'chroxy-history', 'none', 'unknown']),
    mcp: z.object({
        discovery: ProviderRuntimeCapabilityStateSchema,
        toolCalls: ProviderRuntimeCapabilityStateSchema,
    }).strict(),
    byteBudgets: z.object({
        nativeDocuments: ProviderInstructionByteBudgetSchema,
        chroxySkills: ProviderInstructionByteBudgetSchema,
        projectInstructions: ProviderInstructionByteBudgetSchema,
    }).strict(),
    egress: z.enum(['cloud', 'local', 'unknown']),
}).strict();
export const ProviderInstructionProjectionSchema = z.object({
    status: z.enum(['delivered', 'unknown', 'unsupported']),
    enforcement: z.literal('instructional'),
    compilerVersion: z.string().min(1).max(16).regex(/^[A-Za-z0-9._-]+$/),
    budgetBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    totalBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    sources: z.array(z.object({
        id: z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/),
        sha256: z.string().length(64).regex(/^[a-f0-9]{64}$/),
        bytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
        endByte: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    }).strict()).max(32),
    rules: z.array(z.object({
        id: z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/),
        sourceId: z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/),
        endByte: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    }).strict()).max(128),
    includedRequiredRuleIds: z.array(z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/)).max(128),
}).strict();
export const PROVIDER_BINARY_VERSION_MAX_LENGTH = 128;
export const PROVIDER_BINARY_PATH_MAX_LENGTH = 1024;
// #8909 — bounds for the per-session list of models the backend refused for the launched client.
export const PROVIDER_MODEL_ID_MAX_LENGTH = 128;
export const PROVIDER_REJECTED_MODELS_MAX = 64;
export const ServerProviderRuntimeInfoSchema = z.object({
    type: z.literal('provider_runtime_info'),
    sessionId: z.string().min(1).max(256),
    provider: z.string().min(1).max(128),
    binaryVersion: z.union([z.string().min(1).max(PROVIDER_BINARY_VERSION_MAX_LENGTH), z.literal('unknown')]),
    // #8609 — optional, so an older server's frame still validates: the executable
    // this session launched, and a newer bundled client it did not.
    binaryPath: z.string().min(1).max(PROVIDER_BINARY_PATH_MAX_LENGTH).optional(),
    newerBinary: z.object({
        path: z.string().min(1).max(PROVIDER_BINARY_PATH_MAX_LENGTH),
        version: z.string().min(1).max(PROVIDER_BINARY_VERSION_MAX_LENGTH),
    }).strict().optional(),
    // #8909 — optional: model ids the backend refused for the client+auth route this
    // session launched, so a picker can disable them. Per-session, not on the shared roster.
    rejectedModels: z.array(z.string().min(1).max(PROVIDER_MODEL_ID_MAX_LENGTH)).max(PROVIDER_REJECTED_MODELS_MAX).optional(),
    // Static adapter trait. Only drivers whose native process must finish
    // startup before accepting input set this; live admission is `inputReady` in
    // the session-scoped capability list below.
    inputRequiresReady: z.boolean().optional().default(false),
    capabilities: z.array(z.object({
        name: z.string().min(1).max(96).regex(/^[A-Za-z][A-Za-z0-9_-]*$/),
        state: ProviderRuntimeCapabilityStateSchema,
    }).strict()).max(64),
    customization: ProviderCustomizationDescriptorSchema,
    projectInstructions: ProviderInstructionProjectionSchema,
}).strict();
/**
 * Emitted when a session in the persisted state file could not be restored
 * at server startup (e.g. missing env var for a Codex/Gemini provider).
 *
 * History on disk is preserved (`originalHistoryPreserved: true`) so the user
 * can retry after fixing the underlying issue. Dashboards / mobile UIs should
 * surface the failed session in a "needs attention" state with the reported
 * error and a retry affordance. See issue #2954 (Guardian FM-01).
 */
export const ServerSessionRestoreFailedSchema = z.object({
    type: z.literal('session_restore_failed'),
    sessionId: z.string(),
    name: z.string(),
    provider: z.string(),
    agentConnection: AgentConnectionSchema.optional(),
    cwd: z.string().optional(),
    model: z.string().nullable().optional(),
    permissionMode: z.string().nullable().optional(),
    errorCode: z.string(),
    errorMessage: z.string(),
    originalHistoryPreserved: z.boolean(),
    historyLength: z.number().optional(),
});
/**
 * #7625: the parked failed-restore roster, in reply to `list_failed_restores`.
 *
 * Same per-entry shape as {@link ServerSessionRestoreFailedSchema} (both are
 * built from `SessionManager.getFailedRestores()`), because the push and the
 * pull describe the same thing and a second, drifting shape for it is exactly
 * what this repo keeps paying for. Note `historyLength` rather than the history
 * itself: the roster says how much is preserved, never its content, so a
 * discard affordance built on this can say what it would destroy without the
 * server having shipped it.
 *
 * Dashboard-only, like the environment_* family (PLATFORM_SPECIFIC in
 * packages/protocol/tests/handler-coverage.test.js). The mobile app keeps the
 * existing `session_restore_failed` toast: it has no list surface, and an
 * unknown type falls through both clients' graceful default case.
 */
export const ServerFailedRestoresListSchema = z.object({
    type: z.literal('failed_restores_list'),
    /**
     * When the daemon built this roster. Every Control Room survey snapshot
     * carries one — the tab strip's "generated Nm ago" line and its 60s
     * staleness refetch are driven off it, and `SnapshotKey` in ControlRoomView
     * is literally derived as "the store fields whose value has a generatedAt".
     */
    generatedAt: z.string(),
    /**
     * Set when the caller was refused (a pairing-bound token). The reply is a
     * DEGRADED, schema-valid snapshot rather than an error, following the
     * session-scoped-survey shape in docs/security/bearer-token-authority.md §4:
     * a client that only ever receives one reply type cannot be left waiting on
     * a reply that never comes. `restores` is empty in that case — refused and
     * genuinely-empty are distinguished by this flag, not by the array.
     */
    refused: z.boolean().optional(),
    code: z.string().optional(),
    restores: z.array(z.object({
        sessionId: z.string(),
        failureId: z.string().min(1).max(256).optional(),
        name: z.string(),
        provider: z.string(),
        agentConnection: AgentConnectionSchema.optional(),
        cwd: z.string().optional(),
        model: z.string().nullable().optional(),
        permissionMode: z.string().nullable().optional(),
        errorCode: z.string(),
        errorMessage: z.string(),
        /** The parked entry owns a worktree, or its cwd is inside a managed worktree. New threads are refused. */
        worktreeBacked: z.boolean().optional(),
        needsAttention: z.boolean().optional(),
        historyLength: z.number().optional(),
        /**
         * #9927: this failure was acknowledged (`failed_restore_action`), so it is
         * still parked but no longer announced on connect. Absent from older daemons.
         */
        acknowledged: z.boolean().optional(),
        /** The last automatic archive attempt for this failure reached capacity; absent otherwise. */
        automaticArchiveReason: z.enum(['archive_full']).optional(),
        /**
         * This entry failed during this daemon's boot restore; absent from older daemons.
         * Acknowledged entries are not counted in the startup report.
         */
        fromStartup: z.boolean().optional(),
    })),
});
/**
 * #7625: the reply to `retry_failed_restore`.
 *
 * `ok: false` with `code: 'FAILED_RESTORE_NOT_FOUND'` is deliberately
 * distinguishable from a re-failure: it means the entry is already gone (a
 * concurrent retry won, or the 30-day TTL pruned it), i.e. the operator's
 * button was stale — not that the retry ran and failed. A renewed failure
 * ALSO arrives as a fresh `session_restore_failed` broadcast, so a client that
 * only listens for that still converges.
 */
export const ServerRetryFailedRestoreResultSchema = z.object({
    type: z.literal('retry_failed_restore_result'),
    sessionId: z.string(),
    ok: z.boolean(),
    code: z.string().optional(),
    message: z.string().optional(),
});
/**
 * Reply to an explicit failed-restore successor request; the predecessor stays parked.
 * FAILED_RESTORE_NEW_THREAD_WORKTREE refuses a worktree-backed predecessor before
 * creating a successor: the failed entry still owns that working directory.
 */
export const ServerFailedRestoreNewThreadResultSchema = z.object({
    type: z.literal('failed_restore_new_thread_result'),
    requestId: z.string().min(1).max(200).optional(),
    ok: z.boolean(),
    sourceSessionId: z.string(),
    sessionId: z.string().optional(),
    seed: z.object({ messagesIncluded: z.number().int().nonnegative(), messagesTotal: z.number().int().nonnegative(), bytes: z.number().int().nonnegative() }).strict().optional(),
    code: z.string().optional(),
    message: z.string().optional(),
    refused: z.boolean().optional(),
}).strict();
/**
 * #9927: the reply to `failed_restore_action`.
 *
 * `count` is how many parked failures the action changed (acknowledged, or
 * discarded with their history archived). `kept` is how many matching entries
 * were left in place: an entry with a preserved worktree is never discarded, and
 * an entry with history is discarded only once the session archive holds a copy
 * of it. `remaining` (discard `all: true` only) is how many matching entries this
 * call did not attempt: a bulk discard archives a bounded batch per call, so a
 * client repeats while `ok` and `remaining > 0`. `action` and `sessionId` echo a
 * valid request. `ok: false` codes: FAILED_RESTORE_NOT_FOUND (no such parked
 * entry: a stale view), FAILED_RESTORE_WORKTREE_KEPT,
 * FAILED_RESTORE_ARCHIVE_FAILED (the archive write failed),
 * FAILED_RESTORE_ARCHIVE_SKIPPED (the archive wrote nothing: archiving is off,
 * or the history is over its size cap), FAILED_RESTORE_PERSIST_FAILED (the
 * session state file could not be written: an acknowledgement is not applied;
 * a discard's `count` entries are archived and removed but may reappear after a
 * restart), FAILED_RESTORE_ACTION_INVALID, and, with `refused: true`,
 * FAILED_RESTORE_ACTION_FORBIDDEN_BOUND_CLIENT. A refusal is a degraded reply of
 * this type so the caller never waits on a reply that never comes.
 */
export const ServerFailedRestoreActionResultSchema = z.object({
    type: z.literal('failed_restore_action_result'),
    requestId: z.string().min(1).max(200).optional(),
    action: z.enum(['acknowledge', 'discard']).optional(),
    sessionId: z.string().optional(),
    ok: z.boolean(),
    count: z.number().int().nonnegative(),
    kept: z.number().int().nonnegative().optional(),
    reason: z.enum(['archive_full', 'archive_busy', 'archive_copy_mismatch', 'archive_record_too_large']).optional(),
    remaining: z.number().int().nonnegative().optional(),
    refused: z.boolean().optional(),
    code: z.string().optional(),
    message: z.string().optional(),
}).strict();
/**
 * #8860: one page of a parked failed restore's preserved history, in reply to
 * `get_failed_restore_history`.
 *
 * READ-ONLY. It exists because a session parked with
 * `CODEX_NATIVE_LOCATOR_MISSING` can never be resumed (the fail-closed native
 * resume, docs/providers.md "Native restart continuity"), and the roster
 * publishes only `historyLength`; this is how the operator reads what is
 * preserved. It does not and cannot resume the session.
 *
 * `entries` are the saved history entries OLDEST FIRST, each already run
 * through the persistence truncation and stripped of server bookkeeping
 * (`_seq`). They are modelled loosely on purpose: a history entry is a union
 * of shapes (`message`, `tool_start`, `tool_result`, `result`, ...) that the
 * server writes and this schema does not own, so only `type` is required and
 * every other field passes through. A client must render defensively.
 *
 * `ok: false` replies carry `code`: `FAILED_RESTORE_NOT_FOUND` (the entry is
 * gone: a retry won or the 30-day TTL pruned it) or, with `refused: true`,
 * `FAILED_RESTORE_HISTORY_FORBIDDEN_BOUND_CLIENT` (a pairing-bound token). The
 * refusal is a degraded, schema-valid reply of this type rather than an error
 * so the caller never waits on a reply that never comes.
 *
 * `offset` echoes the page start the server actually served (after clamping),
 * so a client can drop a reply that no longer matches its request.
 */
export const ServerFailedRestoreHistoryEntrySchema = z.object({
    type: z.string(),
    timestamp: z.number().optional(),
}).passthrough();
export const ServerFailedRestoreHistorySchema = z.object({
    type: z.literal('failed_restore_history'),
    sessionId: z.string(),
    ok: z.boolean(),
    total: z.number().int().min(0).optional(),
    offset: z.number().int().min(0).optional(),
    entries: z.array(ServerFailedRestoreHistoryEntrySchema).optional(),
    refused: z.boolean().optional(),
    code: z.string().optional(),
    message: z.string().optional(),
});
/**
 * Provider-neutral session archive: the roster row for one archived session.
 * Built by the server from a fixed list of typed fields (never the saved entry
 * itself), so it carries no transcript content — only enough to pick a record.
 * `archiveId` is the server-generated token every other archive message keys on.
 * `reason` says why the session left the live set: `closed`, `idle_timeout`,
 * `respawn_exhausted`, `stale`, `failed_restore_expired`,
 * `failed_restore_dismissed`. Timestamps are epoch milliseconds, `null` when
 * the saved entry did not carry one.
 */
export const ServerArchivedSessionMetaSchema = z.object({
    archiveId: z.string(),
    sessionId: z.string(),
    name: z.string().nullable(),
    provider: z.string().nullable(),
    cwd: z.string().nullable(),
    model: z.string().nullable(),
    reason: z.string(),
    archivedAt: z.number().nullable(),
    lastActivityAt: z.number().nullable(),
    createdAt: z.number().nullable(),
    /** Entries kept in the record (the page total). */
    historyLength: z.number().int().min(0),
    /**
     * How many of the session's OLDEST history entries were left out because the
     * whole record would have exceeded the archive's size bound. Absent or 0 when
     * nothing was omitted.
     */
    omittedOldest: z.number().int().min(0).optional(),
    bytes: z.number().min(0),
    /**
     * #8866: what continuing this session can mean, from cheap server-side checks
     * (provider registered, a conversation was recorded, the directory exists).
     * Advisory: `restore_archived_session` re-checks authoritatively. Absent from
     * an older server, which offers neither action.
     */
    restore: z.object({
        /** Resume the SAME conversation; the record leaves the archive. */
        native: z.boolean(),
        nativeReason: z.string().optional(),
        /** Start a NEW session seeded with the archived transcript; the record stays. */
        newThread: z.boolean(),
        newThreadReason: z.string().optional(),
    }).optional(),
});
/**
 * Reply to `list_archived_sessions`. `policy` is the retention policy in force
 * (`enabled: false` means no NEW sessions are archived; existing records still
 * age out). `sessions` is newest first. `refused: true` + `code` is the
 * pairing-bound client's degraded reply (`sessions` empty) — distinguishable
 * from a genuinely empty archive by the flag, not the array.
 */
export const ServerArchivedSessionsListSchema = z.object({
    type: z.literal('archived_sessions_list'),
    generatedAt: z.string(),
    policy: z.object({
        enabled: z.boolean(),
        maxEntries: z.number(),
        maxAgeDays: z.number(),
        maxMegabytes: z.number(),
    }),
    sessions: z.array(ServerArchivedSessionMetaSchema),
    /**
     * Set when the roster was cut to fit one frame: `sessions` holds the NEWEST
     * archived sessions that fit, and older ones exist but are not listed.
     */
    truncated: z.boolean().optional(),
    refused: z.boolean().optional(),
    code: z.string().optional(),
});
/**
 * Reply to `get_archived_session_history`: one page of an archived session's
 * preserved history, oldest first. `entries` use the SAME loosely modelled
 * entry shape as `failed_restore_history` (the server owns the union of history
 * entry shapes; a client must render defensively), and the page obeys the same
 * bounds (<= 100 entries, ~256 KiB). `ok: false` carries `code`:
 * `ARCHIVED_SESSION_NOT_FOUND` (unknown id, or the record was deleted / aged
 * out) or, with `refused: true`, `ARCHIVED_SESSION_FORBIDDEN_BOUND_CLIENT`;
 * `ARCHIVED_SESSION_INVALID` for a missing archiveId. `offset` echoes the page
 * start actually served (after clamping).
 */
export const ServerArchivedSessionHistorySchema = z.object({
    type: z.literal('archived_session_history'),
    archiveId: z.string(),
    ok: z.boolean(),
    total: z.number().int().min(0).optional(),
    offset: z.number().int().min(0).optional(),
    entries: z.array(ServerFailedRestoreHistoryEntrySchema).optional(),
    refused: z.boolean().optional(),
    code: z.string().optional(),
    message: z.string().optional(),
});
/**
 * Reply to `delete_archived_session`. `deleted` is how many records were
 * removed (0 or 1 for an `archiveId`; any count for `all: true`). `archiveId`
 * echoes the request's id (absent for `all: true`). `ok: false` carries `code`:
 * `ARCHIVED_SESSION_NOT_FOUND` (no such record), `ARCHIVED_SESSION_DELETE_FAILED`
 * (the record exists but could not be removed — it is still on disk),
 * `ARCHIVED_SESSIONS_DELETE_PARTIAL` (`all: true`: `deleted` records went, others
 * could not be removed), `ARCHIVED_SESSION_INVALID`, or, with `refused: true`,
 * `ARCHIVED_SESSION_FORBIDDEN_BOUND_CLIENT`.
 */
export const ServerDeleteArchivedSessionResultSchema = z.object({
    type: z.literal('delete_archived_session_result'),
    ok: z.boolean(),
    deleted: z.number().int().min(0),
    archiveId: z.string().optional(),
    refused: z.boolean().optional(),
    code: z.string().optional(),
    message: z.string().optional(),
});
/**
 * Reply to `restore_archived_session`. `sessionId` is the live session on
 * success (for `native`, the id the manager actually restored under, which can
 * differ from the archived one) and, for a native restore whose provider start
 * then failed, the id it was re-parked under in the failed restores. `seed`
 * (new_thread only) says how much of the archived transcript will ride with the
 * first message: `messagesIncluded` of `messagesTotal` conversation messages,
 * `bytes` of text. `ok: false` carries `code`: `ARCHIVED_SESSION_NOT_FOUND`,
 * `ARCHIVED_SESSION_INVALID`, `ARCHIVE_RESTORE_PROVIDER_UNAVAILABLE`,
 * `ARCHIVE_RESTORE_FORBIDDEN_USER_SHELL`, `ARCHIVE_RESTORE_CWD_MISSING`,
 * `ARCHIVE_RESTORE_NATIVE_UNSUPPORTED`, `ARCHIVE_RESTORE_LOCATOR_MISSING`,
 * `ARCHIVE_RESTORE_ALREADY_LIVE` (`sessionId` is the live or parked owner),
 * `ENVIRONMENT_UNAVAILABLE`, a provider start code, or, with `refused: true`,
 * `ARCHIVED_SESSION_FORBIDDEN_BOUND_CLIENT`. `mode` echoes the request's mode
 * (absent when it was not a valid one).
 */
export const ServerRestoreArchivedSessionResultSchema = z.object({
    type: z.literal('restore_archived_session_result'),
    archiveId: z.string(),
    mode: z.enum(['native', 'new_thread']).optional(),
    ok: z.boolean(),
    sessionId: z.string().optional(),
    seed: z.object({
        messagesIncluded: z.number().int().min(0),
        messagesTotal: z.number().int().min(0),
        bytes: z.number().int().min(0),
    }).optional(),
    refused: z.boolean().optional(),
    code: z.string().optional(),
    message: z.string().optional(),
});
/**
 * Reply to `set_session_archive_policy`. `policy` is the policy now in force on
 * the daemon (read back from the archive, not echoed from the request).
 * `deleted` is how many records `purge: true` removed. `ok: false` carries
 * `code`: `SESSION_ARCHIVE_POLICY_INVALID`, `SESSION_ARCHIVE_POLICY_PERSIST_FAILED`
 * (nothing was applied), `SESSION_ARCHIVE_PURGE_PARTIAL` (the policy change DID
 * apply and `policy` is present; some records could not be removed), or, with
 * `refused: true`, `SESSION_ARCHIVE_POLICY_FORBIDDEN_BOUND_CLIENT`.
 */
export const ServerSessionArchivePolicyResultSchema = z.object({
    type: z.literal('session_archive_policy_result'),
    ok: z.boolean(),
    policy: z.object({
        enabled: z.boolean(),
        maxEntries: z.number(),
        maxAgeDays: z.number(),
        maxMegabytes: z.number(),
    }).optional(),
    deleted: z.number().int().min(0).optional(),
    requestId: z.string().optional(),
    refused: z.boolean().optional(),
    code: z.string().optional(),
    message: z.string().optional(),
});
/**
 * #5714 / #5701: emitted when a session-list mutation (create / rename / destroy)
 * could not be flushed to disk — disk full, locked file, read-only home. The
 * write is atomic so on-disk state isn't corrupted, but the in-memory change
 * will be lost on the next restart. Clients surface this as an error banner so
 * the operator knows their change wasn't saved (instead of silently believing it
 * was). `name` is null when the entry was already removed before the flush
 * (destroy path) and no label could be resolved.
 */
export const ServerSessionPersistFailedSchema = z.object({
    type: z.literal('session_persist_failed'),
    sessionId: z.string(),
    name: z.string().nullable(),
});
/**
 * #4756: user-initiated Stop confirmation broadcast. CliSession emits a
 * `stopped` event from `_handleChildClose` when the child process exits
 * cleanly after a Stop click (interrupt() set `_intentionalStop`). The
 * SessionManager + ws-forwarding paths surface it as this `session_stopped`
 * wire message so clients can render a quiet "Session stopped." confirmation
 * — distinct from `session_error` (crash) which fires for unexpected exits
 * that trigger the auto-respawn path.
 *
 * `sessionId` is injected by `_broadcastToSession` on the multi-session
 * path, so it's optional on the schema for consumers that construct the
 * message without it pre-broadcast (matches the `cost_update` / `session_usage`
 * pattern). The legacy-cli path doesn't carry a sessionId at all.
 *
 * `code` is the child process exit code (number). Typically 0 on a clean
 * SIGINT exit, but kept on the wire so clients can render the numeric code
 * for non-zero exits (e.g. 143 = SIGTERM). Optional because future providers
 * that adopt the `stopped` event for parity (see #4756 follow-up) may not
 * have a meaningful exit code (e.g. in-process SDK session).
 */
export const ServerSessionStoppedSchema = z.object({
    type: z.literal('session_stopped'),
    sessionId: z.string().optional(),
    code: z.number().int().optional(),
});
// #6891: the provider (SDK) reported a fresh conversation handle for a session —
// the client stamps `conversationId` onto the target session so the session is
// portable/resumable. Emitted by the event-normalizer `conversation_id` mapping
// (event-normalizer.js).
//   - `sessionId` — the owning chroxy session; the normalizer stamps it from
//     `ctx.sessionId`, absent in single-session mode, so OPTIONAL. Both clients
//     deliberately DO NOT fall back to the active session when it is missing
//     (handleConversationId → dispatchConversationId), so a message with no
//     sessionId is a valid no-op on the wire.
//   - `conversationId` — the provider's conversation handle (always emitted).
export const ServerConversationIdSchema = z.object({
    type: z.literal('conversation_id'),
    sessionId: z.string().optional(),
    conversationId: z.string(),
});
// #3404 audit (F1+F5): per-provider auth/billing summary so clients can
// grey-out unusable providers and surface billing-identity confidence.
// Optional on the wire so older servers stay parseable.
const ProviderAuthSchema = z.object({
    ready: z.boolean(),
    source: z.enum(['env', 'oauth', 'none']),
    envVar: z.string().nullable(),
    envVars: z.array(z.string()),
    hint: z.string(),
    detail: z.string(),
    // #5630/#5629: era-aware billing class so the client can label the cost row
    // per class (api-key → "Cost (BYOK)", programmatic-credit → "Credit spend",
    // subscription → "Included (subscription)"). Optional so older servers that
    // omit it still parse; clients fall back to a static per-provider default.
    billingClass: z.enum(['api-key', 'subscription', 'programmatic-credit']).optional(),
});
export const ServerProviderListSchema = z.object({
    type: z.literal('provider_list'),
    providers: z.array(z.object({
        name: z.string(),
        capabilities: z.record(z.string(), z.boolean()).optional(),
        auth: ProviderAuthSchema.optional(),
        connections: z.array(AgentConnectionSchema).optional(),
        // #8611: the Codex sandbox mode this daemon resolves when a session sends no
        // `codexSandbox` (CHROXY_CODEX_SANDBOX, else the default). Only the codex
        // entry carries it; an older daemon omits it and the client shows generic text.
        codexSandboxDefault: z.enum(CODEX_SANDBOX_MODES).optional(),
    })),
    // #8151 (C3) — the daemon's OWN resolved default provider
    // (resolveDaemonDefaultProvider(config): CLI > env > config file > the
    // shared DEFAULT_PROVIDER constant), so a client can override its baked-in
    // DEFAULT_PROVIDER fallback with what this specific server
    // actually runs by default — e.g. the Docker image's `ENV
    // CHROXY_PROVIDER=claude-sdk`. Optional/nullable so an older server that
    // omits it still parses; mirrors `available_models`'s `defaultModel` field
    // (schemas/server/stream.ts) in shape and intent.
    defaultProvider: z.string().nullable().optional(),
});
// #5555 (auth_bootstrap) — single connect-time burst frame that carries the
// provider / slash-command / agent lists right after auth_ok, so a new client
// can SKIP its 3-request `list_providers` / `list_slash_commands` /
// `list_agents` round trip. Payloads mirror the respective request responses
// (`provider_list`, `slash_commands`, `agent_list`) so clients reuse their
// existing per-list handlers to consume them. Each list is optional and
// defaults to empty so a partial server compute (e.g. an unreadable agents
// dir) still parses. `passthrough()` keeps the frame forward-compatible.
export const ServerAuthBootstrapSchema = z.object({
    type: z.literal('auth_bootstrap'),
    // Newly paired credentials arrive through the completed transport handshake.
    sessionToken: z.string().min(1).max(512).optional(),
    credentialConfirmation: z.boolean().optional(),
    providers: z.array(z.object({
        name: z.string(),
        capabilities: z.record(z.string(), z.boolean()).optional(),
        auth: ProviderAuthSchema.optional(),
        connections: z.array(AgentConnectionSchema).optional(),
        // #8611: the Codex sandbox mode this daemon resolves when a session sends no
        // `codexSandbox` (CHROXY_CODEX_SANDBOX, else the default). Only the codex
        // entry carries it; an older daemon omits it and the client shows generic text.
        codexSandboxDefault: z.enum(CODEX_SANDBOX_MODES).optional(),
    })).default([]),
    slashCommands: z.array(z.object({
        name: z.string(),
        description: z.string().optional(),
        source: z.string().optional(),
        // The daemon caps these lists (mcp-prompt-arguments.ts). The schema checks
        // types only, so one oversized list cannot reject the whole message.
        arguments: z.array(z.object({ name: z.string(), required: z.boolean() })).optional(),
        argumentCount: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    })).default([]),
    agents: z.array(z.object({
        name: z.string(),
        description: z.string().optional(),
        source: z.string().optional(),
    })).default([]),
    // The active session id this burst was scoped to, when applicable. Lets a
    // client ignore a stale burst if it has already switched sessions.
    sessionId: z.string().optional(),
    // #5555 (sub-item 7) — the server's current public tunnel URL as a `wss://`
    // endpoint, when a tunnel is up. Carried in every connect-time bootstrap so a
    // reconnecting client always re-learns the live URL (covers the case where a
    // quick-tunnel rotation happened while the client was offline and it could
    // not receive the live `tunnel_url_changed` push). Absent in LAN / no-tunnel
    // deployments. Never a secret — the QR code already shares this URL.
    tunnelUrl: z.string().optional(),
    // #8151 (C3) — same field as ServerProviderListSchema.defaultProvider,
    // carried here too since auth_bootstrap is the connect-time fast path most
    // clients actually receive their provider list from (see that schema's
    // comment for the full rationale).
    defaultProvider: z.string().nullable().optional(),
}).passthrough();
// #5555 (sub-item 7) — quick-tunnel recovery rotates the public URL. The
// server pushes this to every connected client so they can update the stored
// endpoint their reconnect path dials instead of hammering the dead URL.
//
// TIMING / BEST-EFFORT: when the tunnel URL rotates, tunnel-connected clients
// are reaching the server THROUGH the old tunnel, which has just died — they
// usually will NOT receive this frame (the socket is already gone). It is
// genuinely best-effort for them; the durable recovery path for those clients
// is `tunnelUrl` in the `auth_bootstrap` burst on their next reconnect. The
// real beneficiaries are LAN-connected clients (desktop dashboard over
// localhost, LAN clients) whose socket survives the rotation — they get the
// fresh URL immediately and persist it.
//
// SECURITY: the tunnel URL is connection metadata, not a secret (it is shared
// in the QR code), so it is broadcast to ALL authenticated clients including
// pairing-bound ones — a bound client already knows the URL it connected to,
// and a rotated URL is the same trust level. See
// docs/security/bearer-token-authority.md.
export const ServerTunnelUrlChangedSchema = z.object({
    type: z.literal('tunnel_url_changed'),
    // The new public endpoint as a `wss://` URL the client should dial on its
    // next reconnect.
    url: z.string(),
    // The previous `wss://` URL, when known — lets a client match the rotation
    // against a specific stored entry instead of guessing.
    previousUrl: z.string().optional(),
}).passthrough();
export const ServerSkillsListSchema = z.object({
    type: z.literal('skills_list'),
    skills: z.array(z.object({
        name: z.string(),
        description: z.string().optional(),
        // #3067: 'global' for ~/.chroxy/skills, 'repo' for <cwd>/.chroxy/skills.
        // Optional so v1 clients keep parsing pre-#3067 payloads cleanly.
        source: z.enum(['global', 'repo']).optional(),
        // #3209: activation mode + per-session active state. Optional so
        // older servers (pre-#3209) without these fields still parse —
        // the dashboard treats absence as `auto`/`active=true`.
        activation: z.enum(['auto', 'manual']).optional(),
        active: z.boolean().optional(),
        // #3205: skills metadata UI fields. All optional — `version` is
        // emitted only when the skill's frontmatter declared one;
        // `hashPrefix`, `firstSeen`, `lastVerified` come from the
        // SkillsTrustStore and are present only when trust is enabled
        // (`trustMismatchMode` set to 'warn' / 'block' on the session)
        // and the skill has been seen at least once. Pre-#3205 servers
        // omit them entirely; the dashboard renders the panel without
        // those columns rather than showing fake data.
        version: z.string().optional(),
        hashPrefix: z.string().length(8).regex(/^[0-9a-f]{8}$/).optional(),
        // #3250: ISO-8601 strings emitted by SkillsTrustStore.getRecord().
        // Tightened from `z.string()` to `z.string().datetime()` so a future
        // serialization drift (e.g. someone passing `Date.toString()` instead
        // of `Date.toISOString()`) fails fast at the schema layer rather
        // than reaching the dashboard's `formatTimestamp` defensive fallback,
        // which would render the malformed string verbatim with no error
        // signal — the regression would silently slip past review.
        //
        // The producer (settings-handlers.handleListSkills) validates each
        // trust-ledger timestamp against `Number.isFinite(Date.parse(...))`
        // before forwarding so a hand-edited or corrupted
        // `~/.chroxy/skills-trust.json` cannot fail the entire `skills_list`
        // payload — malformed values are dropped from the per-skill entry
        // and the response still parses.
        firstSeen: z.string().datetime().optional(),
        lastVerified: z.string().datetime().optional(),
    })),
});
/**
 * Skill content-hash mismatch event (#3234).
 *
 * Emitted when the loader detects that a skill's body has changed since the
 * SkillsTrustStore (#3204) recorded its first-seen hash. Carries only 8-char
 * hash prefixes on the wire — the full SHA-256 never leaves the server,
 * matching the sanitised warn-log format from #3215.
 *
 * `mode` mirrors the active trust mode at detection time:
 *   - `'warn'`  — the skill still loaded; the dashboard should surface a
 *                 banner / prompt so the operator can `acceptHash` or roll
 *                 the change back.
 *   - `'block'` — the skill was filtered out of the active set; stronger UX
 *                 (modal / red badge) is appropriate.
 *
 * `sessionId` is the session this skill was being loaded for, or `null` for
 * legacy single-CLI mode where there is no per-session scoping. Transient —
 * not replayed on reconnect, since the loader re-checks hashes every time
 * skills are scanned.
 */
export const ServerSkillChangedSchema = z.object({
    type: z.literal('skill_changed'),
    skillName: z.string(),
    sessionId: z.string().nullable(),
    // 8-char prefixes of the recorded vs. new SHA-256 (lower-case hex).
    oldHashPrefix: z.string().length(8).regex(/^[0-9a-f]{8}$/),
    newHashPrefix: z.string().length(8).regex(/^[0-9a-f]{8}$/),
    mode: z.enum(['warn', 'block']),
});
// #3209: runtime manual-skill toggle broadcast. Sent to every client
// bound to `sessionId` whenever a `skill_activate` / `skill_deactivate`
// flips the session's active set. Idempotent — only emitted on actual
// state change (the handler returns early on no-op).
export const ServerSkillActivatedSchema = z.object({
    type: z.literal('skill_activated'),
    sessionId: z.string(),
    skillName: z.string(),
});
export const ServerSkillDeactivatedSchema = z.object({
    type: z.literal('skill_deactivated'),
    sessionId: z.string(),
    skillName: z.string(),
});
// #3235: operator confirmed re-trust of a skill after a content-hash
// mismatch. Broadcast to every client bound to `sessionId` so any
// mismatch badge in the dashboard can clear in lock-step. Pairs with
// the `skill_changed` event from #3234 — where `skill_changed` says
// "the content drifted from the recorded hash", `skill_trust_accepted`
// says "the operator accepted the new content as the source of truth".
export const ServerSkillTrustAcceptedSchema = z.object({
    type: z.literal('skill_trust_accepted'),
    sessionId: z.string(),
    skillName: z.string(),
});
// #3297: community skill pending first-activation trust grant. Transient.
export const ServerSkillTrustRequestSchema = z.object({
    type: z.literal('skill_trust_request'),
    skillName: z.string(),
    author: z.string(),
    source: z.string(),
    description: z.string(),
    path: z.string(),
    sessionId: z.string().nullable(),
});
// #3297: community skill trust granted by operator.
export const ServerSkillTrustGrantedSchema = z.object({
    type: z.literal('skill_trust_granted'),
    sessionId: z.string(),
    skillName: z.string(),
    author: z.string(),
});
// #3297: ack sent to the requesting client after a successful skill_trust_grant.
export const ServerSkillTrustGrantOkSchema = z.object({
    type: z.literal('skill_trust_grant_ok'),
    requestId: z.string().nullable(),
    sessionId: z.string(),
    skillName: z.string(),
    author: z.string(),
});
// #3538: structured error response for `skill_trust_grant` when the per-author
// resolve lands on a different community author than the caller claims (the
// #3307 symlink branch and the #3500 shallow-scan branch). The wire shape is
// the canonical handler error (`type: 'error'`, `code`, `message`) plus an
// `actualAuthor` field carrying the real owner so dashboard clients can branch
// on `code === 'INVALID_AUTHOR'` and read the field directly instead of
// regex-parsing the human-readable `message` (which is intentionally not
// stable wording). Other `INVALID_AUTHOR` causes (empty `author` validation)
// do NOT include `actualAuthor` — the field is only present for the
// cross-author variants.
export const ServerSkillTrustGrantInvalidAuthorSchema = z.object({
    type: z.literal('error'),
    requestId: z.string().nullable(),
    code: z.literal('INVALID_AUTHOR'),
    message: z.string(),
    actualAuthor: z.string(),
});
// #6323 (batch 1 of #6314): schemas for the highest-traffic unschemaed
// server→client session messages, so a field-shape change is drift-checked.
// Per-session busy/idle activity ping (ws-forwarding.js): `isBusy` flips true
// when a stream starts and false when a result arrives; `lastCost` carries the
// result cost (null while busy / when no cost is known).
export const ServerSessionActivitySchema = z.object({
    type: z.literal('session_activity'),
    sessionId: z.string(),
    isBusy: z.boolean(),
    lastCost: z.number().finite().nullable(),
});
// Session operation error envelope — the union of fields across its many emit
// sites (session-start / checkpoint / dev-preview failures, capability gates,
// token-mismatch via buildSessionTokenMismatchPayload, control-room action
// errors). `.passthrough()` because the control-room path spreads open-ended
// `correlate(msg)` correlation fields onto the envelope (mirrors auth_ok's
// passthrough rationale) — the named fields document the stable contract.
/** A direct acknowledgment of a completed session mutation, separate from broadcasts. */
export const ServerSessionActionAckSchema = z.object({
    type: z.literal('session_action_ack'),
    requestId: z.string().min(1).max(128),
    sessionId: z.string().min(1).max(256),
});
export const ServerSessionErrorSchema = z.object({
    type: z.literal('session_error'),
    message: z.string(),
    code: z.string().optional(),
    category: z.string().optional(),
    sessionId: z.string().optional(),
    recoverable: z.boolean().optional(),
    reason: z.string().optional(),
    requestId: z.string().nullable().optional(),
    boundSessionId: z.string().nullable().optional(),
    boundSessionName: z.string().nullable().optional(),
    primaryClientId: z.string().nullable().optional(),
    // SESSION_NOT_FOUND: the id the client addressed (input / interrupt / cancel_queued /
    // cancel_activity), so it can tell a stale id from a missing one. Other codes omit it.
    attemptedSessionId: z.string().optional(),
    // CANCEL_ACTIVITY_FAILED: the activity the client tried to cancel (echoed from the
    // request, so it is absent when the request carried none).
    activityId: z.string().optional(),
}).passthrough();
// #7822 — server acceptance acknowledgement for a correlated input submission.
// This confirms validation/dedup/queue admission only; it never claims that the
// provider completed the turn. Retention is process-local and bounded, exposed
// explicitly so reconnecting clients do not infer exactly-once delivery forever.
export const ServerInputAckSchema = z.object({
    type: z.literal('input_ack'),
    attempt: z.number().int().positive().safe().optional(),
    sessionId: z.string(),
    clientMessageId: z.string().min(1).max(128),
    status: z.enum(['accepted', 'queued', 'duplicate', 'rejected', 'expired', 'uncertain']),
    delivery: z.enum(['dispatch_started', 'queued', 'evaluation_held', 'not_dispatched', 'unknown']),
    retrySafe: z.boolean(),
    acceptedAt: z.number().int().nonnegative().finite().optional(),
    retentionExpiresAt: z.number().int().nonnegative().finite().optional(),
    dedupScope: z.literal('process'),
    // #10088: set on a final ack the daemon sends after an earlier `queued` one (capable clients only).
    afterQueued: z.literal(true).optional(),
    reason: z.string().max(128).optional(),
    message: z.string().max(1024).optional(),
    context: z.object({
        version: z.literal(1),
        acceptedItemIds: z.array(z.string().min(1).max(128)).max(5),
        supportedKinds: z.array(z.enum(['text', 'image'])),
        supportedLifetimes: z.array(z.literal('one_turn')),
    }).optional(),
}).passthrough();
// A session's metadata changed (today: its display name — auto-label or rename).
export const ServerSessionUpdatedSchema = z.object({
    type: z.literal('session_updated'),
    sessionId: z.string(),
    name: z.string(),
});
// #6324 (batch 2a of #6314): checkpoint result family. The wire `checkpoint`
// projection is built explicitly at the emit site (checkpoint-handlers.js) — 6
// keys, NOT the manager's full record (gitRef/cwd/resumeSessionId are not sent).
// createdAt is epoch-ms (number, not ISO). hasGitSnapshot = !!gitRef.
const CheckpointSchema = z.object({
    id: z.string(),
    name: z.string(),
    description: z.string(),
    messageCount: z.number(),
    createdAt: z.number(),
    hasGitSnapshot: z.boolean(),
});
export const ServerCheckpointCreatedSchema = z.object({
    type: z.literal('checkpoint_created'),
    sessionId: z.string(),
    checkpoint: CheckpointSchema,
});
// `sessionId` is nullable: the no-active-session path emits `{ sessionId: null,
// checkpoints: [] }`; the populated path emits a string id. Always present.
export const ServerCheckpointListSchema = z.object({
    type: z.literal('checkpoint_list'),
    sessionId: z.string().nullable(),
    checkpoints: z.array(CheckpointSchema),
});
// NOTE: checkpoint_restored keys are { type, checkpointId, newSessionId?,
// name?, filesOnly?, mode? } — no `sessionId`. `newSessionId` is the fresh
// session a restore created; the client re-homes to it via switchSession.
// `filesOnly` (#6766) is true when only the working tree was restored and the
// conversation was NOT branched (the provider can't fork / truncate a resumed
// transcript); false when the conversation was forked and truncated to the
// checkpoint. Optional for back-compat with older servers that never branched
// — a missing value is treated as files-only.
//
// #6767: `mode` echoes the selective-restore mode the server ran ('files' |
// 'conversation' | 'both'). `newSessionId`/`name` are now OPTIONAL: a 'files'
// restore reverts only the working tree and keeps the CURRENT session (no new
// session, no re-home), so it omits `newSessionId` — but carries `name` as the
// CHECKPOINT's name so the client can render a visible "files restored"
// confirmation (#6827). 'conversation' and 'both' still create and re-home to
// a rewound session and carry both (`name` = the new session's name there).
// Optional so older servers (which always created a new session) round-trip
// unchanged.
export const ServerCheckpointRestoredSchema = z.object({
    type: z.literal('checkpoint_restored'),
    checkpointId: z.string(),
    newSessionId: z.string().optional(),
    name: z.string().optional(),
    filesOnly: z.boolean().optional(),
    mode: z.enum(['files', 'conversation', 'both']).optional(),
});
// #6332 (batch 2b of #6314): idle-timeout lifecycle. `session_warning` is the
// pre-timeout notice; `session_timeout` fires at close. NOTE the time field
// differs — `remainingMs` (warning) vs `idleMs` (timeout) — do not conflate.
export const ServerSessionWarningSchema = z.object({
    type: z.literal('session_warning'),
    sessionId: z.string(),
    name: z.string(),
    reason: z.literal('idle_timeout'),
    message: z.string(),
    remainingMs: z.number(),
});
export const ServerSessionTimeoutSchema = z.object({
    type: z.literal('session_timeout'),
    sessionId: z.string(),
    name: z.string(),
    idleMs: z.number(),
});
// #6791 — the user's Claude Code `statusLine` script output. The server reads
// the effective `statusLine` command from the user's own settings.json
// (~/.claude and the project's .claude), executes it under a bounded timeout +
// stdout cap, and broadcasts its rendered stdout here so clients can show a
// status strip alongside the existing StatusBar. `active: false` with an empty
// `text` clears a line previously shown (config removed). `text` may carry ANSI
// (clients strip it for a plain strip). `sessionId` is injected by
// `_broadcastToSession`, so it is optional pre-broadcast.
export const ServerStatuslineOutputSchema = z.object({
    type: z.literal('statusline_output'),
    sessionId: z.string().optional(),
    text: z.string(),
    active: z.boolean().optional(),
    truncated: z.boolean().optional(),
});
// #7344 — session ↔ pull-request / CI status (display slice). Reply to
// `session_pr_status_request`. Assembled by the server from ONE `gh pr list`
// response (plus git for the branch/remote), so `checks` and `merge` always
// describe the same head SHA — both are functions of it, and a reading spliced
// from two calls can straddle a push.
//
// Three field-level contracts this schema exists to hold:
//
//   - `checks.state: 'none'` means this head produced NO run. It is NOT success,
//     and a client must not render it as one — a push can legitimately create no
//     run at all, and "absence of failure" is not a green.
//   - `checks` and `merge` are SEPARATE and are never to be collapsed into one
//     "ready to merge?" badge. The case that motivated #7344 had 21/21 checks
//     green while `mergeStateStatus` was `BLOCKED` on an unresolved review
//     thread. `mergeStateStatus: 'UNKNOWN'` means GitHub is recomputing after a
//     base change, not that a blocker exists.
//   - `pr: null` + `reason: null` is the quiet negative — this branch has no open
//     PR on `origin`, nor (when `origin` is a fork) on its upstream. On a FORK
//     checkout that reading is BEST-EFFORT: a transiently-failed upstream
//     widening reports the same shape (#7435). The authoritative-vs-transient
//     distinction is held server-side (the CI watcher consumes it) and is
//     deliberately not transmitted. `pr: null` +
//     a `reason` means the survey could not find out (no `gh`, no GitHub remote,
//     detached HEAD, a failed call). "Cannot determine" must render as
//     cannot-determine, never as an implied green.
//   - `repo` names the repo the PR actually LIVES on, which for a fork checkout
//     is the upstream rather than the session's `origin` — a cross-repository PR
//     is listed on the base repo, so that is where it was found and where the
//     user will find it.
export const SessionPrCheckCountsSchema = z.object({
    total: z.number().int().nonnegative(),
    passed: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    pending: z.number().int().nonnegative(),
    skipped: z.number().int().nonnegative(),
    // A rollup entry whose status/conclusion the server did not recognise. It
    // suppresses a 'success' verdict rather than being counted as a pass, so a
    // new GitHub check state surfaces as unknown instead of a fabricated green.
    unknown: z.number().int().nonnegative(),
});
export const SessionPrChecksSchema = z.object({
    // 'pending' follows GitHub's own rollup semantics and outranks 'failure': a
    // run with anything still going is not settled, even if something in it has
    // already failed. The `failed` count stays visible alongside so a client can
    // render "3 failed / 5 pending" rather than hiding a known failure.
    state: z.enum(['none', 'pending', 'failure', 'unknown', 'success']),
    counts: SessionPrCheckCountsSchema,
});
export const SessionPrMergeSchema = z.object({
    // Passed through verbatim as GitHub reports them (empty string → null). The
    // server does not interpret these, and deliberately derives no boolean from
    // them — see the `checks`/`merge` separation note above.
    mergeable: z.string().nullable(),
    mergeStateStatus: z.string().nullable(),
    reviewDecision: z.string().nullable(),
});
export const SessionPrRefSchema = z.object({
    number: z.number().int().positive(),
    title: z.string().nullable(),
    url: z.string().nullable(),
    // The head SHA the `checks` and `merge` verdicts above describe.
    headRefOid: z.string().nullable(),
    isDraft: z.boolean(),
});
export const ServerSessionPrStatusSchema = z.object({
    type: z.literal('session_pr_status'),
    requestId: z.string().max(128).nullable().optional(),
    sessionId: z.string().nullable(),
    generatedAt: z.string(),
    branch: z.string().nullable(),
    repo: z.object({ owner: z.string(), name: z.string() }).nullable(),
    pr: SessionPrRefSchema.nullable(),
    checks: SessionPrChecksSchema.nullable(),
    merge: SessionPrMergeSchema.nullable(),
    reason: z.string().nullable(),
});
// #7430 — the session PR's UNRESOLVED REVIEW-THREAD COUNT. Reply to
// `session_pr_threads_request`, and a SEPARATE message from `session_pr_status`
// rather than four more fields on it. Two reasons, both structural:
//
//   - the count needs a GraphQL `reviewThreads` read, which the status survey's
//     single `gh pr list --json` call cannot serve; and since #7426 that survey
//     runs on a daemon-side sweep over every session, so enriching it would put
//     a second subprocess on every tick of a background poll for a field only a
//     click wants. This pair is sent by the click and never by the sweep.
//   - the count is a function of the PR, not of the head SHA. It does not
//     straddle a push the way `checks`/`merge` would, but it also does not go
//     stale on the same schedule — hence `countedAt`, its OWN timestamp, rather
//     than borrowing the status snapshot's `generatedAt`. A consumer that
//     rendered both under one timestamp would be claiming a consistency neither
//     message has.
//
// The field contract that matters most, and the reason the counts are
// `.nullable()` rather than defaulting to 0:
//
//   - `unresolvedCount: 0` means the server COUNTED and found none unresolved.
//     `unresolvedCount: null` (always with a `reason`) means it could not find
//     out. A client MUST render those differently — "0 unresolved threads"
//     printed for a count that was never taken is precisely the false green
//     this whole surface exists to prevent, and it is the more dangerous
//     direction: it reads as "nothing is blocking this PR".
//   - `truncated: true` means more review threads exist than the server read in
//     one page, so `unresolvedCount` is a LOWER BOUND — an unresolved thread
//     could sit past the page. A client must not render a truncated 0 as a
//     definite zero for the same reason.
//   - `totalCount` is GitHub's own total and stays authoritative even when
//     `truncated` is true; it is the size of the set `unresolvedCount` was
//     sampled from.
//   - `prNumber` names the PR the count describes, so a consumer holding a
//     `session_pr_status` snapshot can check the two agree before rendering
//     them in one sentence. `null` (always with a `reason`) means no PR was
//     resolved at all.
export const ServerSessionPrThreadsSchema = z.object({
    type: z.literal('session_pr_threads'),
    requestId: z.string().max(128).nullable().optional(),
    sessionId: z.string().nullable(),
    countedAt: z.string(),
    prNumber: z.number().int().positive().nullable(),
    unresolvedCount: z.number().int().nonnegative().nullable(),
    totalCount: z.number().int().nonnegative().nullable(),
    truncated: z.boolean(),
    reason: z.string().nullable(),
});
