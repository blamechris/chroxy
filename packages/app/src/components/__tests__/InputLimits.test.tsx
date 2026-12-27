/**
 * #9797 — the phone's New Session name and folder inputs and the two Rename
 * fields stop at the daemon's limits, taken from the one definition in
 * @chroxy/protocol (a hard-coded 200/4096 here would not notice the schemas
 * and the inputs drifting apart).
 */
import React from 'react';
import renderer, { act, type ReactTestRenderer } from 'react-test-renderer';
import { Alert, TextInput } from 'react-native';
import { SESSION_NAME_MAX_LENGTH, FOLDER_PATH_MAX_LENGTH } from '@chroxy/protocol';

jest.mock('../../store/connection', () => {
  const { create } = jest.requireActual('zustand');
  return { useConnectionStore: create(() => ({})) };
});
jest.mock('../FolderBrowser', () => ({ FolderBrowser: () => null }));

import { useConnectionStore } from '../../store/connection';
import { CreateSessionModal } from '../CreateSessionModal';
import { SessionPicker } from '../SessionPicker';
import { SessionOverview } from '../SessionOverview';

const store = useConnectionStore as unknown as { setState: (s: Record<string, unknown>) => void };

const mounted: ReactTestRenderer[] = [];
function mount(el: React.ReactElement): ReactTestRenderer {
  let tree!: ReactTestRenderer;
  act(() => {
    tree = renderer.create(el);
  });
  mounted.push(tree);
  return tree;
}

beforeEach(() => {
  jest.useFakeTimers();
  store.setState({
    availableProviders: [],
    fetchProviders: jest.fn(),
    createSession: jest.fn(),
    sessions: [{ sessionId: 's1', name: 'Alpha', createdAt: 1, isBusy: false, model: null, cwd: '/tmp' }],
    activeSessionId: 's1',
    sessionStates: { s1: { messages: [], health: 'healthy', isIdle: true, activeAgents: [], isPlanPending: false } },
    sessionNotifications: [],
    switchSession: jest.fn(),
    destroySession: jest.fn(),
    renameSession: jest.fn(),
    totalCost: null,
    costBudget: null,
  });
});
afterEach(() => {
  act(() => {
    for (const t of mounted.splice(0)) t.unmount();
  });
  jest.restoreAllMocks();
  jest.useRealTimers();
});

/** Long-press the first session control, take the Alert's Rename button, press it. */
function openRename(tree: ReactTestRenderer) {
  const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  const target = tree.root.findAll((n) => typeof n.props.onLongPress === 'function')[0]!;
  act(() => {
    target.props.onLongPress();
  });
  const buttons = alert.mock.calls[0]![2] as Array<{ text: string; onPress?: () => void }>;
  act(() => {
    buttons.find((b) => b.text === 'Rename')!.onPress!();
  });
}

describe('mobile inputs use the protocol limits (#9797)', () => {
  it('New Session: the name input stops at SESSION_NAME_MAX_LENGTH', () => {
    const tree = mount(<CreateSessionModal visible onClose={jest.fn()} />);
    expect(tree.root.findByProps({ testID: 'session-name-input' }).props.maxLength).toBe(SESSION_NAME_MAX_LENGTH);
  });

  it('New Session: the folder input stops at FOLDER_PATH_MAX_LENGTH', () => {
    const tree = mount(<CreateSessionModal visible onClose={jest.fn()} />);
    expect(tree.root.findByProps({ testID: 'cwd-input' }).props.maxLength).toBe(FOLDER_PATH_MAX_LENGTH);
  });

  it('tab strip Rename: the field stops at SESSION_NAME_MAX_LENGTH', () => {
    const tree = mount(<SessionPicker onCreatePress={() => {}} />);
    openRename(tree);
    const input = tree.root.findAllByType(TextInput).find((i) => i.props.accessibilityLabel === 'Session name')!;
    expect(input.props.maxLength).toBe(SESSION_NAME_MAX_LENGTH);
  });

  it('session overview Rename: the field stops at SESSION_NAME_MAX_LENGTH', () => {
    const tree = mount(<SessionOverview onClose={() => {}} />);
    openRename(tree);
    const input = tree.root.findAllByType(TextInput).find((i) => i.props.accessibilityLabel === 'Session name')!;
    expect(input.props.maxLength).toBe(SESSION_NAME_MAX_LENGTH);
  });
});
