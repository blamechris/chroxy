import type { ServerError } from '../../store/types';
import { restoreFailureAckKey } from '../bannerAcks';
import {
  MAX_VISIBLE_ERROR_BANNERS,
  RESTORE_ID_CHARS,
  disambiguateRestoreFailures,
  groupServerErrors,
  parseRestoreFailure,
  restoreSummaryText,
  visibleErrorGroups,
} from '../serverErrorGroups';

let n = 0;
function err(message: string, over: Partial<ServerError> = {}): ServerError {
  n += 1;
  return { id: `e${n}`, category: 'general', message, recoverable: true, timestamp: n, ...over };
}
function restoreErr(sessionId: string, name: string, reason = 'has no native locator; create a new session explicitly'): ServerError {
  return err(`Failed to restore ${name}: ${reason}`, { category: 'session', sessionId, errorCode: 'MISSING_LOCATOR' });
}

describe('server restore snapshots (#9956)', () => {
  const summary = () => err('Failed to restore 27 sessions: Their history is kept.', {
    sessionId: 'restore-summary-synthetic', errorCode: 'RESTORE_FAILURES_SUMMARY',
  });

  it('keeps the server count text separate from live failures', () => {
    const notice = summary();
    const groups = groupServerErrors([notice, restoreErr('s1', 'Live')], {});
    expect(groups.map((g) => g.message)).toEqual([
      'Failed to restore Live: has no native locator; create a new session explicitly', notice.message,
    ]);
    expect(groups.every((g) => g.count === 1 && g.kind === 'message')).toBe(true);
  });

  it('preserves ambiguous legacy text without parsing numbers or deriving totals', () => {
    const notice = { ...summary(), errorCode: undefined };
    const namedSession = { ...restoreErr('real-session', '27 sessions'), errorCode: undefined };
    const groups = groupServerErrors([notice, namedSession, restoreErr('live', 'Live')], {});
    expect(groups.map((g) => g.message)).toEqual([
      restoreErr('live', 'Live').message, namedSession.message, notice.message,
    ]);
    expect(groups.every((g) => g.kind === 'message' && g.count === 1)).toBe(true);
  });

  it('coalesces identical legacy text only for the same acknowledgement identity', () => {
    const notice = { ...summary(), errorCode: undefined };
    const groups = groupServerErrors([notice, { ...notice, id: 'reconnect' }, { ...notice, id: 'another', sessionId: 'real-session' }], {});
    expect(groups).toHaveLength(2);
    expect(groups.map((g) => g.count)).toEqual([1, 1]);
  });
});

describe('parseRestoreFailure (#9905)', () => {
  it('splits the store-core wording into name and full reason', () => {
    expect(parseRestoreFailure('Failed to restore Codex: has no native locator; create a new session explicitly')).toEqual({
      name: 'Codex',
      reason: 'has no native locator; create a new session explicitly',
    });
  });

  it('keeps later colons in the reason', () => {
    expect(parseRestoreFailure('Failed to restore A: spawn failed: ENOENT')).toEqual({ name: 'A', reason: 'spawn failed: ENOENT' });
  });

  it('falls back to the whole text as the name when there is no reason', () => {
    expect(parseRestoreFailure('Failed to restore A')).toEqual({ name: 'A', reason: '' });
  });
});

describe('groupServerErrors (#9905)', () => {
  it('collapses restore failures into one summary, one entry per session, with each full reason', () => {
    const errors = [
      restoreErr('s1', 'Codex'),
      restoreErr('s2', 'Codex'),
      restoreErr('s3', 'Codex'),
      restoreErr('s4', 'Alpha', 'missing API key'),
      restoreErr('s5', 'Beta'),
    ];
    const groups = groupServerErrors(errors, {});
    expect(groups).toHaveLength(1);
    expect(groups[0].kind).toBe('restore-summary');
    expect(groups[0].message).toBe('5 sessions could not be restored');
    expect(groups[0].members.map((e) => e.id)).toEqual(errors.map((e) => e.id));
    expect(groups[0].restoreFailures.map((f) => [f.sessionId, f.name, f.reason])).toEqual([
      ['s1', 'Codex', 'has no native locator; create a new session explicitly'],
      ['s2', 'Codex', 'has no native locator; create a new session explicitly'],
      ['s3', 'Codex', 'has no native locator; create a new session explicitly'],
      ['s4', 'Alpha', 'missing API key'],
      ['s5', 'Beta', 'has no native locator; create a new session explicitly'],
    ]);
  });

  // #9906: same-named entries get a short session id so they can be told apart.
  it('adds a short session id to restore failures whose names collide, and only to those', () => {
    const errors = [
      restoreErr('3f9a12c4-aaaa-bbbb', 'Codex'),
      restoreErr('77e0c1d9-cccc-dddd', 'Codex'),
      restoreErr('s4', 'Alpha', 'missing API key'),
    ];
    const items = groupServerErrors(errors, {})[0].restoreFailures;
    expect(items.map((f) => [f.name, f.disambiguator])).toEqual([
      ['Codex', '3f9a12c4'],
      ['Codex', '77e0c1d9'],
      ['Alpha', undefined],
    ]);
    expect(RESTORE_ID_CHARS).toBe(8);
  });

  it('falls back to the position when a colliding entry has no session id', () => {
    const items = disambiguateRestoreFailures([
      { key: 'k1', name: 'Codex', reason: 'r' },
      { key: 'k2', name: 'Codex', reason: 'r' },
      { key: 'k3', name: 'Beta', reason: 'r' },
    ]);
    expect(items.map((f) => f.disambiguator)).toEqual(['#1', '#2', undefined]);
  });

  it('counts a session that failed twice with the same text once, but keeps both errors as members', () => {
    const errors = [restoreErr('s1', 'A'), restoreErr('s2', 'B'), restoreErr('s1', 'A')];
    const [group] = groupServerErrors(errors, {});
    expect(group.count).toBe(2);
    expect(group.members).toHaveLength(3);
  });

  it('shows a single failed session as its own message, not a summary', () => {
    const one = restoreErr('s1', 'Codex');
    const groups = groupServerErrors([one], {});
    expect(groups).toHaveLength(1);
    expect(groups[0].kind).toBe('message');
    expect(groups[0].message).toBe(one.message);
  });

  it('leaves out restore failures this device already dismissed', () => {
    const a = restoreErr('s1', 'A');
    const b = restoreErr('s2', 'B');
    const c = restoreErr('s3', 'C');
    const dismissed = { [restoreFailureAckKey(a)!]: true as const, [restoreFailureAckKey(b)!]: true as const };
    const groups = groupServerErrors([a, b, c], dismissed);
    expect(groups).toHaveLength(1);
    expect(groups[0].kind).toBe('message');
    expect(groups[0].members).toEqual([c]);
    expect(groupServerErrors([a, b], dismissed)).toEqual([]);
  });

  it('collapses other errors with identical text into one group with a count', () => {
    const errors = [err('Rate limited'), err('Disk full'), err('Rate limited'), err('Rate limited')];
    const groups = groupServerErrors(errors, {});
    const rate = groups.find((g) => g.message === 'Rate limited')!;
    expect(groups).toHaveLength(2);
    expect(rate.count).toBe(3);
    expect(rate.members.map((e) => e.id)).toEqual([errors[0].id, errors[2].id, errors[3].id]);
    expect(groups.find((g) => g.message === 'Disk full')!.count).toBe(1);
  });

  it('styles a group as an error when any member is not recoverable', () => {
    const groups = groupServerErrors([err('Boom'), err('Boom', { recoverable: false })], {});
    expect(groups[0].recoverable).toBe(false);
    expect(groupServerErrors([err('Fine')], {})[0].recoverable).toBe(true);
  });

  it('orders groups newest first by their latest error', () => {
    const errors = [err('old'), restoreErr('s1', 'A'), restoreErr('s2', 'B'), err('newest')];
    expect(groupServerErrors(errors, {}).map((g) => g.message)).toEqual(['newest', '2 sessions could not be restored', 'old']);
    const again = [...errors, err('old')];
    expect(groupServerErrors(again, {}).map((g) => g.message)).toEqual(['old', 'newest', '2 sessions could not be restored']);
  });

  it('orders an unrecoverable group before newer recoverable ones', () => {
    const errors = [err('fatal', { recoverable: false }), err('minor 1'), err('minor 2')];
    expect(groupServerErrors(errors, {}).map((g) => g.message)).toEqual(['fatal', 'minor 2', 'minor 1']);
    const { visible, hidden } = visibleErrorGroups(groupServerErrors(errors, {}), false);
    expect(visible.map((g) => g.message)).toContain('fatal');
    expect(hidden).toBe(1);
  });

  it('uses singular wording for one session', () => {
    expect(restoreSummaryText(1)).toBe('1 session could not be restored');
    expect(restoreSummaryText(4)).toBe('4 sessions could not be restored');
  });
});

describe('visibleErrorGroups (#9905)', () => {
  const groups = groupServerErrors([err('a'), err('b'), err('c'), err('d')], {});

  it(`shows at most ${MAX_VISIBLE_ERROR_BANNERS} and counts the rest`, () => {
    const { visible, hidden } = visibleErrorGroups(groups, false);
    expect(visible.map((g) => g.message)).toEqual(['d', 'c']);
    expect(hidden).toBe(2);
  });

  it('shows everything when asked', () => {
    expect(visibleErrorGroups(groups, true)).toEqual({ visible: groups, hidden: 0 });
  });

  it('hides nothing at or under the cap', () => {
    expect(visibleErrorGroups(groups.slice(0, 2), false).hidden).toBe(0);
  });
});
