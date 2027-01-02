import React from 'react';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import renderer, { act } from 'react-test-renderer';
import { Alert, Text, View } from 'react-native';
import ts from 'typescript';
import { HintPressable } from '../../components/HintPressable';
import { sessionDeleteWarning } from '../../utils/sessionDeleteWarning';

jest.mock('../../utils/haptics', () => ({ hapticLight: jest.fn() }));

// Like SessionScreenComposerRuntime, render the production caller without
// mounting the screen's connection, terminal or other unrelated hooks.
const source = readFileSync(resolve(__dirname, '../../screens/SessionScreen.tsx'), 'utf8');
const selection = source.match(/const activeSession = sessions\.find\([^;]+;/)?.[0];
const start = source.indexOf("'crashed': {");
const end = source.indexOf("'container-lost': {", start);
if (!selection || start < 0 || end <= start) throw new Error('Missing active session or crash banner');
const js = ts.transpileModule(`
  function Banner({ sessions, activeSessionId, destroySession }) {
    ${selection}
    const activeSessionHealth = 'crashed';
    const { crashed } = { ${source.slice(start, end)} };
    return crashed.when ? crashed.render() : null;
  }
`, { compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2020 } }).outputText;
const Banner = new Function(
  'React', 'View', 'Text', 'HintPressable', 'Icon', 'COLORS', 'styles', 'Alert', 'sessionDeleteWarning',
  js + '; return Banner;',
)(React, View, Text, HintPressable, () => null, {}, {}, Alert, sessionDeleteWarning);

it.each([
  { worktree: true, last: false },
  { worktree: false, last: false },
  { worktree: true, last: true },
])('confirms the active crashed session only (worktree=$worktree, last=$last)', ({ worktree, last }) => {
  const sessions = [{ sessionId: 'active', worktree }];
  if (!last) sessions.unshift({ sessionId: 'other', worktree: !worktree });
  const destroySession = jest.fn();
  const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  let tree!: renderer.ReactTestRenderer;
  try {
    act(() => { tree = renderer.create(<Banner sessions={sessions} activeSessionId="active" destroySession={destroySession} />); });
    const button = tree.root.findByType(HintPressable);
    expect(button.props.accessibilityLabel).toBe('Delete crashed session');
    act(() => { button.props.onPress(); });
    expect(alert).toHaveBeenCalledTimes(1);
    expect(destroySession).not.toHaveBeenCalled();
    if (last) {
      expect(alert).toHaveBeenCalledWith('Cannot Delete', 'You must have at least one session.');
      return;
    }
    const [title, message, buttons] = alert.mock.calls[0]!;
    expect(title).toBe('Delete Crashed Session');
    expect(message).toBe('This session has crashed. Delete it?' + (worktree
      ? '\n\nOn older servers, deleting this session can remove its working folder, including saved files. Before deleting, copy any files you want to keep to a location outside that folder.'
      : ''));
    expect(buttons?.map(({ text, style }) => [text, style])).toEqual([['Cancel', 'cancel'], ['Delete', 'destructive']]);
    act(() => { buttons![0]!.onPress?.(); });
    expect(destroySession).not.toHaveBeenCalled();
    act(() => { buttons![1]!.onPress!(); });
    expect(destroySession.mock.calls).toEqual([['active']]);
  } finally {
    act(() => tree?.unmount());
    alert.mockRestore();
  }
});
