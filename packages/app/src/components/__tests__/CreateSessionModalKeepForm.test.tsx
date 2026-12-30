import React from 'react';
import { act } from 'react';
import renderer from 'react-test-renderer';
import { Modal, Text, TextInput } from 'react-native';
import { CreateSessionModal } from '../CreateSessionModal';
import { useConnectionStore } from '../../store/connection';
import { useConnectionLifecycleStore } from '../../store/connection-lifecycle';

jest.mock('../../store/connection', () => ({
  useConnectionStore: jest.fn(),
}));

// Stand-in picker exposing its onClose so the test can drive picker Cancel.
jest.mock('../FolderBrowser', () => {
  const { TouchableOpacity, Text: T } = require('react-native');
  return {
    FolderBrowser: ({ onClose }: { onClose: () => void }) => (
      <TouchableOpacity testID="picker-cancel" onPress={onClose}>
        <T>Cancel</T>
      </TouchableOpacity>
    ),
  };
});

jest.mock('../../store/connection-lifecycle', () => ({
  useConnectionLifecycleStore: jest.fn(),
}));

let mockPhase = 'connected';
const mockUseLifecycle = useConnectionLifecycleStore as unknown as jest.Mock;
const mockUseConnectionStore = useConnectionStore as unknown as jest.Mock;
const mockFetchProviders = jest.fn();
const mockCreateSession = jest.fn();
const components: renderer.ReactTestRenderer[] = [];

function cleanup() {
  act(() => {
    for (const component of components.splice(0)) {
      component.unmount();
    }
  });
}

// onClose is only a mock: it does not unmount the modal or cancel its provider timer.
afterEach(cleanup);

beforeEach(() => {
  jest.clearAllMocks();
  mockPhase = 'connected';
  mockUseLifecycle.mockImplementation((selector: any) => selector({ connectionPhase: mockPhase }));
  mockCreateSession.mockReturnValue(true);
  mockUseConnectionStore.mockImplementation((selector: any) =>
    selector({
      availableProviders: [],
      fetchProviders: mockFetchProviders,
      createSession: mockCreateSession,
      sessions: [],
    }),
  );
});

function render(onClose = jest.fn()) {
  let component: renderer.ReactTestRenderer;
  act(() => {
    component = renderer.create(<CreateSessionModal visible onClose={onClose} />);
  });
  components.push(component!);
  const rerender = (visible = true) =>
    act(() => {
      component!.update(<CreateSessionModal visible={visible} onClose={onClose} />);
    });
  return { root: component!.root, onClose, rerender };
}

const pressText = (root: renderer.ReactTestInstance, label: string) => {
  const btn = root.findAll(
    (n) =>
      typeof n.props.onPress === 'function' &&
      n.findAllByType(Text).some((t) => t.props.children === label),
  )[0];
  act(() => btn.props.onPress());
};

const fill = (root: renderer.ReactTestInstance) => {
  act(() => root.findByProps({ testID: 'session-name-input' }).props.onChangeText('my session'));
  act(() => root.findByProps({ testID: 'cwd-input' }).props.onChangeText('/work/proj'));
};

const value = (root: renderer.ReactTestInstance, id: string) =>
  root.findAllByType(TextInput).find((n) => n.props.testID === id)!.props.value;

describe('CreateSessionModal keeps the form (#9952)', () => {
  it('test cleanup cancels every mounted modal\'s pending provider timeout (#10209)', () => {
    jest.useFakeTimers();
    const setTimeoutSpy = jest.spyOn(global, 'setTimeout');
    const clearTimeoutSpy = jest.spyOn(global, 'clearTimeout');
    try {
      render();
      render();
      // React Native also schedules timers; isolate the modal's 5s provider requests.
      const providerTimers = setTimeoutSpy.mock.calls.flatMap(([, delay], index) =>
        delay === 5000 ? [setTimeoutSpy.mock.results[index].value] : [],
      );
      expect(providerTimers).toHaveLength(2);

      cleanup();

      for (const timer of providerTimers) {
        expect(clearTimeoutSpy).toHaveBeenCalledWith(timer);
      }
    } finally {
      cleanup();
      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
      jest.useRealTimers();
    }
  });

  it('modal close request during Browse returns to the populated form, like picker Cancel', () => {
    const { root, onClose } = render();
    fill(root);
    pressText(root, 'Browse');
    expect(root.findAllByProps({ testID: 'picker-cancel' }).length).toBeGreaterThan(0);

    act(() => root.findByType(Modal).props.onRequestClose());

    expect(onClose).not.toHaveBeenCalled();
    expect(root.findAllByProps({ testID: 'picker-cancel' })).toHaveLength(0);
    expect(value(root, 'session-name-input')).toBe('my session');
    expect(value(root, 'cwd-input')).toBe('/work/proj');
  });

  it('picker Cancel also returns to the populated form', () => {
    const { root, onClose } = render();
    fill(root);
    pressText(root, 'Browse');
    act(() => root.findAllByProps({ testID: 'picker-cancel' })[0].props.onPress());
    expect(onClose).not.toHaveBeenCalled();
    expect(value(root, 'cwd-input')).toBe('/work/proj');
  });

  it('a later form-level cancel (modal close request or Cancel button) still resets and closes', () => {
    const { root, onClose } = render();
    fill(root);
    pressText(root, 'Browse');
    act(() => root.findByType(Modal).props.onRequestClose());
    act(() => root.findByType(Modal).props.onRequestClose());
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(value(root, 'session-name-input')).toBe('');
    expect(value(root, 'cwd-input')).toBe('');
    expect(mockCreateSession).not.toHaveBeenCalled();
  });

  it('explicit Cancel closes and resets without sending', () => {
    const { root, onClose } = render();
    fill(root);
    pressText(root, 'Cancel');
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(value(root, 'cwd-input')).toBe('');
    expect(mockCreateSession).not.toHaveBeenCalled();
  });

  it('a create that was not sent keeps the form open and populated with a visible reason', () => {
    mockCreateSession.mockReturnValue(false);
    const { root, onClose } = render();
    fill(root);
    pressText(root, 'Create');

    expect(mockCreateSession).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(value(root, 'session-name-input')).toBe('my session');
    expect(value(root, 'cwd-input')).toBe('/work/proj');
    const err = root.findByProps({ testID: 'create-session-error' });
    expect(err.props.accessibilityRole).toBe('alert');
    expect(err.props.children).toMatch(/not connected/i);
    expect(err.props.children).toMatch(/not created/i);
  });

  it('retry after recovery sends exactly once more, with no automatic resend, then closes', () => {
    jest.useFakeTimers();
    try {
      mockCreateSession.mockReturnValueOnce(false).mockReturnValue(true);
      mockPhase = 'disconnected';
      const { root, onClose, rerender } = render();
      fill(root);
      pressText(root, 'Create');
      expect(mockCreateSession).toHaveBeenCalledTimes(1);

      mockPhase = 'connected';
      rerender();
      act(() => { jest.runOnlyPendingTimers(); });
      act(() => { jest.advanceTimersByTime(10000); });
      expect(mockCreateSession).toHaveBeenCalledTimes(1);
      expect(onClose).not.toHaveBeenCalled();

      pressText(root, 'Create');
      expect(mockCreateSession).toHaveBeenCalledTimes(2);
      expect(mockCreateSession.mock.calls[1][0]).toMatchObject({ name: 'my session', cwd: '/work/proj' });
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(value(root, 'cwd-input')).toBe('');
      expect(root.findAllByProps({ testID: 'create-session-error' })).toHaveLength(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('clears a stale error when the connection returns to connected with the form open', () => {
    mockCreateSession.mockReturnValue(false);
    mockPhase = 'disconnected';
    const { root, rerender } = render();
    fill(root);
    pressText(root, 'Create');
    expect(root.findAllByProps({ testID: 'create-session-error' }).length).toBeGreaterThan(0);

    mockPhase = 'connected';
    rerender();
    expect(root.findAllByProps({ testID: 'create-session-error' })).toHaveLength(0);
    expect(value(root, 'cwd-input')).toBe('/work/proj');
  });

  it('clears a stale error when the modal becomes visible again', () => {
    mockCreateSession.mockReturnValue(false);
    mockPhase = 'disconnected';
    const { root, rerender } = render();
    fill(root);
    pressText(root, 'Create');
    expect(root.findAllByProps({ testID: 'create-session-error' }).length).toBeGreaterThan(0);

    rerender(false);
    rerender(true);
    expect(root.findAllByProps({ testID: 'create-session-error' })).toHaveLength(0);
  });

  it('a sent create closes and resets (control)', () => {
    const { root, onClose } = render();
    fill(root);
    pressText(root, 'Create');
    expect(mockCreateSession).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(value(root, 'session-name-input')).toBe('');
    expect(root.findAllByProps({ testID: 'create-session-error' })).toHaveLength(0);
  });
});
