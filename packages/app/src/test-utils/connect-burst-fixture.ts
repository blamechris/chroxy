/**
 * #9925 — a synthetic connect burst: the frames a daemon with many long sessions
 * sends a phone right after `auth_ok`, in the shapes `sendHistoryEntry` frames
 * them (packages/server/src/ws-history.js). Synthetic text only.
 *
 * Each session's replay is `history_replay_start`, then `entriesPerSession`
 * entries in turns (a question, tool calls with results, a few of them large,
 * an occasional permission prompt with its outcome, the answer and a turn
 * result), then `history_replay_end`. The server runs one replay loop per
 * session at once, so the sessions' entries are interleaved in chunks.
 */

export type Frame = Record<string, unknown>;

export interface BurstOptions {
  sessions: number;
  entriesPerSession: number;
  /** Entries a replay loop sends before another session's loop gets a turn. */
  chunk?: number;
  /** Every Nth tool result is large (a long command output). 0 = none. */
  largeResultEvery?: number;
  largeResultBytes?: number;
  /** Sessions (by index) left with a live, unanswered permission prompt after their replay. */
  pendingPermissionSessions?: number[];
  /** Omit `history_replay_end` for these session indexes. */
  noEndFor?: number[];
  /** `fullHistory: false` (a cursor / delta replay) for these session indexes. */
  deltaFor?: number[];
  /** Id prefix, so two bursts in one test do not collide. */
  prefix?: string;
  /**
   * Put a `permission_request` before each replayed `permission_outcome`
   * (default true, the shape the earlier #9925 suites were written against).
   * The daemon never replays one (`permission_request` is transient and never
   * enters the history ring, see ws-history.js), so pass false for the shape a
   * real replay has: each replayed request a client sees pushes a background
   * "permission" notification.
   */
  historicalPermissionRequests?: boolean;
}

export const sessionId = (i: number, prefix = 'sess'): string => `${prefix}-${i}`;

function filler(bytes: number, seed: number): string {
  const line = `line ${seed} of synthetic command output, nothing real here\n`;
  return line.repeat(Math.max(1, Math.ceil(bytes / line.length))).slice(0, bytes);
}

/** One session's history entries as replay frames, with `historySeq` 1..n. */
export function sessionEntries(sid: string, n: number, opts: BurstOptions): Frame[] {
  const out: Frame[] = [];
  const largeEvery = opts.largeResultEvery ?? 25;
  const largeBytes = opts.largeResultBytes ?? 24_000;
  let seq = 0;
  let turn = 0;
  let toolCount = 0;
  const push = (f: Frame) => {
    if (out.length >= n) return;
    seq++;
    out.push({ ...f, sessionId: sid, historySeq: seq, timestamp: 1_000 + seq });
  };
  while (out.length < n) {
    turn++;
    push({ type: 'message', messageType: 'user_input', content: `Question ${turn} for ${sid}: please look at the build.`, messageId: `${sid}-u${turn}` });
    const tools = 1 + (turn % 3);
    for (let t = 0; t < tools; t++) {
      toolCount++;
      const toolUseId = `${sid}-toolu-${toolCount}`;
      push({ type: 'tool_start', messageId: toolUseId, toolUseId, tool: 'Bash', input: { command: `echo step ${toolCount}` } });
      if (turn % 7 === 0 && t === 0) {
        const requestId = `${sid}-perm-${turn}`;
        if (opts.historicalPermissionRequests !== false) {
          push({ type: 'permission_request', requestId, tool: 'Bash', description: `Run step ${toolCount}`, input: { command: `echo step ${toolCount}` } });
        }
        push({ type: 'permission_outcome', requestId, outcome: 'allowed', tool: 'Bash' });
      }
      const large = largeEvery > 0 && toolCount % largeEvery === 0;
      push({ type: 'tool_result', toolUseId, result: large ? filler(largeBytes, toolCount) : `ok ${toolCount}`, truncated: false });
    }
    push({ type: 'message', messageType: 'response', content: `Answer ${turn} for ${sid}. `.repeat(8), messageId: `${sid}-r${turn}` });
    push({ type: 'result', cost: 0.001, duration: 1200, usage: { input_tokens: 10, output_tokens: 20 } });
  }
  return out;
}

/** The whole burst after auth: the session list, then the interleaved replays, then live prompts. */
export function connectBurst(opts: BurstOptions): Frame[] {
  const prefix = opts.prefix ?? 'sess';
  const ids = Array.from({ length: opts.sessions }, (_, i) => sessionId(i, prefix));
  const frames: Frame[] = [];
  frames.push({
    type: 'session_list',
    sessions: ids.map((id, i) => ({ sessionId: id, name: `Session ${i}`, cwd: `/work/${id}`, provider: 'claude-sdk', model: 'model-x', isBusy: false })),
  });
  const chunk = opts.chunk ?? 20;
  const perSession = ids.map((id) => sessionEntries(id, opts.entriesPerSession, opts));
  ids.forEach((id, i) => {
    const full = !(opts.deltaFor ?? []).includes(i);
    frames.push({ type: 'history_replay_start', sessionId: id, fullHistory: full, truncated: false, latestSeq: opts.entriesPerSession });
  });
  const cursors = ids.map(() => 0);
  let remaining = true;
  while (remaining) {
    remaining = false;
    ids.forEach((id, i) => {
      const entries = perSession[i]!;
      if (cursors[i]! >= entries.length) return;
      frames.push(...entries.slice(cursors[i]!, cursors[i]! + chunk));
      cursors[i]! += chunk;
      if (cursors[i]! < entries.length) remaining = true;
      else if (!(opts.noEndFor ?? []).includes(i)) {
        frames.push({ type: 'history_replay_end', sessionId: id, latestSeq: opts.entriesPerSession });
      }
    });
  }
  for (const i of opts.pendingPermissionSessions ?? []) {
    const id = ids[i]!;
    frames.push({ type: 'permission_request', sessionId: id, requestId: `${id}-live-perm`, tool: 'Bash', description: 'Run the deploy check', input: { command: 'echo deploy' }, remainingMs: 300_000 });
  }
  return frames;
}

/** Bytes on the wire for a list of frames (plaintext JSON). */
export function burstBytes(frames: Frame[]): number {
  let n = 0;
  for (const f of frames) n += JSON.stringify(f).length;
  return n;
}
