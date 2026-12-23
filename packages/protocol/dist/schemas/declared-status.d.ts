import { z } from 'zod';
/** Recognize an explicit clear, including a separated informational note.
 * Keep decisions such as "None of the options fit" as ordinary decision text. */
export declare function isExplicitNoDecision(decision: string | undefined): boolean;
export declare const DeclaredStatusInputSchema: z.ZodObject<{
    state: z.ZodEnum<{
        unknown: "unknown";
        blocked: "blocked";
        done: "done";
        running: "running";
        idle: "idle";
        stalled: "stalled";
    }>;
    summary: z.ZodString;
    next: z.ZodOptional<z.ZodString>;
    blockedOn: z.ZodOptional<z.ZodString>;
    etaMinutes: z.ZodOptional<z.ZodNumber>;
    decision: z.ZodOptional<z.ZodString>;
}, z.core.$strict>;
export declare const DeclaredStatusSchema: z.ZodObject<{
    state: z.ZodEnum<{
        unknown: "unknown";
        blocked: "blocked";
        done: "done";
        running: "running";
        idle: "idle";
        stalled: "stalled";
    }>;
    summary: z.ZodString;
    next: z.ZodOptional<z.ZodString>;
    blockedOn: z.ZodOptional<z.ZodString>;
    etaMinutes: z.ZodOptional<z.ZodNumber>;
    decision: z.ZodOptional<z.ZodString>;
    updatedAt: z.ZodNumber;
    source: z.ZodEnum<{
        api: "api";
        marker: "marker";
        hook: "hook";
    }>;
}, z.core.$strict>;
export type DeclaredStatus = z.infer<typeof DeclaredStatusSchema>;
export declare const DecisionActivityStateSchema: z.ZodObject<{
    startedAt: z.ZodOptional<z.ZodNumber>;
    endedAt: z.ZodNumber;
}, z.core.$strict>;
export type DecisionActivityState = z.infer<typeof DecisionActivityStateSchema>;
