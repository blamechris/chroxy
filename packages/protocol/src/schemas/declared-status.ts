import { z } from 'zod'

/** Recognize an explicit clear, including a separated informational note.
 * Keep decisions such as "None of the options fit" as ordinary decision text. */
export function isExplicitNoDecision(decision: string | undefined): boolean {
  return /^none(?:\s+pending)?(?:$|[.:;](?:\s|$)|\s+[–—-]\s)/i.test(decision?.trim() ?? '')
}

// Agent-declared intent is independent of observed provider busy/liveness.
export const DeclaredStatusInputSchema = z.object({
  state: z.enum(['running', 'idle', 'blocked', 'stalled', 'done', 'unknown']),
  summary: z.string().trim().min(1).max(280),
  next: z.string().trim().min(1).max(280).optional(),
  blockedOn: z.string().trim().min(1).max(280).optional(),
  etaMinutes: z.number().finite().nonnegative().max(525600).optional(),
  // Absence preserves a pending decision; an explicit no-decision value clears it.
  decision: z.string().trim().min(1).max(280).optional(),
}).strict()

export const DeclaredStatusSchema = DeclaredStatusInputSchema.extend({
  updatedAt: z.number().int().nonnegative(),
  source: z.enum(['marker', 'api', 'hook']),
})

export type DeclaredStatus = z.infer<typeof DeclaredStatusSchema>

// Server-authored lifetime metadata; never accepted by the status write schema.
export const DecisionActivityStateSchema = z.object({
  startedAt: z.number().int().nonnegative().safe().optional(),
  endedAt: z.number().int().nonnegative().safe(),
}).strict().refine((state) => state.startedAt === undefined || state.startedAt > state.endedAt)

export type DecisionActivityState = z.infer<typeof DecisionActivityStateSchema>
