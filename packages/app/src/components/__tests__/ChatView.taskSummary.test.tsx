import React from 'react';
import renderer, { act } from 'react-test-renderer';
import { AccessibilityInfo, FlatList, Text } from 'react-native';
import { isHiddenInCompactMode } from '@chroxy/store-core';
import { ChatView } from '../ChatView';
import { selectChatMessages } from '../../screens/selectChatMessages';
import { _testMessageHandler, selectMessages, selectStreamingMessageId, useConnectionStore } from '../../store/connection';
import { resetAllHandlerState } from '../../store/message-handler';
import { createEmptySessionState } from '../../store/utils';
import { createMockConnectionContext } from '../../test-utils/mock-connection-context';

jest.mock('../../notifications', () => ({ registerForPushNotifications: jest.fn() }));

const noop = () => {};
const sessionId = 'task-summary';
let tree: renderer.ReactTestRenderer;

// Follow SessionScreen's Chat tab through grouping and both disclosure buttons.
function Feed() {
  const messages = useConnectionStore(selectMessages);
  const streamingMessageId = useConnectionStore(selectStreamingMessageId);
  const scrollViewRef = React.useRef<FlatList<unknown>>(null);
  const isSelectingRef = React.useRef(false);
  return (
    <ChatView
      messages={selectChatMessages(messages, { chatFilterCompact: false, isHiddenInCompactMode })}
      streamingMessageId={streamingMessageId}
      scrollViewRef={scrollViewRef}
      claudeReady
      isCliMode={false}
      isSelecting={false}
      isSelectingRef={isSelectingRef}
      selectedIds={new Set()}
      onToggleSelection={noop}
      onSelectOption={noop}
    />
  );
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.spyOn(AccessibilityInfo, 'addEventListener').mockReturnValue({ remove: noop } as never);
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
  _testMessageHandler.setContext(createMockConnectionContext());
  useConnectionStore.setState({
    activeSessionId: sessionId,
    sessionStates: { [sessionId]: { ...createEmptySessionState(), streamingMessageId: 'pending' } },
  });
  act(() => { tree = renderer.create(<Feed />); });
});

afterEach(() => {
  act(() => tree.unmount());
  useConnectionStore.setState({ activeSessionId: null, sessionStates: {} });
  resetAllHandlerState();
  _testMessageHandler.clearContext();
  jest.restoreAllMocks();
  jest.useRealTimers();
});

function receive(frame: Record<string, unknown>) {
  act(() => { _testMessageHandler.handle({ sessionId, ...frame }); });
}

function press(testID: string) {
  act(() => { tree.root.findByProps({ testID }).props.onPress(); });
}

const visibleText = () => tree.root.findAllByType(Text).map(node => node.props.children).join(' ');

it('shows the extracted command as a pending Task child finishes streaming its input (#8810)', () => {
  receive({ type: 'tool_start', tool: 'Task', messageId: 'task-row', toolUseId: 'parent', input: null });
  function child(eventType: string, payload: Record<string, unknown>) {
    receive({ type: 'agent_event', parentToolUseId: 'parent', eventType, payload: { toolUseId: 'child', ...payload } });
  }
  child('tool_start', { tool: 'Bash', input: null });
  press('activity-group-header');
  press('activity-entry-task-row');
  const testID = 'child-agent-tool-input-child';
  expect(tree.root.findAllByProps({ testID })).toHaveLength(0);
  // The incomplete JSON already contains the command. Only the closing brace
  // lets the summary select that field over the earlier description.
  for (const partialJson of ['{"description":"Other label",', '"command":"Blue orchard"', '}']) {
    child('tool_input_delta', { partialJson });
  }
  expect(tree.root.findByProps({ testID }).props.children).toBe('Blue orchard');
  expect(visibleText()).not.toContain('"command"');
  expect(tree.root.findByProps({ testID: 'child-agent-tool-pulse-child' })).toBeTruthy();
});

it('retains ordinary pending input and keeps streamed question data out of activity rows', () => {
  receive({ type: 'tool_start', tool: 'Read', messageId: 'read-row', toolUseId: 'read', input: { file_path: 'Orchard' } });
  receive({ type: 'tool_start', tool: 'AskUserQuestion', messageId: 'ask-row', toolUseId: 'ask', input: null });
  const partialJson = '{"questions":[{"question":"Synthetic choice"}]}';
  receive({ type: 'tool_input_delta', toolUseId: 'ask', partialJson });
  expect(selectMessages(useConnectionStore.getState()).find(m => m.toolUseId === 'ask')?.toolInputPartial).toBe(partialJson);
  press('activity-group-header');
  expect(visibleText()).not.toMatch(/"questions"|Synthetic choice/);
  press('activity-entry-read-row');
  press('activity-entry-ask-row');
  const read = tree.root.findByProps({ testID: 'activity-entry-read-row' });
  expect(read.findByProps({ selectable: true }).props.children).toContain('Orchard');
  expect(visibleText()).not.toMatch(/"questions"|Synthetic choice/);
});
