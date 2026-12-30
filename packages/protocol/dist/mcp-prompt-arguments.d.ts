/** Declared MCP prompt arguments carried to slash-command pickers. */
export interface McpPromptArgument {
    name: string;
    required: boolean;
}
export declare const MCP_PROMPT_ARGUMENT_LIMITS: {
    readonly count: 8;
    readonly name: 43;
};
/** Keep only names and required flags, matching the invocation parser's declarations. */
export declare function normalizeMcpPromptArguments(raw: unknown): McpPromptArgument[];
export declare function clipMcpPromptName(s: string, max?: number): string;
export declare function listMcpPromptArgumentNames(names: string[], sep: string, render?: (n: string, _i: number) => string): string;
/** Picker-only copy. Never use this clipped metadata to invoke a prompt. */
export declare function mcpPromptArgumentMetadata(raw: unknown, argumentCount?: number): {
    arguments: McpPromptArgument[];
    argumentCount: number;
};
/** An empty string for old daemons / prompts without declared arguments. */
export declare function formatMcpPromptArguments(raw: unknown, argumentCount?: number): string;
