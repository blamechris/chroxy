import { livePermissionPrompts, type ChatMessage } from '@chroxy/store-core';

interface CachedCount {
  count: number;
  computedAt: number;
  expiresAt: number;
}

// Store handlers replace message arrays when prompts change. Share the scan
// between the tab, overview sort and card selectors; release old histories
// when their arrays are collected. Expiry still invalidates an unchanged array.
const counts = new WeakMap<ChatMessage[], CachedCount>();

export function countLivePermissionPrompts(messages: ChatMessage[] | undefined, now = Date.now()): number {
  if (!messages?.length) return 0;
  const cached = counts.get(messages);
  if (cached && now >= cached.computedAt && now < cached.expiresAt) return cached.count;

  const pending = livePermissionPrompts(messages, now);
  let expiresAt = Infinity;
  for (const prompt of pending) expiresAt = Math.min(expiresAt, prompt.expiresAt!);
  counts.set(messages, { count: pending.length, computedAt: now, expiresAt });
  return pending.length;
}
