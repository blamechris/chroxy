import React from 'react';
import renderer, { act } from 'react-test-renderer';
import { MissingWorkspaceNotice } from '../MissingWorkspaceNotice';
import { COLORS } from '../../constants/colors';
import { StyleSheet } from 'react-native';

it('renders an accessible warning with the exact notice text and warning styling', () => {
  const text = "This session's workspace is missing. Changes saved only there may be lost. Check your commits and backups before continuing.";
  let tree!: renderer.ReactTestRenderer;
  act(() => { tree = renderer.create(<MissingWorkspaceNotice text={text} />); });
  const note = tree.root.findByProps({ testID: 'missing-workspace-notice' });
  expect(note.props.accessibilityLabel).toBe(`Workspace warning. ${text}`);
  expect(StyleSheet.flatten(note.props.style).borderColor).toBe(COLORS.accentOrange);
  expect(JSON.stringify(tree.toJSON())).toContain(text);
  act(() => tree.unmount());
});
