/**
 * #9925 / #9947 — the app's remembered live-permission count (utils/pendingPermissions)
 * gives the number a full scan at `now` gives, and scans again only when that
 * number could differ.
 */
import { countLivePermissionPrompts as fullScan, type ChatMessage } from '@chroxy/store-core';
import { countLivePermissionPrompts as countLivePermissionPromptsCached, pendingPermissionCountStats } from '../pendingPermissions';

const NOW = 1_000_000;
const prompt = (requestId: string, over: Partial<ChatMessage> = {}): ChatMessage =>
  ({ id: requestId, type: 'prompt', requestId, expiresAt: NOW + 60_000, timestamp: 1, content: '', ...over }) as ChatMessage;
const text = (id: string): ChatMessage => ({ id, type: 'response', content: 'hi', timestamp: 1 }) as ChatMessage;

function scansDuring(fn: () => void): number {
  const before = pendingPermissionCountStats.scans;
  fn();
  return pendingPermissionCountStats.scans - before;
}

describe('the app\'s remembered countLivePermissionPrompts (#9925, #9947)', () => {
  it('matches the full scan for live, answered, expired and question prompts', () => {
    const messages = [
      text('a'),
      prompt('r1'),
      prompt('r2', { answered: 'allow' }),
      prompt('r3', { expiresAt: NOW - 1 }),
      { id: 'q', type: 'prompt', content: 'which?', timestamp: 1 } as ChatMessage,
      prompt('r4', { expiresAt: NOW + 5_000 }),
    ];
    for (const t of [NOW - 10, NOW, NOW + 4_999, NOW + 5_000, NOW + 59_999, NOW + 60_000]) {
      expect(countLivePermissionPromptsCached(messages, t)).toBe(fullScan(messages, t));
    }
  });

  it('scans an array once while nothing it counted can expire', () => {
    const messages = [text('a'), prompt('r1'), text('b')];
    expect(scansDuring(() => {
      for (let i = 0; i < 50; i++) expect(countLivePermissionPromptsCached(messages, NOW + i)).toBe(1);
    })).toBe(1);
    const none = [text('a'), text('b')];
    expect(scansDuring(() => {
      countLivePermissionPromptsCached(none, NOW);
      expect(countLivePermissionPromptsCached(none, NOW + 10 ** 9)).toBe(0);
    })).toBe(1);
  });

  it('scans again once the earliest counted prompt expires, and the count drops', () => {
    const messages = [prompt('r1', { expiresAt: NOW + 100 }), prompt('r2', { expiresAt: NOW + 200 })];
    expect(countLivePermissionPromptsCached(messages, NOW)).toBe(2);
    expect(scansDuring(() => expect(countLivePermissionPromptsCached(messages, NOW + 99)).toBe(2))).toBe(0);
    expect(scansDuring(() => expect(countLivePermissionPromptsCached(messages, NOW + 100)).toBe(1))).toBe(1);
    expect(countLivePermissionPromptsCached(messages, NOW + 200)).toBe(0);
  });

  it('scans again when the clock moves back before the count was taken', () => {
    // r1 had expired at the first count; at an earlier `now` it is live again.
    const messages = [prompt('r1', { expiresAt: NOW })];
    expect(countLivePermissionPromptsCached(messages, NOW + 10)).toBe(0);
    expect(scansDuring(() => expect(countLivePermissionPromptsCached(messages, NOW - 10)).toBe(1))).toBe(1);
  });

  it('an empty or missing history counts 0 without a scan', () => {
    expect(scansDuring(() => {
      expect(countLivePermissionPromptsCached(undefined, NOW)).toBe(0);
      expect(countLivePermissionPromptsCached([], NOW)).toBe(0);
    })).toBe(0);
  });

  it('a replaced array (a prompt answered or appended) is scanned on its own', () => {
    const before = [text('a'), prompt('r1')];
    expect(countLivePermissionPromptsCached(before, NOW)).toBe(1);
    const answered = before.map((m) => (m.requestId === 'r1' ? { ...m, answered: 'deny' } : m));
    expect(countLivePermissionPromptsCached(answered, NOW)).toBe(0);
    const appended = [...before, prompt('r2')];
    expect(countLivePermissionPromptsCached(appended, NOW)).toBe(2);
    // The original array still has its own count.
    expect(countLivePermissionPromptsCached(before, NOW)).toBe(1);
  });
});
