/**
 * #9906 — the functions the session screen's notices bar counts from, which the
 * background-progress and notification banners render from. Synthetic fixtures only.
 */
import { selectBackgroundBusySessions } from '../BackgroundSessionProgress';
import { sessionNotificationsNotice } from '../SessionNotificationBanner';
import type { SessionNotification } from '../../store/types';

type Sessions = Parameters<typeof selectBackgroundBusySessions>[0];
type States = Parameters<typeof selectBackgroundBusySessions>[2];

const session = (sessionId: string, name: string) => ({ sessionId, name }) as unknown as Sessions[number];
const activity = (state: string, detail?: string) =>
  ({ activityState: { state, detail, startedAt: 1000 } }) as unknown as States[string];

describe('selectBackgroundBusySessions', () => {
  it('lists the other sessions that are not idle, never the active one', () => {
    const sessions = [session('a', 'Active'), session('b', 'Busy'), session('c', 'Idle'), session('d', 'Waits'), session('e', 'NoState')];
    const states = { a: activity('busy'), b: activity('busy', 'Writing x.ts'), c: activity('idle'), d: activity('waiting', 'Edit permission') } as States;
    const out = selectBackgroundBusySessions(sessions, 'a', states);
    expect(out.map((s) => [s.sessionId, s.label, s.state])).toEqual([
      ['b', 'Writing x.ts', 'busy'],
      ['d', 'Waiting: Edit permission', 'waiting'],
    ]);
  });
});

let n = 0;
const note = (eventType: SessionNotification['eventType'], sessionName: string): SessionNotification => {
  n += 1;
  return { id: `n${n}`, sessionId: `s${n}`, sessionName, eventType, message: '', timestamp: n };
};

describe('sessionNotificationsNotice', () => {
  it('is null without notifications', () => {
    expect(sessionNotificationsNotice([])).toBeNull();
  });

  it('names the latest request that needs the owner, as an action, counting every notification', () => {
    const out = sessionNotificationsNotice([note('permission', 'Alpha'), note('completed', 'Beta'), note('question', 'Gamma'), note('error', 'Delta')]);
    expect(out).toEqual({ severity: 'action', label: 'Gamma has a question', rows: 4 });
  });

  it('falls back to an error as a warning, then to the latest finish as information', () => {
    expect(sessionNotificationsNotice([note('completed', 'Beta'), note('error', 'Delta')])).toEqual({ severity: 'warning', label: 'Delta error', rows: 2 });
    expect(sessionNotificationsNotice([note('completed', 'Beta'), note('completed', 'Zeta')])).toEqual({ severity: 'info', label: 'Zeta finished', rows: 2 });
  });
});
