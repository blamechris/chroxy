import React from 'react';
import renderer, { act } from 'react-test-renderer';
import { Text } from 'react-native';
import { KnownDevicesList } from '../settings/KnownDevicesList';

it('clips the device label at a whole character and keeps the full row key (#10368)', () => {
  const prefix = 'd'.repeat(23);
  const key = prefix + '😀';
  let root!: renderer.ReactTestRenderer;
  act(() => {
    root = renderer.create(
      <KnownDevicesList devices={{ [key]: {} }} currentDeviceKey={null} onClear={jest.fn()} />,
    );
  });
  const row = root.root.findByProps({ testID: `notification-prefs-device-entry-${key}` });
  expect(row.findAllByType(Text).map(t => t.props.children)).toContain(prefix + '…');
});
