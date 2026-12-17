/**
 * Caps on the `agent_detail` reply (#6777): one custom agent's definition, as the
 * server reads it from the agent's Markdown file.
 *
 * Single-sourced here so the server (which cuts every string to these before it
 * sends) and the wire schema (which refuses anything longer) cannot drift. Zod-free
 * on purpose, so `./schemas/*` and the server can both import it.
 *
 * - `BODY` is the system prompt, at most 32 Ki UTF-16 code units (not bytes). The
 *   server reads at most 64 KiB plus one probe byte of a file (the probe only tells
 *   whether the file went on) and parses the first 64 KiB, the same head the agent
 *   LIST reads; the cut at `BODY` is the binding one, so the wire frame stays small.
 *   `truncated` is about the body only: set when the body was cut at this cap or the
 *   file went on past what was read, never because a description, tool or model was cut.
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
