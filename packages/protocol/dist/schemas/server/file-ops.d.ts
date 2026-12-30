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
export declare const ServerGitStatusResultSchema: z.ZodObject<{
    type: z.ZodLiteral<"git_status_result">;
    branch: z.ZodNullable<z.ZodString>;
    staged: z.ZodArray<z.ZodObject<{
        path: z.ZodString;
        status: z.ZodEnum<{
            unknown: "unknown";
            modified: "modified";
            deleted: "deleted";
            added: "added";
            renamed: "renamed";
            copied: "copied";
        }>;
        oldPath: z.ZodOptional<z.ZodString>;
        outsideCwd: z.ZodOptional<z.ZodBoolean>;
    }, z.core.$strip>>;
    unstaged: z.ZodArray<z.ZodObject<{
        path: z.ZodString;
        status: z.ZodEnum<{
            unknown: "unknown";
            modified: "modified";
            deleted: "deleted";
            added: "added";
            renamed: "renamed";
            copied: "copied";
        }>;
        oldPath: z.ZodOptional<z.ZodString>;
        outsideCwd: z.ZodOptional<z.ZodBoolean>;
    }, z.core.$strip>>;
    untracked: z.ZodArray<z.ZodString>;
    untrackedOutsideCwd: z.ZodOptional<z.ZodArray<z.ZodString>>;
    error: z.ZodNullable<z.ZodString>;
}, z.core.$strip>;
export declare const ServerGitBranchesResultSchema: z.ZodObject<{
    type: z.ZodLiteral<"git_branches_result">;
    branches: z.ZodArray<z.ZodObject<{
        name: z.ZodString;
        isCurrent: z.ZodBoolean;
        isRemote: z.ZodBoolean;
    }, z.core.$strip>>;
    currentBranch: z.ZodNullable<z.ZodString>;
    error: z.ZodNullable<z.ZodString>;
}, z.core.$strip>;
export declare const ServerDiffResultSchema: z.ZodObject<{
    type: z.ZodLiteral<"diff_result">;
    files: z.ZodArray<z.ZodObject<{
        path: z.ZodString;
        status: z.ZodEnum<{
            untracked: "untracked";
            modified: "modified";
            deleted: "deleted";
            added: "added";
            renamed: "renamed";
        }>;
        additions: z.ZodNumber;
        deletions: z.ZodNumber;
        hunks: z.ZodArray<z.ZodObject<{
            header: z.ZodString;
            lines: z.ZodArray<z.ZodObject<{
                type: z.ZodEnum<{
                    context: "context";
                    addition: "addition";
                    deletion: "deletion";
                }>;
                content: z.ZodString;
            }, z.core.$strip>>;
        }, z.core.$strip>>;
    }, z.core.$strip>>;
    error: z.ZodNullable<z.ZodString>;
}, z.core.$strip>;
export declare const ServerFileContentSchema: z.ZodObject<{
    type: z.ZodLiteral<"file_content">;
    errorCode: z.ZodOptional<z.ZodEnum<{
        not_found: "not_found";
        is_directory: "is_directory";
        outside_project: "outside_project";
        access_denied: "access_denied";
    }>>;
    path: z.ZodNullable<z.ZodString>;
    content: z.ZodNullable<z.ZodString>;
    language: z.ZodNullable<z.ZodString>;
    size: z.ZodNullable<z.ZodNumber>;
    truncated: z.ZodBoolean;
    error: z.ZodNullable<z.ZodString>;
    requestId: z.ZodOptional<z.ZodString>;
}, z.core.$strip>;
export declare const ServerDirectoryListingSchema: z.ZodObject<{
    type: z.ZodLiteral<"directory_listing">;
    path: z.ZodNullable<z.ZodString>;
    parentPath: z.ZodNullable<z.ZodString>;
    entries: z.ZodArray<z.ZodObject<{
        name: z.ZodString;
        isDirectory: z.ZodBoolean;
    }, z.core.$strip>>;
    error: z.ZodNullable<z.ZodString>;
    requestId: z.ZodOptional<z.ZodString>;
}, z.core.$strip>;
export declare const ServerGitRepoCheckResultSchema: z.ZodObject<{
    type: z.ZodLiteral<"git_repo_check_result">;
    path: z.ZodString;
    isGitRepo: z.ZodNullable<z.ZodBoolean>;
    requestId: z.ZodOptional<z.ZodString>;
}, z.core.$strip>;
export declare const ServerGitCreatePrResultSchema: z.ZodObject<{
    type: z.ZodLiteral<"git_create_pr_result">;
    url: z.ZodNullable<z.ZodString>;
    number: z.ZodNullable<z.ZodNumber>;
    branch: z.ZodNullable<z.ZodString>;
    base: z.ZodNullable<z.ZodString>;
    error: z.ZodNullable<z.ZodString>;
    existingUrl: z.ZodOptional<z.ZodNullable<z.ZodString>>;
}, z.core.$strip>;
export declare const ServerGitCommitResultSchema: z.ZodObject<{
    type: z.ZodLiteral<"git_commit_result">;
    hash: z.ZodNullable<z.ZodString>;
    message: z.ZodNullable<z.ZodString>;
    error: z.ZodNullable<z.ZodString>;
}, z.core.$strip>;
export declare const ServerGitStageResultSchema: z.ZodObject<{
    type: z.ZodLiteral<"git_stage_result">;
    error: z.ZodNullable<z.ZodString>;
}, z.core.$strip>;
export declare const ServerGitUnstageResultSchema: z.ZodObject<{
    type: z.ZodLiteral<"git_unstage_result">;
    error: z.ZodNullable<z.ZodString>;
}, z.core.$strip>;
export declare const ServerWriteFileResultSchema: z.ZodObject<{
    type: z.ZodLiteral<"write_file_result">;
    path: z.ZodNullable<z.ZodString>;
    error: z.ZodNullable<z.ZodString>;
    code: z.ZodOptional<z.ZodString>;
}, z.core.$strip>;
export declare const ServerAppendMemoryResultSchema: z.ZodObject<{
    type: z.ZodLiteral<"append_memory_result">;
    path: z.ZodNullable<z.ZodString>;
    created: z.ZodBoolean;
    error: z.ZodNullable<z.ZodString>;
    code: z.ZodOptional<z.ZodString>;
}, z.core.$strip>;
export declare const ServerMemoryStackResultSchema: z.ZodObject<{
    type: z.ZodLiteral<"memory_stack_result">;
    entries: z.ZodArray<z.ZodObject<{
        path: z.ZodNullable<z.ZodString>;
        exists: z.ZodBoolean;
        content: z.ZodNullable<z.ZodString>;
        truncated: z.ZodBoolean;
        skipped: z.ZodBoolean;
        error: z.ZodNullable<z.ZodString>;
        scope: z.ZodEnum<{
            local: "local";
            project: "project";
            global: "global";
            import: "import";
        }>;
        importedFrom: z.ZodNullable<z.ZodString>;
    }, z.core.$strip>>;
    memoryFile: z.ZodNullable<z.ZodObject<{
        path: z.ZodNullable<z.ZodString>;
        exists: z.ZodBoolean;
        content: z.ZodNullable<z.ZodString>;
        truncated: z.ZodBoolean;
        skipped: z.ZodBoolean;
        error: z.ZodNullable<z.ZodString>;
    }, z.core.$strip>>;
    error: z.ZodNullable<z.ZodString>;
    requestId: z.ZodOptional<z.ZodString>;
}, z.core.$strip>;
export declare const MCP_RESOURCE_READ_ERROR_CODES: readonly ["not_supported", "session_not_found", "not_listed", "too_large", "binary", "empty", "timeout", "read_failed"];
export declare const ServerMcpResourceContentSchema: z.ZodObject<{
    type: z.ZodLiteral<"mcp_resource_content">;
    requestId: z.ZodString;
    server: z.ZodString;
    uri: z.ZodString;
    sessionId: z.ZodOptional<z.ZodString>;
    text: z.ZodNullable<z.ZodString>;
    mimeType: z.ZodOptional<z.ZodString>;
    omittedBinaryParts: z.ZodOptional<z.ZodNumber>;
    error: z.ZodNullable<z.ZodString>;
    code: z.ZodOptional<z.ZodEnum<{
        timeout: "timeout";
        not_supported: "not_supported";
        session_not_found: "session_not_found";
        not_listed: "not_listed";
        too_large: "too_large";
        binary: "binary";
        empty: "empty";
        read_failed: "read_failed";
    }>>;
}, z.core.$strip>;
export declare const ServerAgentDetailSchema: z.ZodObject<{
    type: z.ZodLiteral<"agent_detail">;
    name: z.ZodString;
    source: z.ZodEnum<{
        project: "project";
        user: "user";
    }>;
    error: z.ZodOptional<z.ZodEnum<{
        not_found: "not_found";
        unreadable: "unreadable";
    }>>;
    description: z.ZodOptional<z.ZodString>;
    tools: z.ZodOptional<z.ZodArray<z.ZodString>>;
    model: z.ZodOptional<z.ZodString>;
    body: z.ZodOptional<z.ZodString>;
    truncated: z.ZodOptional<z.ZodBoolean>;
    requestId: z.ZodOptional<z.ZodString>;
    sessionId: z.ZodOptional<z.ZodString>;
}, z.core.$strip>;
