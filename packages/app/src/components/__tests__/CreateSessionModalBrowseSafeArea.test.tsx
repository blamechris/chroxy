import React from 'react';
import { act } from 'react';
import renderer from 'react-test-renderer';
import { StyleSheet, Text } from 'react-native';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';
import { CreateSessionModal } from '../CreateSessionModal';
import { useConnectionStore } from '../../store/connection';

jest.mock('../../store/connection', () => ({
  useConnectionStore: jest.fn(),
}));

jest.mock('../FolderBrowser', () => ({
  FolderBrowser: () => null,
}));

const mockUseConnectionStore = useConnectionStore as unknown as jest.Mock;

// Stable identities: the modal's open-effect depends on them.
const mockFetchProviders = jest.fn();
const mockCreateSession = jest.fn();

beforeEach(() => {
  mockUseConnectionStore.mockImplementation((selector: any) =>
    selector({
      availableProviders: [],
      fetchProviders: mockFetchProviders,
      createSession: mockCreateSession,
      sessions: [],
    }),
  );
});

function openBrowseSheet(insets: { top: number; bottom: number; left: number; right: number } | null) {
  let component: renderer.ReactTestRenderer;
  const tree = <CreateSessionModal visible onClose={jest.fn()} />;
  act(() => {
    component = renderer.create(
      insets ? (
        <SafeAreaInsetsContext.Provider value={insets}>{tree}</SafeAreaInsetsContext.Provider>
      ) : (
        tree
      ),
    );
  });
  const browse = component!.root.findAll(
    (n) =>
      typeof n.props.onPress === 'function' &&
      n.findAllByType(Text).some((t) => t.props.children === 'Browse'),
  )[0];
  act(() => {
    browse.props.onPress();
  });
  return component!;
}

describe('CreateSessionModal Browse directory sheet safe area (#9624)', () => {
  it('insets the sheet below the status bar / Dynamic Island', () => {
    const component = openBrowseSheet({ top: 59, bottom: 34, left: 0, right: 0 });
    const sheet = component.root.findByProps({ testID: 'browse-directory-sheet' });
    const style = StyleSheet.flatten(sheet.props.style);
    expect(style.marginTop).toBe(59);
    expect(style.marginBottom).toBe(34);
    // The browse branch has no centering wrapper: the card must fill the
    // height (so FolderBrowser's flex:1 list stays inside it) and centre itself.
    expect(style.flex).toBe(1);
    expect(style.alignSelf).toBe('center');
  });

  it('adds no extra inset when the safe area is zero', () => {
    const component = openBrowseSheet({ top: 0, bottom: 0, left: 0, right: 0 });
    const sheet = component.root.findByProps({ testID: 'browse-directory-sheet' });
    const style = StyleSheet.flatten(sheet.props.style);
    expect(style.marginTop ?? 0).toBe(0);
  });
});
