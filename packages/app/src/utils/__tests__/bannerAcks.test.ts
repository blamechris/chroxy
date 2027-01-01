import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  BANNER_ACKS_KEY,
  acknowledgeFolderTrust,
  clearFolderTrustAck,
  dismissBanner,
  folderTrustFingerprint,
  getBannerAcks,
  isFolderTrustAcknowledged,
  isFolderTrustChanged,
  loadBannerAcks,
  resetBannerAcksForTests,
  restoreFailureAckKey,
} from '../bannerAcks';

const flush = () => new Promise((r) => setTimeout(r, 0));

/** Simulate an app restart: memory is gone, storage stays. */
async function restart() {
  resetBannerAcksForTests();
  await loadBannerAcks(true);
}

beforeEach(() => resetBannerAcksForTests());

describe('banner acknowledgements (#9594)', () => {
  it('a dismissed restore failure stays dismissed after a restart', async () => {
    const key = restoreFailureAckKey({ message: 'Failed to restore Codex: no native locator', sessionId: 's1' })!;
    dismissBanner(key);
    await flush();
    await restart();
    expect(getBannerAcks().dismissed[key]).toBe(true);
  });

  it('only restore failures are acknowledged once per device', () => {
    expect(restoreFailureAckKey({ message: 'Failed to restore x: y' })).not.toBeNull();
    expect(restoreFailureAckKey({ message: 'Change to x was not saved' })).toBeNull();
  });

  it('a different failure text is a different banner', () => {
    const a = restoreFailureAckKey({ message: 'Failed to restore a: one', sessionId: 's' });
    const b = restoreFailureAckKey({ message: 'Failed to restore a: two', sessionId: 's' });
    expect(a).not.toEqual(b);
  });

  it('a folder acknowledgement persists across restarts and is per folder', async () => {
    const print = folderTrustFingerprint({ status: 'untrusted', digest: 'd1' });
    acknowledgeFolderTrust('/proj/a', print);
    await flush();
    await restart();
    expect(isFolderTrustAcknowledged(getBannerAcks(), '/proj/a', print)).toBe(true);
    expect(isFolderTrustAcknowledged(getBannerAcks(), '/proj/b', print)).toBe(false);
  });

  it('a changed digest or trust status brings the banner back', () => {
    acknowledgeFolderTrust('/proj/a', folderTrustFingerprint({ status: 'untrusted', digest: 'd1' }));
    const acks = getBannerAcks();
    expect(isFolderTrustAcknowledged(acks, '/proj/a', folderTrustFingerprint({ status: 'untrusted', digest: 'd2' }))).toBe(false);
    expect(isFolderTrustAcknowledged(acks, '/proj/a', folderTrustFingerprint({ status: 'trusted', digest: 'd1' }))).toBe(false);
    expect(isFolderTrustAcknowledged(acks, null, folderTrustFingerprint({ status: 'untrusted', digest: 'd1' }))).toBe(false);
  });

  it('clearing an acknowledgement persists too', async () => {
    const print = folderTrustFingerprint({ status: 'trusted' });
    acknowledgeFolderTrust('/proj/a', print);
    clearFolderTrustAck('/proj/a');
    await flush();
    await restart();
    expect(isFolderTrustAcknowledged(getBannerAcks(), '/proj/a', print)).toBe(false);
  });

  it('survives corrupt stored data', async () => {
    await AsyncStorage.setItem(BANNER_ACKS_KEY, '{not json');
    await restart();
    expect(getBannerAcks()).toEqual({ dismissed: {}, folders: {} });
  });
});

describe('banner acknowledgement edge cases', () => {
  it('a clear made before the stored copy loads is not undone by it', async () => {
    const print = folderTrustFingerprint({ status: 'trusted' });
    await AsyncStorage.setItem(BANNER_ACKS_KEY, JSON.stringify({ dismissed: {}, folders: { '/proj/a': print } }));
    resetBannerAcksForTests();
    const loading = loadBannerAcks();
    clearFolderTrustAck('/proj/a');
    await loading;
    expect(isFolderTrustAcknowledged(getBannerAcks(), '/proj/a', print)).toBe(false);
  });

  it('a change to appliesFrom or launchedWithProject voids an acknowledgement', () => {
    const base = { status: 'untrusted', digest: 'd', appliesFrom: 'next_turn' };
    expect(folderTrustFingerprint(base)).not.toEqual(folderTrustFingerprint({ ...base, appliesFrom: 'restart' }));
    expect(folderTrustFingerprint(base)).not.toEqual(folderTrustFingerprint({ ...base, launchedWithProject: true }));
  });
});

describe('folderTrustFingerprint with worktree trust (#10311)', () => {
  const base = { status: 'untrusted', digest: 'd', appliesFrom: 'next_turn', via: undefined as string | undefined, copyOf: '/main', copyDigest: 'c1', copyMismatch: { reason: 'copy_differs' } };
  it('a changed reason is a new state', () => {
    expect(folderTrustFingerprint(base)).not.toEqual(folderTrustFingerprint({ ...base, copyMismatch: { reason: 'approval_stale' } }));
  });
  it('a changed copy digest is a new state', () => {
    expect(folderTrustFingerprint(base)).not.toEqual(folderTrustFingerprint({ ...base, copyDigest: 'c2' }));
  });
  it('trust through a copy, or of another main folder, is a new state', () => {
    const trusted = { status: 'trusted', digest: 'd', appliesFrom: 'next_turn' };
    expect(folderTrustFingerprint(trusted)).not.toEqual(folderTrustFingerprint({ ...trusted, via: 'copy', copyOf: '/main' }));
    expect(folderTrustFingerprint({ ...trusted, via: 'copy', copyOf: '/main' })).not.toEqual(folderTrustFingerprint({ ...trusted, via: 'copy', copyOf: '/other' }));
  });
  it('an older daemon\'s state keeps its old fingerprint, so earlier acknowledgements still hold', () => {
    expect(folderTrustFingerprint({ status: 'untrusted', digest: 'd', appliesFrom: 'next_turn', launchedWithProject: true })).toBe('untrusted:d:next_turn:live');
    expect(folderTrustFingerprint({ status: 'trusted' })).toBe('trusted:::');
  });
  it('an acknowledgement of one reason does not hold for another', () => {
    acknowledgeFolderTrust('/proj/w', folderTrustFingerprint(base));
    expect(isFolderTrustAcknowledged(getBannerAcks(), '/proj/w', folderTrustFingerprint({ ...base, copyMismatch: { reason: 'denied' } }))).toBe(false);
    expect(isFolderTrustAcknowledged(getBannerAcks(), '/proj/w', folderTrustFingerprint(base))).toBe(true);
  });
});

describe('isFolderTrustChanged (#9907)', () => {
  const trusted = folderTrustFingerprint({ status: 'trusted', digest: 'd1', appliesFrom: 'next_turn' });
  const untrustedPrint = folderTrustFingerprint({ status: 'untrusted', digest: 'd1', appliesFrom: 'next_turn' });

  it('is false for a folder this device never acknowledged', () => {
    expect(isFolderTrustChanged(getBannerAcks(), '/proj', trusted)).toBe(false);
    expect(isFolderTrustChanged(getBannerAcks(), null, trusted)).toBe(false);
  });

  it('is true once the acknowledged state differs, and false while it matches', () => {
    acknowledgeFolderTrust('/proj', untrustedPrint);
    expect(isFolderTrustChanged(getBannerAcks(), '/proj', trusted)).toBe(true);
    expect(isFolderTrustChanged(getBannerAcks(), '/proj', untrustedPrint)).toBe(false);
    expect(isFolderTrustChanged(getBannerAcks(), '/other', trusted)).toBe(false);
  });
});
