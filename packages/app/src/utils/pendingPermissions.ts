import { livePermissionPrompts, selectPromptCards, type ChatMessage } from '@chroxy/store-core';

/**
 * store-core's live-permission rule, counted once per messages array. The tab
 * strip (SessionPicker), the overview sort and the overview cards all read every
 * session's count whenever the store changes; during a connect burst that is
 * once per frame slice (#9925, #9947).
 *
 * Store handlers replace a session's messages array whenever its messages
 * change, so a count is remembered against the array it was taken from and only
 * a session whose array changed is scanned again; old histories are released
 * when their arrays are collected. The count also depends on the clock: a live
 * prompt stops counting when `now` reaches its `expiresAt`. A remembered count
 * is reused only while `now` is at or after the time it was taken (a clock moved
 * backwards could revive a prompt) and before the earliest `expiresAt` among the
 * prompts it counted (the first moment it can drop). The result is always the
 * number a full scan at `now` gives.
 */
interface CachedCount {
  count: number;
  computedAt: number;
  expiresAt: number;
}

const counts = new WeakMap<ChatMessage[], CachedCount>();

/** Diagnostics for tests: full scans run. */
export const pendingPermissionCountStats = { scans: 0 };

export function countLivePermissionPrompts(messages: ChatMessage[] | undefined, now = Date.now()): number {
  if (!messages?.length) return 0;
  const cached = counts.get(messages);
  if (cached && now >= cached.computedAt && now < cached.expiresAt) return cached.count;

  pendingPermissionCountStats.scans++;
  // Share the overview's prompt index so both displays scan the history only once.
  const pending = livePermissionPrompts(selectPromptCards(messages), now);
  let expiresAt = Infinity;
  for (const prompt of pending) expiresAt = Math.min(expiresAt, prompt.expiresAt!);
  counts.set(messages, { count: pending.length, computedAt: now, expiresAt });
  return pending.length;
}
