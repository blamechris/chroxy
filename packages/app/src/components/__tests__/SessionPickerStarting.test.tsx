/** #9689 — a starting session's pill says Starting… as text, and its hint carries the sentence. */
import React from 'react';
import renderer, { act, type ReactTestRenderer } from 'react-test-renderer';
import { Text, TouchableOpacity } from 'react-native';
import { SESSION_STARTING_REASON, SESSION_STARTING_TEXT } from '@chroxy/store-core';

jest.mock('../../store/connection', () => {
  const { create } = jest.requireActual('zustand');
  return { useConnectionStore: create(() => ({})) };
});

import { useConnectionStore } from '../../store/connection';
import { SessionPicker } from '../SessionPicker';

const store = useConnectionStore as unknown as { setState: (p: Record<string, any>) => void };
const sess = (sessionId: string, starting = false) => ({ sessionId, name: `Name ${sessionId}`, createdAt: 1, isBusy: false, model: null, cwd: '/tmp', provider: 'claude-sdk', worktree: true, ...(starting ? { starting: true } : {}) });
let tree: ReactTestRenderer;

function mount(starting: boolean) {
  store.setState({
    sessions: [sess('s1'), sess('s2', starting)],
    activeSessionId: 's1',
    sessionStates: {},
    sessionNotifications: [],
    switchSession: jest.fn(), destroySession: jest.fn(), renameSession: jest.fn(),
  });
  act(() => { tree = renderer.create(<SessionPicker onCreatePress={() => {}} />); });
}
afterEach(() => { act(() => tree.unmount()); });
const tab = (id: string) => tree.root.findAllByType(TouchableOpacity)
  .find((t) => t.props.accessibilityRole === 'tab' && String(t.props.accessibilityLabel).startsWith(`Session Name ${id}`))!;
const textsIn = (id: string) => tab(id).findAllByType(Text).map((t) => [t.props.children].flat().join(''));

describe('starting session pill (#9689)', () => {
  it('shows Starting… on the pill and describes why it cannot be opened', () => {
    mount(true);
    expect(textsIn('s2')).toContain(SESSION_STARTING_TEXT);
    expect(tab('s2').props.accessibilityHint).toContain(SESSION_STARTING_REASON);
    expect(tab('s2').props.accessibilityState.disabled).toBe(true);
    expect(textsIn('s1')).not.toContain(SESSION_STARTING_TEXT);
  });
  it('gives the name the badges\' width while starting: no provider or worktree badge on the pill', () => {
    mount(true);
    expect(textsIn('s2')).toEqual([`Name s2`, SESSION_STARTING_TEXT]);
    expect(tab('s2').props.accessibilityLabel).toMatch(/provider/);
    expect(textsIn('s1')).toEqual(expect.arrayContaining(['Name s1', 'W']));
  });
  it('shows nothing once it has started, and the badges are back', () => {
    mount(false);
    expect(textsIn('s2')).not.toContain(SESSION_STARTING_TEXT);
    expect(textsIn('s2')).toContain('W');
    expect(tab('s2').props.accessibilityHint ?? '').not.toContain(SESSION_STARTING_REASON);
  });
});
