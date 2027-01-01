import React from 'react';
import { Text } from 'react-native';
import renderer, { act } from 'react-test-renderer';
import { PermissionPill } from '../../components/PermissionDetail';
import { HistoryScreen } from '../../screens/HistoryScreen';
import { SettingsScreen } from '../../screens/SettingsScreen';
import { useConnectionStore } from '../../store/connection';
import { useConnectionLifecycleStore } from '../../store/connection-lifecycle';

jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('@react-navigation/native', () => ({ useNavigation: () => ({}) }));
jest.mock('../../hooks/useBiometricLock', () => ({
  isBiometricAvailable: async () => false,
  getBiometricEnabled: async () => false,
}));

// Most previews append three dots outside the limit. Settings reserves space for them.
function examples(limit: number, cut = limit, prefix = '') {
  const fill = (n: number) => prefix.padEnd(n, 'a');
  return [
    [fill(limit - 2) + '😀', fill(limit - 2) + '😀'],
    [fill(cut - 2) + '😀more', fill(cut - 2) + '😀...'],
    [fill(cut - 1) + '😀more', fill(cut - 1) + '...'],
    [fill(cut) + '😀more', fill(cut) + '...'],
    [fill(limit + 1), fill(cut) + '...'],
  ] as const;
}

let tree: renderer.ReactTestRenderer;
async function render(element: React.ReactElement) {
  await act(async () => { tree = renderer.create(element); });
  return tree.root.findAllByType(Text).map(node => React.Children.toArray(node.props.children).join(''));
}

describe('UTF-16 preview boundaries (#10374)', () => {
  const original = useConnectionStore.getState();
  const originalUrl = useConnectionLifecycleStore.getState().wsUrl;
  afterEach(() => {
    act(() => tree?.unmount());
    useConnectionStore.setState({
      conversationHistory: original.conversationHistory,
      fetchConversationHistory: original.fetchConversationHistory,
      clearSearchResults: original.clearSearchResults,
    });
    useConnectionLifecycleStore.setState({ wsUrl: originalUrl });
  });

  for (const [tool, key, limit] of [
    ['Bash', 'command', 40], ['WebSearch', 'query', 30],
    ['Task', 'prompt', 30], ['Task', 'description', 30],
  ] as const) {
    it.each(examples(limit))(`${tool} ${key} pill %#`, async (input, expected) => {
      const text = await render(<PermissionPill message={{
        id: 'p', type: 'prompt', requestId: 'r', content: tool, timestamp: 1,
        answered: 'allow', tool, toolInput: { [key]: input },
      }} onExpand={jest.fn()} />);
      const summary = `${tool}(${expected})`;
      expect(text.join(' ')).toContain(summary);
      const accessibilityLabel = `Allowed: ${summary}. Tap to expand.`;
      expect(tree.root.findAllByProps({ accessibilityLabel }).length).toBeGreaterThan(0);
    });
  }

  it.each(examples(80))('History row and Resume label %#', async (preview, expected) => {
    useConnectionStore.setState({
      conversationHistory: [{
        conversationId: 'item', project: null, projectName: 'Sample', cwd: null,
        modifiedAt: '', modifiedAtMs: 1, sizeBytes: 1, preview,
      }],
      fetchConversationHistory: jest.fn(),
      clearSearchResults: jest.fn(),
    });
    expect(await render(<HistoryScreen />)).toContain(expected);
    const accessibilityLabel = `Resume conversation: ${expected}`;
    expect(tree.root.findAllByProps({ accessibilityLabel }).length).toBeGreaterThan(0);
    expect(useConnectionStore.getState().conversationHistory[0].preview).toBe(preview);
  });

  it.each(examples(40, 37, 'wss://example.invalid/'))('Settings server label %#', async (wsUrl, expected) => {
    useConnectionLifecycleStore.setState({ wsUrl });
    expect(await render(<SettingsScreen />)).toContain(expected);
    expect(useConnectionLifecycleStore.getState().wsUrl).toBe(wsUrl);
  });
});
