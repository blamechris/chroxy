/** Declared MCP prompt arguments carried to slash-command pickers. */
export interface McpPromptArgument {
    name: string;
    required: boolean;
}
/** Keep only names and required flags, matching the invocation parser's declarations. */
export declare function normalizeMcpPromptArguments(raw: unknown): McpPromptArgument[];
export declare function clipMcpPromptName(s: string, max?: number): string;
export declare function listMcpPromptArgumentNames(names: string[], sep: string, render?: (n: string, _i: number) => string): string;
/** An empty string for old daemons / prompts without declared arguments. */
export declare function formatMcpPromptArguments(raw: unknown): string;
