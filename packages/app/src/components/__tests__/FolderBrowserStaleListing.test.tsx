/**
 * #9951 — the folder picker must apply only the reply to its NEWEST listing
 * request. Drives the real FolderBrowser, connection store and message handler;
 * only the socket send is stubbed.
 */
import React, { act } from 'react';
import renderer from 'react-test-renderer';
import { Text, TouchableOpacity } from 'react-native';
import { FolderBrowser } from '../FolderBrowser';
import { useConnectionStore, _testMessageHandler } from '../../store/connection';
import * as messageHandler from '../../store/message-handler';
import { clearAllCallbacks } from '../../store/imperative-callbacks';
import { resetDirectoryListingRequests } from '../../store/directory-listing-requests';
import { createMockConnectionContext } from '../../test-utils/mock-connection-context';

type Sent = Record<string, unknown>;
let sent: Sent[];

function listing(path: string, requestId?: string, extra: Record<string, unknown> = {}) {
  return {
    type: 'directory_listing',
    path,
    parentPath: '/',
    entries: [{ name: `in-${path.slice(1)}`, isDirectory: true }],
    error: null,
    ...(requestId ? { requestId } : {}),
    ...extra,
  };
}
const deliver = (msg: Record<string, unknown>) => act(() => { _testMessageHandler.handle(msg); });

function render(props: { visible: boolean; initialPath?: string; onSelectPath?: (p: string) => void }) {
  let c!: renderer.ReactTestRenderer;
  act(() => {
    c = renderer.create(
      <FolderBrowser visible={props.visible} initialPath={props.initialPath} onSelectPath={props.onSelectPath ?? jest.fn()} onClose={jest.fn()} />,
    );
  });
  return c;
}
const update = (c: renderer.ReactTestRenderer, props: { visible: boolean; initialPath?: string; onSelectPath?: (p: string) => void }) =>
  act(() => {
    c.update(
      <FolderBrowser visible={props.visible} initialPath={props.initialPath} onSelectPath={props.onSelectPath ?? jest.fn()} onClose={jest.fn()} />,
    );
  });

const selectButton = (c: renderer.ReactTestRenderer) =>
  c.root.findAll((n) => n.type === TouchableOpacity && n.findAllByType(Text).some((t) => t.props.children === 'Select This'))[0];
const texts = (c: renderer.ReactTestRenderer) => c.root.findAllByType(Text).map((t) => t.props.children).flat().join('|');

beforeEach(() => {
  jest.useFakeTimers();
  sent = [];
  clearAllCallbacks();
  resetDirectoryListingRequests();
  jest.spyOn(messageHandler, 'sendIfOpen').mockImplementation((p: Record<string, unknown>) => {
    sent.push(p);
    return true;
  });
  _testMessageHandler.setContext(createMockConnectionContext({}));
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

// Cancel A while loading, reopen for B, then deliver the replies in a given order.
function scenario(capable: boolean) {
  useConnectionStore.setState({ serverCapabilities: capable ? { directoryListingRequestIdV1: true } : {} });
  const onSelect = jest.fn();
  const c = render({ visible: true, initialPath: '/A', onSelectPath: onSelect });
  update(c, { visible: false, initialPath: '/A', onSelectPath: onSelect });
  update(c, { visible: true, initialPath: '/B', onSelectPath: onSelect });
  // Reopening re-requests the stale path once before the new one (existing
  // effect ordering); the first request is A's, the last is B's.
  const reqA = sent[0];
  const reqB = sent[sent.length - 1];
  expect(reqA.path).toBe('/A');
  expect(reqB.path).toBe('/B');
  return { c, onSelect, reqA, reqB };
}
// An untagged peer echoes nothing; a capable one echoes the request's id.
const reply = (capable: boolean, req: Sent, path: string, extra: Record<string, unknown> = {}) =>
  listing(path, capable ? (req.requestId as string) : undefined, extra);

describe.each([
  ['request-id capable daemon', true],
  ['older daemon without request ids', false],
])('FolderBrowser stale listing (#9951) — %s', (_name, capable) => {
  it('sends a requestId only to a daemon that echoes it', () => {
    const { reqA, reqB } = scenario(capable);
    expect('requestId' in reqA).toBe(capable);
    expect('requestId' in reqB).toBe(capable);
    if (capable) expect(reqA.requestId).not.toBe(reqB.requestId);
  });

  it('A arriving before B never populates B or ends its loading', () => {
    const { c, onSelect, reqA, reqB } = scenario(capable);
    deliver(reply(capable, reqA, '/A'));
    expect(selectButton(c).props.disabled).toBe(true);
    expect(texts(c)).not.toContain('in-A');
    deliver(reply(capable, reqB, '/B'));
    expect(selectButton(c).props.disabled).toBe(false);
    act(() => selectButton(c).props.onPress());
    expect(onSelect).toHaveBeenCalledWith('/B');
  });

  it('A arriving after B is ignored and cannot replace B', () => {
    const { c, onSelect, reqA, reqB } = scenario(capable);
    deliver(reply(capable, reqB, '/B'));
    deliver(reply(capable, reqA, '/A'));
    expect(texts(c)).toContain('in-B');
    expect(texts(c)).not.toContain('in-A');
    act(() => selectButton(c).props.onPress());
    expect(onSelect).toHaveBeenCalledWith('/B');
  });

  it('a stale error reply does not end B loading or show an error', () => {
    const { c, reqA } = scenario(capable);
    deliver(reply(capable, reqA, '/A', { path: null, entries: [], error: 'A is gone' }));
    expect(texts(c)).not.toContain('A is gone');
    expect(selectButton(c).props.disabled).toBe(true);
  });

  it('a stale reply after B errored does not make B selectable', () => {
    const { c, reqA } = scenario(capable);
    act(() => { jest.advanceTimersByTime(8001); });
    expect(texts(c)).toContain('Request timed out');
    deliver(reply(capable, reqA, '/A'));
    expect(texts(c)).toContain('Request timed out');
    expect(selectButton(c).props.disabled).toBe(true);
  });

  it('shorthand paths resolve to the path the reply reports for B', () => {
    useConnectionStore.setState({ serverCapabilities: capable ? { directoryListingRequestIdV1: true } : {} });
    const onSelect = jest.fn();
    const c = render({ visible: true, initialPath: '~/a', onSelectPath: onSelect });
    update(c, { visible: false, initialPath: '~/a', onSelectPath: onSelect });
    update(c, { visible: true, initialPath: '~', onSelectPath: onSelect });
    // The daemon answers every request it received, in order; B's is the last.
    sent.slice(0, -1).forEach((r) => deliver(reply(capable, r, r.path === '~' ? '/Users/me' : '/Users/me/a')));
    expect(selectButton(c).props.disabled).toBe(true);
    deliver(reply(capable, sent[sent.length - 1], '/Users/me'));
    act(() => selectButton(c).props.onPress());
    expect(onSelect).toHaveBeenCalledWith('/Users/me');
  });

  it('a reply that arrives while the picker is closed is not taken for the next request', () => {
    useConnectionStore.setState({ serverCapabilities: capable ? { directoryListingRequestIdV1: true } : {} });
    const c = render({ visible: true, initialPath: '/A' });
    update(c, { visible: false, initialPath: '/A' });
    deliver(reply(capable, sent[0], '/A')); // no callback registered
    update(c, { visible: true, initialPath: '/B' });
    sent.slice(1, -1).forEach((r) => deliver(reply(capable, r, '/A')));
    deliver(reply(capable, sent[sent.length - 1], '/B'));
    expect(texts(c)).toContain('in-B');
    expect(selectButton(c).props.disabled).toBe(false);
  });
});

describe('FolderBrowser unmatchable listing (#9951)', () => {
  it('keeps waiting, never selectable, and a later real reply completes', () => {
    useConnectionStore.setState({ serverCapabilities: { directoryListingRequestIdV1: true } });
    const c = render({ visible: true, initialPath: '/A' });
    // Capable daemon, but a reply with no id at all: cannot be attributed.
    deliver(listing('/Z'));
    expect(texts(c)).not.toContain('in-Z');
    expect(selectButton(c).props.disabled).toBe(true);
    deliver(listing('/A', sent[sent.length - 1].requestId as string));
    expect(selectButton(c).props.disabled).toBe(false);
  });

  it('ignores a tagged reply whose id matches no request', () => {
    useConnectionStore.setState({ serverCapabilities: { directoryListingRequestIdV1: true } });
    const c = render({ visible: true, initialPath: '/A' });
    deliver(listing('/Z', 'dl-unknown'));
    expect(selectButton(c).props.disabled).toBe(true);
    deliver(listing('/A', sent[0].requestId as string));
    expect(selectButton(c).props.disabled).toBe(false);
  });
});

describe('FolderBrowser legacy daemon, ambiguous replies (#9951)', () => {
  const legacy = () => useConnectionStore.setState({ serverCapabilities: {} });

  it('out-of-order shorthand replies never enable Select for the abandoned folder', () => {
    legacy();
    const onSelect = jest.fn();
    const c = render({ visible: true, initialPath: '~/a', onSelectPath: onSelect });
    update(c, { visible: false, initialPath: '~/a', onSelectPath: onSelect });
    update(c, { visible: true, initialPath: '~', onSelectPath: onSelect });
    // B's reply arrives first, then A's late reply.
    deliver(listing('/Users/me'));
    expect(texts(c)).not.toContain('in-Users/me/a');
    expect(selectButton(c).props.disabled).toBe(false);
    deliver(listing('/Users/me/a'));
    expect(texts(c)).not.toContain('in-Users/me/a');
    act(() => selectButton(c).props.onPress());
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith('/Users/me');
  });

  it('an ambiguous reply never enables Select, whichever request it belongs to', () => {
    legacy();
    const onSelect = jest.fn();
    const c = render({ visible: true, initialPath: '~/a', onSelectPath: onSelect });
    update(c, { visible: false, initialPath: '~/a', onSelectPath: onSelect });
    update(c, { visible: true, initialPath: '~', onSelectPath: onSelect });
    // `/Users/me/a` could be `~/a` or (if home were that) `~`: unprovable.
    deliver(listing('/Users/me/a'));
    expect(selectButton(c).props.disabled).toBe(true);
    expect(texts(c)).not.toContain('in-Users/me/a');
    deliver(listing('/Users/me'));
    expect(selectButton(c).props.disabled).toBe(false);
    act(() => selectButton(c).props.onPress());
    expect(onSelect).toHaveBeenCalledWith('/Users/me');
  });

  it('matches a reply whose path differs only by a trailing slash', () => {
    legacy();
    const c = render({ visible: true, initialPath: '/A/' });
    deliver(listing('/A'));
    expect(texts(c)).toContain('in-A');
    expect(selectButton(c).props.disabled).toBe(false);
  });

  it('a timed-out request does not poison a same-folder retry', () => {
    legacy();
    const c = render({ visible: true, initialPath: '~' });
    act(() => { jest.advanceTimersByTime(8001); });
    expect(texts(c)).toContain('Request timed out');
    update(c, { visible: false, initialPath: '~' });
    update(c, { visible: true, initialPath: '~' });
    deliver(listing('/Users/me'));
    expect(texts(c)).toContain('in-Users/me');
    expect(selectButton(c).props.disabled).toBe(false);
  });

  it('an unmounted picker does not poison a same-folder retry', () => {
    legacy();
    const first = render({ visible: true, initialPath: '~' });
    act(() => first.unmount());
    const c = render({ visible: true, initialPath: '~' });
    deliver(listing('/Users/me'));
    expect(selectButton(c).props.disabled).toBe(false);
  });
});
