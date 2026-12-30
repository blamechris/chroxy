/**
 * Server → Client schemas for the git + file-operation result families
 * (#6324 batch 2a of #6314).
 *
 * Domain slice of the server→client schema surface; re-exported verbatim by
 * ../server.ts (barrel). Shapes verified against the emit sites in
 * packages/server/src/ws-file-ops/* (reader/browser/git). Element shapes are
 * INLINED rather than imported from @chroxy/store-core — the protocol package is
 * the source of truth and must not depend on store-core (which depends on it).
 */
import { z } from 'zod';
import { AGENT_DETAIL_LIMITS, AGENT_SOURCES, AGENT_DETAIL_ERRORS } from "../../agent-detail.js";
// One staged/unstaged entry in a git_status_result. `untracked` is a flat array
// of path strings (NOT objects). The status enum is the server STATUS_MAP set.
//
// WIRE CONTRACT (#7292): `path` (and `oldPath`, below) are relative to the
// SESSION CWD — the same base git_stage/git_unstage resolve `file` against —
// never repo-root-relative, and never quoted/escaped. See the header comment
// in packages/server/src/ws-file-ops/git.js for the full contract.
const GitStatusEntrySchema = z.object({
    path: z.string(),
    status: z.enum(['modified', 'added', 'deleted', 'renamed', 'copied', 'unknown']),
    // #7292 — present only on a 'renamed' entry (never 'copied', #8183 review):
    // the pre-rename path (same base/encoding as `path`). git stages a rename
    // as two independent index operations (remove the source, add the
    // destination), so a client that stages/unstages this entry should send
    // BOTH `path` and `oldPath` back on git_stage/git_unstage — sending only
    // `path` leaves the other half of the rename staged. A copy's source is
    // NOT removed (the two index entries are independent), so folding it in
    // would touch the source's own, unrelated changes — `oldPath` is omitted
    // entirely for a 'copied' entry and every other status.
    oldPath: z.string().optional(),
    // #9156 — present (`true`) only when this entry's REAL path leaves the session
    // folder (for example a symlink inside it that points out) or cannot be
    // resolved: the same check git_stage/git_unstage enforce, so staging it would
    // be refused. Omitted otherwise. A client treats the row as outside when this
    // is true and falls back to reading the path text when it is absent.
    outsideCwd: z.boolean().optional(),
});
// `git_status` response. `branch` is null in detached-HEAD / not-a-repo; the
// four data fields are always present (defaulted to [] / null on every error
// path). Handled by both clients (dashboard case + shared store-core dispatch).
export const ServerGitStatusResultSchema = z.object({
    type: z.literal('git_status_result'),
    branch: z.string().nullable(),
    staged: z.array(GitStatusEntrySchema),
    unstaged: z.array(GitStatusEntrySchema),
    untracked: z.array(z.string()),
    // #9156 — the `untracked` paths (a subset of them) that git_stage would refuse
    // for the same reason as `GitStatusEntrySchema.outsideCwd`; `untracked` itself
    // stays a flat array of strings. Omitted when there are none.
    untrackedOutsideCwd: z.array(z.string()).optional(),
    error: z.string().nullable(),
});
// `git_branches` response. NOTE the wire field is `currentBranch` (not `current`);
// the ws-server.js roster line is pinned to this schema by ws-outbound-coverage.test.js.
// App-only today (the dashboard has no git_branches_result handler).
export const ServerGitBranchesResultSchema = z.object({
    type: z.literal('git_branches_result'),
    branches: z.array(z.object({
        name: z.string(),
        isCurrent: z.boolean(),
        isRemote: z.boolean(),
    })),
    currentBranch: z.string().nullable(),
    error: z.string().nullable(),
});
// `get_diff` response — 3-level nesting (files → hunks → lines). The DiffFile
// status enum carries `untracked` (and no `copied`/`unknown`), distinct from the
// git_status entry enum. line.type is exactly context/addition/deletion.
export const ServerDiffResultSchema = z.object({
    type: z.literal('diff_result'),
    files: z.array(z.object({
        path: z.string(),
        status: z.enum(['modified', 'added', 'deleted', 'renamed', 'untracked']),
        additions: z.number(),
        deletions: z.number(),
        hunks: z.array(z.object({
            header: z.string(),
            lines: z.array(z.object({
                type: z.enum(['context', 'addition', 'deletion']),
                content: z.string(),
            })),
        })),
    })),
    error: z.string().nullable(),
});
// `read_file` response. The 7 core keys are always present (present-and-nullable,
// not optional); `errorCode` identifies specially worded refusals (#9749).
// `requestId` (#6502) is echoed back only
// when the originating `read_file` carried a nonce, so the dashboard can drop a
// superseded reply. For images, `content` is a base64 data URL and `language` is
// the literal 'image'; `content` is sliced to 100KB with `truncated` true past that.
export const ServerFileContentSchema = z.object({
    type: z.literal('file_content'),
    errorCode: z.enum(['not_found', 'is_directory', 'outside_project', 'access_denied']).optional(),
    path: z.string().nullable(),
    content: z.string().nullable(),
    language: z.string().nullable(),
    size: z.number().nullable(),
    truncated: z.boolean(),
    error: z.string().nullable(),
    // #6502 — echoes the `read_file` request nonce when the client supplied one,
    // so the dashboard can drop replies from superseded requests without relying
    // on echoed-path matching. Absent when the request carried no nonce.
    requestId: z.string().max(200).optional(),
});
// `browse_files` response (HOME-dir restricted). `entries` are directories only
// ({ name, isDirectory: true }); `parentPath` is legitimately null at the root
// (not just on error). Distinct from the `file_listing` family (CWD-restricted,
// entries carry size).
export const ServerDirectoryListingSchema = z.object({
    type: z.literal('directory_listing'),
    path: z.string().nullable(),
    parentPath: z.string().nullable(),
    entries: z.array(z.object({
        name: z.string(),
        isDirectory: z.boolean(),
    })),
    error: z.string().nullable(),
    // #8303 — echoes the request's `requestId` when it carried one; absent otherwise.
    requestId: z.string().max(128).optional(),
});
// #8972 — `check_git_repo` response. `isGitRepo` is null when the server cannot
// tell (path outside home, unresolvable, not a directory): clients must leave
// the worktree switch enabled then — the create path stays the backstop.
export const ServerGitRepoCheckResultSchema = z.object({
    type: z.literal('git_repo_check_result'),
    path: z.string(),
    isGitRepo: z.boolean().nullable(),
    requestId: z.string().max(200).optional(),
});
// #6876 — `git_create_pr` response. The server pushes the current branch and
// runs `gh pr create`; on success `url` is the created PR's URL and `number`
// its integer number (best-effort — parsed from the URL). `branch`/`base` echo
// the head/base used. On failure `url`/`number` are always null and `error`
// carries a clear, operator-actionable message (gh not installed / not
// authenticated / no origin remote / PR already exists / detached HEAD). The
// identifying fields `branch`/`base` MAY still be populated on some error paths
// (e.g. base === head, or a push failure) to help the UI show which branch it
// tried — so only `url`/`number` are guaranteed null on failure, not every data
// field. Handled by the dashboard only for v1 (mobile PR-creation UI is a
// tracked follow-up).
// #6938 — `existingUrl` is populated (non-null) ONLY on the "a pull request
// already exists for this branch" error path — the pre-existing PR's URL as a
// structured field, so the dashboard can render a real link (instead of the
// URL only ever appearing embedded inside the `error` string). Every other
// path (success or any other error) leaves it null.
export const ServerGitCreatePrResultSchema = z.object({
    type: z.literal('git_create_pr_result'),
    url: z.string().nullable(),
    number: z.number().nullable(),
    branch: z.string().nullable(),
    base: z.string().nullable(),
    error: z.string().nullable(),
    existingUrl: z.string().nullable().optional(),
});
// #7085 stage 2 — the three git write-op acks, previously on the outbound
// coverage allowlist.
//
// Shapes taken from the PRODUCERS in ws-file-ops/git.js, not from ws-server.js's
// roster: that roster documented all three as carrying a `success` boolean, and
// none of them ever has. A schema written from the roster would have rejected
// every real message once the outbound gate lands. The roster is corrected in
// the same change.
//
// Every field is `null` rather than absent on the paths that don't set it — each
// producer spells out the full shape on both the success and failure branch — so
// these are nullable-and-required, not optional.
export const ServerGitCommitResultSchema = z.object({
    type: z.literal('git_commit_result'),
    // Parsed out of `git commit`'s stdout (`[branch abc1234] …`), so it stays null
    // when the commit succeeded but the hash could not be scraped.
    hash: z.string().nullable(),
    message: z.string().nullable(),
    error: z.string().nullable(),
});
// Stage/unstage report only failure — there is no per-file result payload. Both
// send `{ error: null }` on success, so `error` discriminates the outcome.
export const ServerGitStageResultSchema = z.object({
    type: z.literal('git_stage_result'),
    error: z.string().nullable(),
});
export const ServerGitUnstageResultSchema = z.object({
    type: z.literal('git_unstage_result'),
    error: z.string().nullable(),
});
// `write_file` response — the wire type is `write_file_result` (NOT
// file_write_result). Only path + error beyond type. App-only today (the
// dashboard has no write_file handling).
export const ServerWriteFileResultSchema = z.object({
    type: z.literal('write_file_result'),
    path: z.string().nullable(),
    error: z.string().nullable(),
    // #8337 — `PROTECTED_PATH_CONFIRM_REQUIRED`: the target is on the permission floor;
    // re-send the same write with `confirmProtected: true` after the user confirms.
    code: z.string().optional(),
});
// #6861 (epic #6760): ack for the `#`-prefix composer quick-append. `path` is
// the absolute project `CLAUDE.md` the note landed in (null on error); `created`
// distinguishes "created the file" from "appended to an existing one" so the
// confirmation can name the outcome. Handled by BOTH clients — each appends a
// system confirmation (or the error) to the active session transcript.
export const ServerAppendMemoryResultSchema = z.object({
    type: z.literal('append_memory_result'),
    path: z.string().nullable(),
    created: z.boolean(),
    error: z.string().nullable(),
    code: z.string().optional(),
});
// #6864 (epic #6760): `memory_read` reply — the effective merged CLAUDE.md
// memory stack with per-file provenance, plus the project's auto-generated
// MEMORY.md descriptor. `entries` is ordered global -> project -> local
// (Claude Code's own load order — https://code.claude.com/docs/en/memory:
// "content is ordered from the filesystem root down to your working
// directory"), with each root's own @import references inlined depth-first
// immediately after it (`importedFrom` names the file that referenced them).
// An import whose target resolves outside the session cwd or the user's
// ~/.claude home is reported with `skipped: true` / `content: null` — the
// read-only path-confinement guard; it is never opened, so its existence is
// never disclosed either. `memoryFile` is null only when the request-level
// `error` fires (memory unavailable in this mode / session cwd unresolvable);
// otherwise it always carries the resolved MEMORY.md descriptor
// (`exists: false` when the project has no auto-memory yet).
const MemoryFileDescriptorSchema = z.object({
    path: z.string().nullable(),
    exists: z.boolean(),
    content: z.string().nullable(),
    truncated: z.boolean(),
    skipped: z.boolean(),
    error: z.string().nullable(),
});
const MemoryStackEntrySchema = MemoryFileDescriptorSchema.extend({
    scope: z.enum(['global', 'project', 'local', 'import']),
    importedFrom: z.string().nullable(),
});
export const ServerMemoryStackResultSchema = z.object({
    type: z.literal('memory_stack_result'),
    entries: z.array(MemoryStackEntrySchema),
    memoryFile: MemoryFileDescriptorSchema.nullable(),
    error: z.string().nullable(),
    // Echoes the `memory_read` request nonce when the client supplied one, so a
    // rapid session switch can drop a superseded reply (mirrors read_file's
    // #6502 `requestId` pattern).
    requestId: z.string().max(200).optional(),
});
// #6975: `mcp_resource_read` reply -- the text of ONE MCP resource, or the reason
// it could not be read. Exactly one of `text` and `error` is non-null. `server`,
// `uri` and `requestId` echo the request; `sessionId` is the session that answered
// (absent when none did). `mimeType` is what the server reported for the text, when
// it reported one. `omittedBinaryParts` counts `blob` parts of the same resource that
// were left out because only text is attached. `code` says why a read was refused:
// 'not_supported' (the session has no MCP resources), 'session_not_found',
// 'not_listed' (the session did not offer that server and uri), 'too_large' (the
// text is over MCP_RESOURCE_TEXT_MAX_CHARS, never cut), 'binary' (only binary
// parts), 'empty' (no text part), 'timeout', 'read_failed'. The text is third-party
// content: a client treats it as data and never renders it as markup.
export const MCP_RESOURCE_READ_ERROR_CODES = [
    'not_supported', 'session_not_found', 'not_listed', 'too_large', 'binary', 'empty', 'timeout', 'read_failed',
];
export const ServerMcpResourceContentSchema = z.object({
    type: z.literal('mcp_resource_content'),
    requestId: z.string().max(256),
    server: z.string().max(256),
    uri: z.string().max(4096),
    sessionId: z.string().max(256).optional(),
    text: z.string().nullable(),
    mimeType: z.string().max(256).optional(),
    omittedBinaryParts: z.number().int().nonnegative().optional(),
    error: z.string().max(1000).nullable(),
    code: z.enum(MCP_RESOURCE_READ_ERROR_CODES).optional(),
});
// #6777: `get_agent_detail` reply -- ONE custom agent's definition. `name` and
// `source` echo the request. On success the definition follows: `description` is
// the full header description, `tools` the allowlist as written in the header
// (ABSENT means the agent inherits every tool), `model` the override as written
// (ABSENT means it inherits the session's model), and `body` the system prompt cut
// at AGENT_DETAIL_LIMITS.BODY (UTF-16 code units) with `truncated` set when the body was cut or the file went on past what was read (description, tools and model are cut at their own caps without it). On
// failure `error` says why ('not_found': no agent of that name and source in the
// listing this client may see; 'unreadable': the file could not be read) and no
// definition follows. The reply carries no path. Every string is capped here AND
// by the server before it sends, from the same limits.
export const ServerAgentDetailSchema = z.object({
    type: z.literal('agent_detail'),
    name: z.string().max(AGENT_DETAIL_LIMITS.NAME),
    source: z.enum(AGENT_SOURCES),
    error: z.enum(AGENT_DETAIL_ERRORS).optional(),
    description: z.string().max(AGENT_DETAIL_LIMITS.DESCRIPTION).optional(),
    tools: z.array(z.string().max(AGENT_DETAIL_LIMITS.TOOL)).max(AGENT_DETAIL_LIMITS.TOOLS).optional(),
    model: z.string().max(AGENT_DETAIL_LIMITS.MODEL).optional(),
    body: z.string().max(AGENT_DETAIL_LIMITS.BODY).optional(),
    truncated: z.boolean().optional(),
    // Echoes the `get_agent_detail` request nonce / session when the client sent them.
    requestId: z.string().max(200).optional(),
    sessionId: z.string().max(256).optional(),
});
