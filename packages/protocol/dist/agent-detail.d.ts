/**
 * Caps on the `agent_detail` reply (#6777): one custom agent's definition, as the
 * server reads it from the agent's Markdown file.
 *
 * Single-sourced here so the server (which cuts every string to these before it
 * sends) and the wire schema (which refuses anything longer) cannot drift. Zod-free
 * on purpose, so `./schemas/*` and the server can both import it.
 *
 * - `BODY` is the system prompt, cut at 32 KiB (a prompt is a few KiB in practice).
 *   Half the 64 KiB head the agent LIST already reads from each file, which is also
 *   the most the detail ever reads of one, so the cut here is the binding one and
 *   the wire frame stays small; the file's own head read bounds what is parsed.
 * - `DESCRIPTION` is the full header description (the list's one-line description
 *   is cut at 120).
 * - `TOOLS` / `TOOL` bound the tool allowlist (count and each entry), `MODEL` the
 *   model override, `NAME` the agent name (a file name, so well under the file-system limit).
 */
export declare const AGENT_DETAIL_LIMITS: Readonly<{
    NAME: 256;
    DESCRIPTION: 2000;
    TOOLS: 100;
    TOOL: 128;
    MODEL: 128;
    BODY: number;
}>;
/** Where an agent comes from: the session's project, or the user's own folder. */
export declare const AGENT_SOURCES: readonly ["project", "user"];
/** Why a lookup produced no definition. */
export declare const AGENT_DETAIL_ERRORS: readonly ["not_found", "unreadable"];
