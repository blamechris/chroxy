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
import nodePath from 'path';
import {
  resetDirectoryListingRequests,
  normalizeListingPath,
  sendUntaggedDirectoryListing,
  attributeDirectoryListing,
  abandonDirectoryListingRequest,
} from '../../store/directory-listing-requests';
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
const HOME = '/Users/me';
/**
 * What an older daemon answers for a request (browser.js: kernelForm +
 * normalize(resolve)); the home probe names a path that cannot exist, which
 * gets the error reply that still echoes the expanded path.
 */
/**
 * Independent oracle for what a real daemon resolves a request path to: Node's
 * own path semantics (a Windows daemon with cwd C:\\daemon, or a POSIX one),
 * never the normaliser under test.
 */
function oracleResolve(raw: string, sep: string, drive = 'C'): string {
  return sep === '\\'
    ? nodePath.win32.normalize(nodePath.win32.resolve(`${drive}:\\daemon`, raw))
    : nodePath.posix.normalize(nodePath.posix.resolve('/daemon', raw));
}
function daemonReply(path: string | undefined, home = HOME, sep = '/'): Record<string, unknown> {
  const t = (path ?? '').trim();
  const raw = !t ? home : t.startsWith('~') ? home + sep + t.slice(1).replace(/^[\\/]+/, '') : t;
  const p = oracleResolve(raw, sep);
  if (p.includes('.chroxy-home-probe-')) {
    return { type: 'directory_listing', path: p, parentPath: null, entries: [], error: 'Directory not found' };
  }
  return listing(p);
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
    // The daemon answers every request it received, in order (a held legacy
    // request is only sent once the home probe has been answered).
    for (let i = 0; i < sent.length; i++) {
      deliver(capable ? reply(capable, sent[i], daemonReply(sent[i].path as string).path as string) : daemonReply(sent[i].path as string));
    }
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

describe('FolderBrowser legacy daemon, provable attribution (#9951)', () => {
  const legacy = () => useConnectionStore.setState({ serverCapabilities: {} });
  /** The daemon answers everything sent so far, in order, including requests released along the way. */
  const drain = (home = HOME, sep = '/') => {
    for (let i = 0; i < sent.length; i++) deliver(daemonReply(sent[i].path as string | undefined, home, sep));
  };
  const probes = () => sent.filter((r) => String(r.path).startsWith('~/.chroxy-home-probe-'));

  it('matches a reply whose path differs only by a trailing slash', () => {
    legacy();
    const c = render({ visible: true, initialPath: '/A/' });
    expect(sent[0].path).toBe('/A');
    deliver(listing('/A'));
    expect(texts(c)).toContain('in-A');
    expect(selectButton(c).props.disabled).toBe(false);
  });

  it('holds `~` and `~/x` until a nonce probe teaches home, then sends absolute paths', () => {
    legacy();
    const onSelect = jest.fn();
    const c = render({ visible: true, initialPath: '~/x', onSelectPath: onSelect });
    expect(sent).toHaveLength(1);
    expect(probes()).toHaveLength(1);
    expect(selectButton(c).props.disabled).toBe(true);
    drain();
    expect(sent.map((r) => r.path)).toEqual([probes()[0].path, '/Users/me/x']);
    expect(selectButton(c).props.disabled).toBe(false);
    act(() => selectButton(c).props.onPress());
    expect(onSelect).toHaveBeenCalledWith('/Users/me/x');
  });

  it('a cancelled `~//a` then `~`: the daemon-normalised stale reply never enables Select', () => {
    legacy();
    const onSelect = jest.fn();
    const c = render({ visible: true, initialPath: '~//a', onSelectPath: onSelect });
    update(c, { visible: false, initialPath: '~//a', onSelectPath: onSelect });
    update(c, { visible: true, initialPath: '~', onSelectPath: onSelect });
    for (let i = 0; i < sent.length; i++) {
      deliver(daemonReply(sent[i].path as string | undefined));
      expect(texts(c)).not.toContain('in-Users/me/a');
    }
    act(() => selectButton(c).props.onPress());
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith('/Users/me');
  });

  it('a cancelled `/Users/me//a` then `~`: its late reply never enables Select, however late', () => {
    legacy();
    const onSelect = jest.fn();
    const c = render({ visible: true, initialPath: '/Users/me//a', onSelectPath: onSelect });
    update(c, { visible: false, initialPath: '/Users/me//a', onSelectPath: onSelect });
    act(() => { jest.advanceTimersByTime(60_000); }); // well past any tombstone window
    update(c, { visible: true, initialPath: '~', onSelectPath: onSelect });
    deliver(listing('/Users/me/a')); // A's late reply arrives first
    expect(texts(c)).not.toContain('in-Users/me/a');
    expect(selectButton(c).props.disabled).toBe(true);
    // `~` is still held: the probe is answered, then `~` itself.
    drain();
    expect(onSelect).not.toHaveBeenCalled();
    act(() => selectButton(c).props.onPress());
    expect(onSelect).toHaveBeenCalledWith('/Users/me');
  });

  it('a cancelled absolute request does not starve `~/b` behind its stale reply, nor an error probe reply', () => {
    legacy();
    const onSelect = jest.fn();
    const c = render({ visible: true, initialPath: '/Users/me/a', onSelectPath: onSelect });
    update(c, { visible: false, initialPath: '/Users/me/a', onSelectPath: onSelect });
    update(c, { visible: true, initialPath: '~/b', onSelectPath: onSelect });
    // The probe's ERROR reply arrives before A's late reply; then `~/b`'s.
    deliver(daemonReply(probes()[0].path as string));
    deliver(listing('/Users/me/a'));
    drain();
    expect(sent.some((r) => r.path === '/Users/me/b')).toBe(true);
    act(() => selectButton(c).props.onPress());
    expect(onSelect).toHaveBeenCalledWith('/Users/me/b');
  });

  it('a stale reply that looks like a home path never teaches home', () => {
    legacy();
    const onSelect = jest.fn();
    const c = render({ visible: true, initialPath: '~/b', onSelectPath: onSelect });
    deliver(listing('/Users/me/a')); // no nonce
    deliver({ ...listing('/Users/me/a'), error: 'Directory not found', entries: [] });
    expect(sent).toHaveLength(1); // `~/b` still held
    expect(selectButton(c).props.disabled).toBe(true);
    drain();
    expect(sent.map((r) => r.path)).toContain('/Users/me/b');
    expect(sent.map((r) => r.path)).not.toContain('/Users/me/a/b');
  });

  it('an older daemon that does not echo the probe path leaves requests to time out, never selectable', () => {
    legacy();
    const onSelect = jest.fn();
    const c = render({ visible: true, initialPath: '~/b', onSelectPath: onSelect });
    deliver({ type: 'directory_listing', path: null, parentPath: null, entries: [], error: 'Directory not found' });
    deliver(listing('/Users/me')); // an unrelated listing
    act(() => { jest.advanceTimersByTime(8001); });
    expect(texts(c)).toContain('Request timed out');
    expect(selectButton(c).props.disabled).toBe(true);
    expect(onSelect).not.toHaveBeenCalled();
    expect(sent).toHaveLength(1);
    // The next request re-probes rather than reusing the dead one.
    update(c, { visible: false, initialPath: '~/b', onSelectPath: onSelect });
    update(c, { visible: true, initialPath: '~/b', onSelectPath: onSelect });
    expect(probes().length).toBeGreaterThan(1);
  });

  it('a `~` that timed out does not starve a later `~/b`', () => {
    legacy();
    const onSelect = jest.fn();
    const c = render({ visible: true, initialPath: '~', onSelectPath: onSelect });
    act(() => { jest.advanceTimersByTime(8001); });
    update(c, { visible: false, initialPath: '~', onSelectPath: onSelect });
    update(c, { visible: true, initialPath: '~/b', onSelectPath: onSelect });
    drain();
    act(() => selectButton(c).props.onPress());
    expect(onSelect).toHaveBeenCalledWith('/Users/me/b');
  });

  it('a late reply from an abandoned request survives cap eviction', () => {
    legacy();
    const onSelect = jest.fn();
    const first = render({ visible: true, initialPath: '/x', onSelectPath: onSelect });
    act(() => first.unmount());
    for (let i = 0; i < 32; i++) useConnectionStore.getState().requestDirectoryListing(`/f${i}`, `dl-flood-${i}`);
    for (let i = 0; i < 32; i++) deliver(listing(`/f${i}`));
    const c = render({ visible: true, initialPath: '~', onSelectPath: onSelect });
    deliver(listing('/x')); // the abandoned request's late reply
    expect(selectButton(c).props.disabled).toBe(true);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('a timed-out or unmounted request does not poison a same-folder retry', () => {
    legacy();
    const first = render({ visible: true, initialPath: '/A' });
    act(() => { jest.advanceTimersByTime(8001); });
    act(() => first.unmount());
    const c = render({ visible: true, initialPath: '/A' });
    deliver(listing('/A'));
    expect(selectButton(c).props.disabled).toBe(false);
  });

  it('a Windows daemon: probe, home learned, `~\\x` and navigation both resolve', () => {
    legacy();
    const onSelect = jest.fn();
    const home = 'C:\\Users\\me';
    const c = render({ visible: true, initialPath: '~\\x', onSelectPath: onSelect });
    drain(home, '\\');
    expect(sent.map((r) => r.path)).toContain('C:\\Users\\me\\x');
    expect(selectButton(c).props.disabled).toBe(false);
    act(() => selectButton(c).props.onPress());
    expect(onSelect).toHaveBeenCalledWith('C:\\Users\\me\\x');
    // Navigate to a folder the daemon reports with a different drive-letter case.
    const before = sent.length;
    act(() => {
      useConnectionStore.getState().requestDirectoryListing('c:/Users/me/x/sub', 'dl-nav');
    });
    expect(sent[before].path).toBe('c:\\Users\\me\\x\\sub');
    deliver(listing('C:\\Users\\me\\x\\sub'));
  });

  describe('forward-slash UNC working directory (`//server/share/..`)', () => {
    const WIN_HOME = 'C:\\Users\\me';
    const UNC = '\\\\server\\share\\project';

    it('the oracle reads it as UNC on a Windows daemon and as a plain path on POSIX', () => {
      expect(oracleResolve('//server/share/project', '\\')).toBe(UNC);
      expect(oracleResolve('/server/share/project', '\\')).toBe('C:\\server\\share\\project');
      expect(oracleResolve('//x/y', '/')).toBe('/x/y');
    });

    it('held until home is learned, then sent as the backslash UNC form the daemon echoes', () => {
      legacy();
      const onSelect = jest.fn();
      const c = render({ visible: true, initialPath: '//server/share/project', onSelectPath: onSelect });
      expect(sent).toHaveLength(1); // only the probe: not sent as POSIX
      expect(probes()).toHaveLength(1);
      expect(selectButton(c).props.disabled).toBe(true);
      drain(WIN_HOME, '\\');
      expect(sent.map((r) => r.path)).toContain(UNC);
      expect(sent.map((r) => r.path)).not.toContain('/server/share/project');
      expect(selectButton(c).props.disabled).toBe(false);
      act(() => selectButton(c).props.onPress());
      expect(onSelect).toHaveBeenCalledWith(UNC);
    });

    it('after home is learned it is sent as UNC at once and its reply matches', () => {
      legacy();
      const onSelect = jest.fn();
      const c = render({ visible: true, initialPath: '~', onSelectPath: onSelect });
      drain(WIN_HOME, '\\');
      update(c, { visible: false, initialPath: '~', onSelectPath: onSelect });
      update(c, { visible: true, initialPath: '//server/share/project', onSelectPath: onSelect });
      expect(sent[sent.length - 1].path).toBe(UNC);
      expect(selectButton(c).props.disabled).toBe(true);
      deliver(daemonReply(sent[sent.length - 1].path as string, WIN_HOME, '\\'));
      expect(selectButton(c).props.disabled).toBe(false);
      act(() => selectButton(c).props.onPress());
      expect(onSelect).toHaveBeenLastCalledWith(UNC);
    });

    it('mixed-slash forms share one key, so either spelling matches the daemon reply', () => {
      for (const form of ['//server\\share\\project', '\\\\server/share/project', '//SERVER/Share/project/']) {
        expect(normalizeListingPath(form, true)).toBe(oracleResolve(form, '\\').replace(/\\$/, ''));
      }
      legacy();
      const c = render({ visible: true, initialPath: '//server\\share\\project', onSelectPath: jest.fn() });
      drain(WIN_HOME, '\\');
      expect(sent.map((r) => r.path)).toContain('\\\\server\\share\\project');
      expect(selectButton(c).props.disabled).toBe(false);
    });

    it('a POSIX daemon keeps `//x/y` handling unchanged', () => {
      expect(normalizeListingPath('//x/y')).toBe('/x/y');
      legacy();
      const onSelect = jest.fn();
      const c = render({ visible: true, initialPath: '//x/y', onSelectPath: onSelect });
      drain();
      expect(sent.map((r) => r.path)).toContain('/x/y');
      expect(selectButton(c).props.disabled).toBe(false);
      act(() => selectButton(c).props.onPress());
      expect(onSelect).toHaveBeenCalledWith('/x/y');
    });
  });

  describe('Windows UNC and drive-less rooted working directories', () => {
    const WIN_HOME = 'C:\\Users\\me';
    const wirePaths = () => sent.map((r) => r.path as string).filter((x) => !x.startsWith('~/.chroxy-home-probe-'));

    // UNC (exactly two leading separators): attributed, and held until home is known.
    const UNC_CASES = [
      '//server//share/project',
      '//server\\\\\\share\\x',
      '//server/share/a\\..\\b',
      '/\\server/share/./x//y/',
      '//server/share/..',
    ];
    // Drive-less rooted: the daemon's drive is unknown, so these are sent but never attributed.
    const ROOTED_CASES = ['///x/y', '//server', '/foo', '\\foo', '/work\\team/../project', '///server/share/x'];

    describe.each(['C', 'D'])('daemon cwd on drive %s', (drive) => {
      it.each(UNC_CASES)('%s: held until home is learned, then matched', (raw) => {
        legacy();
        const onSelect = jest.fn();
        const c = render({ visible: true, initialPath: raw, onSelectPath: onSelect });
        expect(wirePaths()).toHaveLength(0); // never sent as POSIX
        expect(probes()).toHaveLength(1);
        deliver(daemonReply(probes()[0].path as string, WIN_HOME, '\\'));
        const wire = wirePaths()[0];
        const echoed = oracleResolve(raw, '\\', drive);
        expect(oracleResolve(wire, '\\', drive)).toBe(echoed);
        deliver(listing(echoed));
        expect(selectButton(c).props.disabled).toBe(false);
        act(() => selectButton(c).props.onPress());
        expect(onSelect).toHaveBeenCalledWith(echoed);
      });

      it.each(UNC_CASES)('%s: after home is learned', (raw) => {
        legacy();
        const onSelect = jest.fn();
        const c = render({ visible: true, initialPath: '~', onSelectPath: onSelect });
        drain(WIN_HOME, '\\');
        update(c, { visible: false, initialPath: '~', onSelectPath: onSelect });
        update(c, { visible: true, initialPath: raw, onSelectPath: onSelect });
        const wire = wirePaths()[wirePaths().length - 1];
        const echoed = oracleResolve(raw, '\\', drive);
        expect(oracleResolve(wire, '\\', drive)).toBe(echoed);
        expect(selectButton(c).props.disabled).toBe(true);
        deliver(listing(echoed));
        expect(selectButton(c).props.disabled).toBe(false);
      });

      it.each(ROOTED_CASES)('%s: never attributed, before or after home is learned', (raw) => {
        for (const learnHomeFirst of [false, true]) {
          sent.length = 0;
          resetDirectoryListingRequests();
          legacy();
          const onSelect = jest.fn();
          const c = render({ visible: true, initialPath: learnHomeFirst ? '~' : raw, onSelectPath: onSelect });
          if (learnHomeFirst) {
            drain(WIN_HOME, '\\');
            update(c, { visible: false, initialPath: '~', onSelectPath: onSelect });
            update(c, { visible: true, initialPath: raw, onSelectPath: onSelect });
          }
          const echoed = oracleResolve(raw, '\\', drive);
          deliver(listing(echoed)); // what the real daemon answers
          expect(selectButton(c).props.disabled).toBe(true);
          expect(onSelect).not.toHaveBeenCalled();
          act(() => { c.unmount(); });
        }
      });
    });

    it('a stale reply for another drive is never attributed to a rooted request', () => {
      legacy();
      const onSelect = jest.fn();
      const c = render({ visible: true, initialPath: 'D:\\work\\project', onSelectPath: onSelect });
      update(c, { visible: false, initialPath: 'D:\\work\\project', onSelectPath: onSelect });
      update(c, { visible: true, initialPath: '/work/project', onSelectPath: onSelect });
      deliver(listing('D:\\work\\project')); // the abandoned request's late reply
      expect(selectButton(c).props.disabled).toBe(true);
      expect(onSelect).not.toHaveBeenCalled();
    });

    it.each([
      ['D:\\work\\project', '/work/project'],
      ['C:\\foo', '/foo'],
      ['C:\\', '/'],
      ['c:\\Foo\\Bar', '\\foo\\bar'],
    ])('module level: late `%s` reply never matches rooted `%s`', (stale, rooted) => {
      const send = jest.fn(() => true);
      sendUntaggedDirectoryListing('stale', stale, send);
      sendUntaggedDirectoryListing('rooted', rooted, send);
      // The stale request is abandoned (picker moved on) before its reply lands.
      abandonDirectoryListingRequest('stale');
      expect(attributeDirectoryListing(listing(stale) as never).requestId).toBeNull();
      // And a reply on any other drive never matches the rooted request either.
      for (const d of ['C', 'D']) {
        expect(attributeDirectoryListing(listing(oracleResolve(rooted, '\\', d)) as never).requestId).toBeNull();
      }
    });

    it('the exact request still matches its own reply', () => {
      const send = jest.fn(() => true);
      sendUntaggedDirectoryListing('exact', 'D:\\work\\project', send);
      sendUntaggedDirectoryListing('rooted', '/work/project', send);
      expect(attributeDirectoryListing(listing('D:\\work\\project') as never).requestId).toBe('exact');
    });

    // Device namespace (`\\?\`, `\\.\`, either slash): never normalised, never attributed.
    const DEVICE_CASES = [
      '//?/C:/../UNC/server/share/project',
      '\\\\?\\C:\\x',
      '\\\\.\\C:\\x',
      '//./pipe/x',
      '/\\?/C:/x',
      '\\/./C:/x',
      '\\\\?\\UNC\\server\\share\\x',
      '\\\\.\\pipe\\x',
    ];

    describe.each(['C', 'D'])('device namespace, daemon cwd on drive %s', (drive) => {
      it.each(DEVICE_CASES)('%s: neither the daemon reply nor a stale local twin enables Select', (raw) => {
        for (const learnHomeFirst of [false, true]) {
          sent.length = 0;
          resetDirectoryListingRequests();
          legacy();
          const onSelect = jest.fn();
          const c = render({ visible: true, initialPath: learnHomeFirst ? '~' : raw, onSelectPath: onSelect });
          if (learnHomeFirst) {
            drain(WIN_HOME, '\\');
            update(c, { visible: false, initialPath: '~', onSelectPath: onSelect });
            update(c, { visible: true, initialPath: raw, onSelectPath: onSelect });
          } else if (raw.startsWith('/')) {
            expect(wirePaths()).toHaveLength(0); // held: a `/` start needs the home to be read
            deliver(daemonReply(probes()[0].path as string, WIN_HOME, '\\'));
          }
          expect(wirePaths()[wirePaths().length - 1]).toBe(raw); // sent as typed
          deliver(listing(oracleResolve(raw, '\\', drive))); // what the daemon answers
          // The folder our (wrong) normaliser would have produced, listed as a stale reply.
          deliver(listing(raw.replace(/\.\.[\\/]/, '').replace(/\//g, '\\')));
          deliver(listing('C:\\UNC\\server\\share\\project'));
          expect(selectButton(c).props.disabled).toBe(true);
          expect(onSelect).not.toHaveBeenCalled();
          act(() => { c.unmount(); });
        }
      });
    });

    it('a device path has a null key whatever the slashes', () => {
      for (const p of DEVICE_CASES) expect(normalizeListingPath(p, true)).toBeNull();
      expect(normalizeListingPath('\\\\?\\C:\\x')).toBeNull(); // backslash start: Windows even without a home
    });

    it('Windows paths compare case-insensitively: C:\\Foo and c:\\foo are one folder', () => {
      legacy();
      sendUntaggedDirectoryListing('f', 'C:\\Foo', jest.fn(() => true));
      expect(attributeDirectoryListing(listing('c:\\foo') as never).requestId).toBe('f');
    });

    // The normaliser must never map a path to a DIFFERENT valid folder than the
    // daemon lists, or a reply could match the wrong request. Compare against
    // Node's own resolution over generated paths (mulberry32, deterministic).
    it('never normalises a path to a different folder than win32 or posix resolve (generated)', () => {
      const toks = ['/', '\\', '//', '\\\\', '///', 'a', 'b', '..', '.', 'server', 'share', 'C:', 'x y', '?', 'UNC', 'pipe'];
      const prefixes = ['', '', '//', '\\\\', '/\\', '\\/', '//?/', '\\\\?\\', '\\\\.\\', '//./', 'C:/', 'C:\\', 'c:\\', '/', '\\'];
      let a = 0x9e3779b9;
      const rnd = (n: number) => {
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
      };
      const seen = new Set<string>();
      let unc = 0;
      let dots = 0;
      let device = 0;
      for (let i = 0; i < 6000; i++) {
        let p = prefixes[rnd(prefixes.length)];
        for (let k = 1 + rnd(8); k > 0; k--) p += toks[rnd(toks.length)];
        seen.add(p);
        const isDevice = /^[\\/]{2}[?.][\\/]+[^\\/]/.test(p);
        if (isDevice) device++;
        else if (/^[\\/]{2}(?![\\/])[^\\/]+[\\/]+[^\\/]/.test(p)) unc++;
        if (/(^|[\\/])\.\.($|[\\/])/.test(p)) dots++;
        const w = normalizeListingPath(p, true);
        if (isDevice) expect(w).toBeNull();
        if (w !== null) {
          const want = oracleResolve(p, '\\', 'C');
          const got = w.startsWith('\\') && !w.startsWith('\\\\') ? 'C:' + w : w;
          if (got.replace(/\\$/, '') !== want.replace(/\\$/, '')) throw new Error(`win mismatch for ${JSON.stringify(p)}: ${w} vs ${want}`);
        }
        // Unknown or POSIX home: a result must be what a POSIX daemon resolves.
        const x = normalizeListingPath(p);
        if (x !== null && x.startsWith('/')) {
          if (x !== oracleResolve(p, '/')) throw new Error(`posix mismatch for ${JSON.stringify(p)}: ${x} vs ${oracleResolve(p, '/')}`);
        }
      }
      // The generator must actually cover each class.
      expect(seen.size).toBeGreaterThan(3000);
      expect(unc).toBeGreaterThan(200);
      expect(dots).toBeGreaterThan(200);
      expect(device).toBeGreaterThan(100);
    });

    it('three or more leading separators are not UNC for win32 (oracle) nor for the normaliser', () => {
      expect(oracleResolve('///server/share/x', '\\')).toBe('C:\\server\\share\\x');
      expect(normalizeListingPath('///server/share/x', true)).toBe('\\server\\share\\x');
    });

    it('a POSIX home keeps `//x/y` POSIX', () => {
      legacy();
      const sendFn = jest.fn(() => true);
      sendUntaggedDirectoryListing('p0', '~', sendFn);
      const probe = (sendFn.mock.calls[0] as unknown as [string])[0];
      attributeDirectoryListing(listing(HOME + '/' + probe.slice(2)) as never);
      sendUntaggedDirectoryListing('p1', '//x/y', sendFn);
      expect(attributeDirectoryListing(listing('/x/y') as never).requestId).toBe('p1');
    });

    it('teardown: a held `//server/share/x` is dropped by a reset and never sent after home is learned', () => {
      const heldSend = jest.fn(() => true);
      const probeSend = jest.fn(() => true);
      sendUntaggedDirectoryListing('u1', '//server/share/x', heldSend);
      expect(heldSend).toHaveBeenCalledTimes(1); // the probe only
      resetDirectoryListingRequests();
      sendUntaggedDirectoryListing('u2', '~', probeSend);
      const probe = (probeSend.mock.calls[0] as unknown as [string])[0];
      attributeDirectoryListing(listing(WIN_HOME + '\\' + probe.slice(2)) as never);
      expect(heldSend).toHaveBeenCalledTimes(1); // nothing more sent for u1
      expect(probeSend.mock.calls.map((c) => (c as unknown as [string])[0])).toContain(WIN_HOME);
      expect(attributeDirectoryListing(listing('\\\\server\\share\\x') as never).requestId).toBeNull();
    });
  });

  it('a daemon that echoes request ids is sent `~/x` as is, with its id, and nothing is held', () => {
    useConnectionStore.setState({ serverCapabilities: { directoryListingRequestIdV1: true } });
    render({ visible: true, initialPath: '~/x' });
    expect(sent).toHaveLength(1);
    expect(sent[0].path).toBe('~/x');
    expect(typeof sent[0].requestId).toBe('string');
  });
});


// #9994: characterize the exact legacy keys before refusing unmatchable paths.
describe('legacy Windows path compatibility (#9994)', () => {
  const winHome = 'C:\\Users\\me';
  const cases: [string, boolean][] = [
    ['\\\\server\\share', true], ['C:\\a\\..\\b', true],
    ['C:\\Users', true], ['\\\\?\\C:\\x', false],
    ['//server/share/a\\..\\b', true], ['//server/share/..', true],
  ];

  it.each(cases)('%s: baseline attribution succeeds=%s', (raw, succeeds) => {
    useConnectionStore.setState({ serverCapabilities: {} });
    const c = render({ visible: true, initialPath: '~' });
    for (let i = 0; i < sent.length; i++) deliver(daemonReply(sent[i].path as string, winHome, '\\'));
    update(c, { visible: false, initialPath: '~' });
    const start = sent.length;
    update(c, { visible: true, initialPath: raw });
    expect(sent.length).toBeGreaterThan(start);
    const wire = sent[sent.length - 1].path as string;
    if (succeeds) expect(oracleResolve(wire, '\\')).toBe(oracleResolve(raw, '\\'));
    else expect(wire).toBe(raw); // Device namespace still sends exactly as typed.
    for (let i = start; i < sent.length; i++) deliver(daemonReply(sent[i].path as string, winHome, '\\'));
    expect(selectButton(c).props.disabled).toBe(!succeeds);
    act(() => { jest.advanceTimersByTime(8001); });
    expect(texts(c).includes('Request timed out')).toBe(!succeeds);
    act(() => c.unmount());
  });
});


describe('immediate legacy Windows path refusal (#9994)', () => {
  const message = "This server version can't browse that path. Type a full path with a drive letter, like C:\\Users.";
  const refused = ['/foo', '\\foo', '///x', '//server', '\\\\server', '..\\x'];

  it.each(refused)('%s: no send, immediate message, and no stale selection', (raw) => {
    useConnectionStore.setState({ serverCapabilities: {} });
    const onSelect = jest.fn();
    const bootstrap = render({ visible: true, initialPath: '~' });
    for (let i = 0; i < sent.length; i++) deliver(daemonReply(sent[i].path as string, 'C:\\Users\\me', '\\'));
    act(() => bootstrap.unmount());
    const start = sent.length;
    const c = render({ visible: true, initialPath: raw, onSelectPath: onSelect });
    // Fake timers have not advanced: the picker must already explain the refusal.
    expect(texts(c)).toContain(message);
    expect(sent).toHaveLength(start);
    expect(selectButton(c).props.disabled).toBe(true);
    deliver(listing(oracleResolve(raw, '\\')));
    expect(texts(c)).toContain(message);
    expect(selectButton(c).props.disabled).toBe(true);
    expect(onSelect).not.toHaveBeenCalled();
    act(() => { jest.advanceTimersByTime(8001); });
    expect(texts(c)).toContain(message);
    expect(texts(c)).not.toContain('Request timed out');
    act(() => c.unmount());
  });

  it.each(refused)('%s: a capable Windows daemon still receives the typed path', (raw) => {
    // Teach the same Windows home first, then advertise request-id support.
    useConnectionStore.setState({ serverCapabilities: {} });
    const c = render({ visible: true, initialPath: '~' });
    for (let i = 0; i < sent.length; i++) deliver(daemonReply(sent[i].path as string, 'C:\\Users\\me', '\\'));
    update(c, { visible: false, initialPath: '~' });
    useConnectionStore.setState({ serverCapabilities: { directoryListingRequestIdV1: true } });
    update(c, { visible: true, initialPath: raw });
    const req = sent[sent.length - 1];
    expect(req.path).toBe(raw);
    expect(typeof req.requestId).toBe('string');
    deliver(listing(oracleResolve(raw, '\\'), req.requestId as string));
    expect(selectButton(c).props.disabled).toBe(false);
    act(() => c.unmount());
  });

  it.each(refused)('%s: a POSIX legacy daemon keeps sending', (raw) => {
    useConnectionStore.setState({ serverCapabilities: {} });
    const c = render({ visible: true, initialPath: '~' });
    for (let i = 0; i < sent.length; i++) deliver(daemonReply(sent[i].path as string));
    update(c, { visible: false, initialPath: '~' });
    const start = sent.length;
    update(c, { visible: true, initialPath: raw });
    expect(sent.length).toBeGreaterThan(start);
    expect(texts(c)).not.toContain(message);
    act(() => c.unmount());
  });
});


describe('first-browse legacy home discovery (#9994)', () => {
  const message = "This server version can't browse that path. Type a full path with a drive letter, like C:\\Users.";
  const probes = () => sent.filter((r) => String(r.path).startsWith('~/.chroxy-home-probe-'));

  it.each(['/foo', '\\foo', '///x', '//server', '\\\\server', '..\\x'])('%s: sends immediately and refuses as soon as Windows home is learned', (raw) => {
    useConnectionStore.setState({ serverCapabilities: {} });
    const onSelect = jest.fn();
    const c = render({ visible: true, initialPath: raw, onSelectPath: onSelect });
    expect(sent[0].path).toBe(normalizeListingPath(raw) ?? raw);
    expect(probes()).toHaveLength(1);
    act(() => { jest.advanceTimersByTime(20); });
    deliver(daemonReply(probes()[0].path as string, 'C:\\Users\\me', '\\'));
    expect(texts(c)).toContain(message);
    expect(selectButton(c).props.disabled).toBe(true);
    // Neither the Windows reply nor the original comparison key may resurrect it.
    deliver(listing(oracleResolve(raw, '\\')));
    deliver(listing(normalizeListingPath(raw) ?? raw));
    expect(texts(c)).toContain(message);
    expect(selectButton(c).props.disabled).toBe(true);
    expect(onSelect).not.toHaveBeenCalled();
    act(() => { jest.advanceTimersByTime(8001); });
    expect(texts(c)).not.toContain('Request timed out');
    expect(texts(c)).toContain(message);
    act(() => c.unmount());
  });

  it('a drive-relative .. path probes on first browse and refuses once Windows home is learned', () => {
    useConnectionStore.setState({ serverCapabilities: {} });
    const onSelect = jest.fn();
    const raw = 'C:foo\\..\\bar';
    const c = render({ visible: true, initialPath: raw, onSelectPath: onSelect });
    expect(sent[0].path).toBe(raw);
    expect(probes()).toHaveLength(1);
    deliver(daemonReply(probes()[0].path as string, 'C:\\Users\\me', '\\'));
    expect(texts(c)).toContain(message);
    deliver(listing('C:\\bar'));
    expect(selectButton(c).props.disabled).toBe(true);
    expect(onSelect).not.toHaveBeenCalled();
    act(() => { jest.advanceTimersByTime(8001); });
    expect(texts(c)).not.toContain('Request timed out');
    act(() => c.unmount());
  });

  it('a drive-qualified absolute path starts no parallel probe', () => {
    useConnectionStore.setState({ serverCapabilities: {} });
    const c = render({ visible: true, initialPath: 'C:\\Users' });
    expect(sent[0].path).toBe('C:\\Users');
    expect(probes()).toHaveLength(0);
    act(() => c.unmount());
  });

  it('/foo still attributes normally after a POSIX home probe', () => {
    useConnectionStore.setState({ serverCapabilities: {} });
    const onSelect = jest.fn();
    const c = render({ visible: true, initialPath: '/foo', onSelectPath: onSelect });
    expect(sent[0].path).toBe('/foo');
    expect(probes()).toHaveLength(1);
    deliver(daemonReply(probes()[0].path as string));
    deliver(daemonReply('/foo'));
    expect(selectButton(c).props.disabled).toBe(false);
    act(() => selectButton(c).props.onPress());
    expect(onSelect).toHaveBeenCalledWith('/foo');
    act(() => c.unmount());
  });

  it.each(['unexpanded reply', 'send failure', 'timeout'])('probe %s keeps the existing timeout and attribution behaviour', (failure) => {
    useConnectionStore.setState({ serverCapabilities: {} });
    if (failure === 'send failure') {
      (messageHandler.sendIfOpen as jest.Mock).mockImplementation((p: Sent) => {
        sent.push(p);
        return !String(p.path).startsWith('~/.chroxy-home-probe-');
      });
    }
    const c = render({ visible: true, initialPath: '/foo' });
    expect(sent[0].path).toBe('/foo');
    expect(probes()).toHaveLength(1);
    if (failure === 'unexpanded reply') deliver(listing(probes()[0].path as string));
    deliver(listing('C:\\foo'));
    expect(selectButton(c).props.disabled).toBe(true);
    expect(texts(c)).not.toContain(message);
    act(() => { jest.advanceTimersByTime(8001); });
    expect(texts(c)).toContain('Request timed out');
    deliver(listing('/foo'));
    expect(selectButton(c).props.disabled).toBe(true);
    expect(texts(c)).toContain('Request timed out');
    act(() => c.unmount());
  });
});


it('cancels the picker timeout when a parallel probe refuses the pending request (#9994)', () => {
  useConnectionStore.setState({ serverCapabilities: {} });
  const schedule = jest.spyOn(global, 'setTimeout');
  const cancel = jest.spyOn(global, 'clearTimeout');
  const c = render({ visible: true, initialPath: '/foo' });
  const timerIndex = schedule.mock.calls.findIndex(([, delay]) => delay === 8000);
  expect(timerIndex).toBeGreaterThanOrEqual(0);
  const timer = schedule.mock.results[timerIndex].value;
  expect(cancel).not.toHaveBeenCalledWith(timer);
  const probe = sent.find((r) => String(r.path).startsWith('~/.chroxy-home-probe-'))!;
  deliver(daemonReply(probe.path as string, 'C:\\Users\\me', '\\'));
  expect(texts(c)).toContain("This server version can't browse that path.");
  expect(cancel).toHaveBeenCalledWith(timer);
  act(() => c.unmount());
});
