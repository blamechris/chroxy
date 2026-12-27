import React from 'react';
import renderer, { act, type ReactTestRenderer } from 'react-test-renderer';
import { Text, TouchableOpacity } from 'react-native';

jest.mock('../../store/connection', () => {
  const { create } = jest.requireActual('zustand');
  return { useConnectionStore: create(() => ({})) };
});

import { useConnectionStore } from '../../store/connection';
import { SessionOverview } from '../SessionOverview';
import { SessionPicker } from '../SessionPicker';

type FixtureState = Record<string, any>;
const store = useConnectionStore as unknown as {
  setState: (partial: FixtureState | ((s: FixtureState) => FixtureState)) => void;
  getState: () => FixtureState;
};
const prompt = (over: FixtureState = {}) => ({
  id: 'p1', type: 'prompt', content: 'Allow Bash?', timestamp: Date.now(),
  requestId: 'request-a', expiresAt: Date.now() + 60_000, ...over,
});
const live = (over: FixtureState = {}) => ({
  messages: [], health: 'healthy', isIdle: true, activeAgents: [], isPlanPending: false, ...over,
});
const mounted: ReactTestRenderer[] = [];

function patch(over: FixtureState) {
  act(() => store.setState((s) => ({ sessionStates: { ...s.sessionStates, a: { ...s.sessionStates.a, ...over } } })));
}

function mount() {
  let tree!: ReactTestRenderer;
  act(() => {
    tree = renderer.create(<>
      <SessionPicker onCreatePress={() => {}} />
      <SessionOverview onClose={() => {}} />
    </>);
  });
  mounted.push(tree);
  return tree;
}

function control(tree: ReactTestRenderer, role: string, name = 'Alpha') {
  return tree.root.findAllByType(TouchableOpacity).find((n) =>
    n.props.accessibilityRole === role && n.props.accessibilityLabel.startsWith(`Session ${name}`))!;
}

function expectStatus(tree: ReactTestRenderer, status: string) {
  const card = control(tree, 'button');
  expect(card.props.accessibilityLabel).toBe(`Session Alpha, ${status}`);
  expect(card.findAllByType(Text).some((n) => n.props.children === status)).toBe(true);
}

function expectWaiting(tree: ReactTestRenderer) {
  expect(control(tree, 'tab').props.accessibilityLabel).toContain('waiting for your permission');
  expectStatus(tree, 'Needs Approval');
  expect(tree.root.findAll((n) => typeof n.type === 'string'
    && n.props.testID === 'session-overview-needs-you')[0]?.props.accessibilityLabel).toBe('1 session needs you');
  expect(store.getState().sessionNotifications).toEqual([]);
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(1_000_000);
  store.setState({
    sessions: ['a', 'b'].map((sessionId, i) => ({
      sessionId, name: i === 0 ? 'Alpha' : 'Beta', createdAt: i + 1, isBusy: false, cwd: '/tmp',
    })),
    activeSessionId: 'a',
    sessionStates: { a: live(), b: live() },
    sessionNotifications: [], connectionPhase: 'connected',
    switchSession: (id: string) => store.setState((s) => ({
      activeSessionId: id,
      sessionNotifications: s.sessionNotifications.filter((n: FixtureState) => n.sessionId !== id),
    })),
    destroySession: jest.fn(), renameSession: jest.fn(), totalCost: null, costBudget: null,
  });
});

afterEach(() => {
  act(() => { for (const tree of mounted.splice(0)) tree.unmount(); });
  jest.useRealTimers();
});

it.each([true, false])('shows a live request without notification after switching away (idle=%s), including a return visit', (isIdle) => {
  const tree = mount();
  patch({ messages: [prompt()], isIdle });
  act(() => control(tree, 'tab', 'Beta').props.onPress());
  expectWaiting(tree);
  act(() => control(tree, 'button').props.onPress());
  expect(store.getState().activeSessionId).toBe('a');
  act(() => control(tree, 'tab', 'Beta').props.onPress());
  expectWaiting(tree);
});

it('keeps the approval after a notification visit clears the notification and the user switches away', () => {
  patch({ messages: [prompt()], isIdle: false });
  store.setState({ activeSessionId: 'b', sessionNotifications: [{ id: 'n1', sessionId: 'a', message: 'Allow Bash?' }] });
  const tree = mount();
  act(() => control(tree, 'button').props.onPress());
  act(() => control(tree, 'tab', 'Beta').props.onPress());
  expectWaiting(tree);
});

it.each(['allow', 'deny', 'expired'])('stops showing approval when the request is %s', (outcome) => {
  const request = prompt();
  patch({ messages: [request], isIdle: false });
  store.setState({ activeSessionId: 'b' });
  const tree = mount();
  expectWaiting(tree);
  patch({ messages: [{ ...request, ...(outcome === 'expired' ? { expiresAt: Date.now() } : { answered: outcome }) }] });
  expectStatus(tree, 'Working');
  expect(control(tree, 'tab').props.accessibilityLabel).not.toContain('waiting for your permission');
});

it('rechecks expiry on a store update even when the messages array is unchanged', () => {
  patch({ messages: [prompt()], isIdle: false });
  store.setState({ activeSessionId: 'b' });
  const tree = mount();
  expectWaiting(tree);
  act(() => jest.advanceTimersByTime(60_000));
  patch({ sessionCost: 1 });
  expectStatus(tree, 'Working');
  expect(control(tree, 'tab').props.accessibilityLabel).not.toContain('waiting for your permission');
});

it('preserves plan, notification, working, idle and crashed meanings', () => {
  store.setState({ activeSessionId: 'b' });
  const tree = mount();
  expectStatus(tree, 'Idle');
  patch({ isIdle: false });
  expectStatus(tree, 'Working');
  act(() => store.setState({ sessionNotifications: [{ id: 'n', sessionId: 'a', message: 'Question' }] }));
  expectStatus(tree, 'Needs Attention');
  patch({ isPlanPending: true });
  expectStatus(tree, 'Needs Approval');
  patch({ health: 'crashed', messages: [prompt()] });
  expectStatus(tree, 'Crashed');
});

it('restores approval when the unanswered request is replayed after reconnect without notification', () => {
  const request = prompt();
  patch({ messages: [request], isIdle: false });
  store.setState({ activeSessionId: 'b' });
  const tree = mount();
  expectWaiting(tree);
  act(() => store.setState({ connectionPhase: 'reconnecting' }));
  patch({ messages: [] });
  expectStatus(tree, 'Working');
  act(() => store.setState({ connectionPhase: 'connected' }));
  // Synthetic replay replaces history with the same still-unanswered request.
  patch({ messages: [{ ...request }] });
  expectWaiting(tree);
});

it('does not rescan unchanged history for the tab, sort selector and card subscribers', () => {
  const readType = jest.fn(() => 'response');
  const oldMessage = { id: 'old', get type() { return readType(); }, content: 'Earlier reply' };
  patch({ messages: [oldMessage, prompt()] });
  store.setState({ activeSessionId: 'b' });
  const tree = mount();
  expectWaiting(tree);
  expect(readType).toHaveBeenCalledTimes(1);
  patch({ sessionCost: 1 });
  act(() => store.setState({ activeSessionId: 'a' }));
  act(() => store.setState({ activeSessionId: 'b' }));
  expectWaiting(tree);
  expect(readType).toHaveBeenCalledTimes(1);
});
