/**
 * Request correlation for `list_directory` replies (#9951).
 *
 * The folder picker issues one listing per navigation and must apply only the
 * reply to its newest request. A daemon that advertises
 * `directoryListingRequestIdV1` echoes the request's `requestId` on the reply.
 * An older daemon echoes nothing, so its replies are attributed here, and only
 * where that is provable:
 *
 *  - Every request that depends on the daemon's home (`~`, `~/x`, no path) is
 *    HELD until home is known; every request is then sent as an absolute,
 *    normalised path. A reply gets the id of the newest request for EXACTLY its
 *    normalised path, else `requestId: null`, which the picker ignores. There
 *    is no arrival-order or heuristic fallback, and no tombstones: a stale
 *    reply can only match a live request for the same folder, which is a
 *    correct answer.
 *  - Home is learned from a PROBE, `~/<nonce>`, a name that cannot exist. The
 *    daemon's error reply echoes the expanded path, `home + sep + nonce`. Home
 *    is learned only from a reply whose path ends in that exact nonce, which no
 *    stale or unrelated reply can contain. If the probe is never answered, or
 *    answered without a usable path, home stays unknown and the held requests
 *    time out in the picker: safe degradation, never a wrong selection.
 *  - Paths follow the daemon's style, detected from the learned home (POSIX, or
 *    Windows drive/UNC with case-insensitive comparison).
 *  - A path that depends on the learned home to be read (`//server/share/..`, UNC
 *    on a Windows daemon and POSIX elsewhere) is held with the home requests.
 *    A drive-less rooted path on a Windows daemon (`/foo`, `\foo`, `///x`,
 *    `//server`) resolves on the daemon's own, unknown, drive; it is refused
 *    immediately once the Windows home is known, instead of risking a match to another drive's folder.
 *    First requests with an unknown style are sent immediately alongside a home
 *    probe; learning Windows home also refuses their still-pending entries.
 *
 * A closed or replaced transport clears everything, including home.
 */
import type { DirectoryListing } from './types';

/** Cap on remembered untagged requests; the oldest is forgotten past it. */
const MAX_LEGACY_PENDING = 32;
/** An unanswered probe is retired after this long (the picker's own timeout). */
const PROBE_TIMEOUT_MS = 8000;

/** Puts a `list_directory` on the wire; false when it could not be sent. */
export type Sender = (path: string | undefined) => boolean;

/** `key` is the exact comparison key; a reply is attributed by it and by nothing else. */
interface Entry { id: string; key: string | null; raw: string; reject?: Reject }
type Reject = (error: string) => void;
interface Held { id: string; rest: string; send: Sender; reject?: Reject; abs?: string }
interface Probe { nonce: string; sentAt: number }

type Style = 'posix' | 'win';

let seq = 0;
let home: string | null = null;
let entries: Entry[] = [];
let held: Held[] = [];
let probe: Probe | null = null;

/** A fresh id, unique across picker instances for this app run. */
export function nextDirectoryListingRequestId(): string {
  seq += 1;
  return `dl-${seq}`;
}

/**
 * Windows UNC as Node's win32 reads it: exactly TWO leading separators (either
 * slash), a server, one or more separators, then a share. Three or more leading
 * separators are not UNC; they root at the daemon's current drive.
 */
const WIN_UNC = /^[\\/]{2}(?![\\/])[^\\/]+[\\/]+[^\\/]+/;
const WIN_DRIVE = /^[A-Za-z]:[\\/]/;

/**
 * Win32 device namespace: `\\?\..`, `\\.\..` (either slash). Its roots and `..`
 * resolve differently from ordinary paths (`//?/C:/../UNC/s/sh` is the network
 * folder `\\?\UNC\s\sh`), so it is never normalised or attributed: sent as
 * typed, key null, and it times out in the picker.
 */
const WIN_DEVICE = /^[\\/]{2}[?.][\\/]+[^\\/]/;

function styleOf(p: string): Style | null {
  if (WIN_DRIVE.test(p)) return 'win';
  if (p.startsWith('/')) return 'posix';
  if (WIN_UNC.test(p)) return 'win'; // starts with a backslash
  return null;
}

/**
 * `/foo`, `\foo`, `///x`, `//server`: on a Windows daemon, rooted at its current
 * drive, which is unknown here. Its reply (`<drive>:\foo`) cannot be told from
 * a stale reply for another drive's folder, so refuse it once Windows is known.
 */
function isRooted(p: string): boolean {
  return /^[\\/]/.test(p) && !WIN_UNC.test(p);
}

/** A rooted path resolved with win32 rules but left drive-less: `\` + collapsed segments. */
function driveless(p: string): string {
  return '\\' + resolveSegments(p.split(/[\\/]/), '\\');
}

/**
 * Normalise like the daemon's `normalize(resolve(..))`; null when not absolute.
 * `winDaemon` (the learned home is Windows-style) reads the path as win32 does:
 * `//server/share/..` is UNC and a rooted `/foo` stays drive-less (`\foo`, the
 * daemon supplies the drive). Otherwise `//x/y` stays POSIX, as before.
 */
export function normalizeListingPath(p: string, winDaemon = false): string | null {
  if (WIN_DEVICE.test(p) && (winDaemon || !p.startsWith('/'))) return null;
  const style = winDaemon && !WIN_DRIVE.test(p) && WIN_UNC.test(p) ? 'win' : styleOf(p);
  if (winDaemon && style !== 'win' && isRooted(p)) {
    return driveless(p);
  }
  if (style === null) return null;
  if (style === 'posix') return '/' + resolveSegments(p.split('/'), '/');
  const s = p.replace(/\//g, '\\');
  let root: string;
  let rest: string;
  if (WIN_UNC.test(p)) {
    // Repeated separators collapse (`//server//share` is `\\server\share`).
    const [server, share, ...more] = s.split('\\').filter(Boolean);
    root = `\\\\${server}\\${share}`;
    rest = more.join('\\');
  } else {
    root = s.slice(0, 2);
    rest = s.slice(2);
  }
  return root + '\\' + resolveSegments(rest.split('\\'), '\\');
}

function resolveSegments(segs: string[], sep: string): string {
  const out: string[] = [];
  for (const seg of segs) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') out.pop();
    else out.push(seg);
  }
  return out.join(sep);
}

/**
 * Comparison key: Windows paths are case-insensitive. Input is a normalised
 * wire path or a daemon reply, never raw user input: a raw `//x/y` is read as
 * POSIX here (win32 UNC reading needs the learned home, see
 * `normalizeListingPath(p, true)`), so callers normalise with the home first.
 */
function keyOf(p: string): string | null {
  const n = normalizeListingPath(p);
  return n === null ? null : styleOf(n) === 'win' ? n.toLowerCase() : n;
}

const WINDOWS_PATH_REFUSAL = "This server version can't browse that path. Type a full path with a drive letter, like C:\\Users.";

/** Use the same Windows normalisation for immediate and newly learned refusals. */
function refusesWindowsPath(raw: string): boolean {
  if (WIN_DEVICE.test(raw)) return false;
  const abs = normalizeListingPath(raw, true);
  return (abs !== null && isRooted(abs)) ||
    (abs === null && /(^|[\\/])\.\.($|[\\/])/.test(raw));
}

/** Paths whose refusal may depend on the daemon's yet-unknown style. */
function needsParallelProbe(raw: string): boolean {
  return !WIN_DEVICE.test(raw) && !/^[A-Za-z]:/.test(raw) &&
    (/^[\\/]/.test(raw) || /(^|[\\/])\.\.($|[\\/])/.test(raw));
}

/** Send `raw` normalised for the learned home (if any) and remember it for attribution. */
function dispatch(id: string, raw: string, send: Sender, reject?: Reject): void {
  const winHome = home !== null && styleOf(home) === 'win';
  const abs = normalizeListingPath(raw, winHome);
  if (winHome && refusesWindowsPath(raw)) {
    reject?.(WINDOWS_PATH_REFUSAL);
    return;
  }
  const wire = abs ?? raw;
  if (!send(wire)) return;
  entries.push({ id, key: winHome && WIN_DEVICE.test(raw) ? null : keyOf(wire), raw, reject });
  if (entries.length > MAX_LEGACY_PENDING) entries.shift();
}

/** `home` joined with a relative remainder, in home's own style. */
function underHome(rest: string): string {
  const h = home!;
  const sep = styleOf(h) === 'win' ? '\\' : '/';
  const joined = rest ? `${h.replace(/[\\/]+$/, '')}${sep}${rest}` : h;
  return normalizeListingPath(joined) ?? joined;
}

function startProbe(send: Sender): void {
  if (probe && Date.now() - probe.sentAt < PROBE_TIMEOUT_MS) return;
  probe = null;
  const nonce = `.chroxy-home-probe-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
  if (send(`~/${nonce}`)) probe = { nonce, sentAt: Date.now() };
}

/**
 * Send an UNTAGGED request (older daemon), recording it for attribution. A
 * request that depends on home waits for it; see the file comment.
 */
export function sendUntaggedDirectoryListing(requestId: string, path: string | undefined, send: Sender, reject?: Reject): void {
  const trimmed = path?.trim() ?? '';
  const tilde = /^~[\\/]*(.*)$/.exec(trimmed);
  const needsHome = trimmed === '' || (tilde !== null && !/^~[^\\/]/.test(trimmed));
  if (needsHome) {
    const rest = tilde ? tilde[1] : '';
    if (home) {
      dispatch(requestId, underHome(rest), send, reject);
      return;
    }
    held.push({ id: requestId, rest, send, reject });
    startProbe(send);
    return;
  }
  // `//server/share/..` (exactly two leading slashes) is UNC on a Windows
  // daemon and POSIX otherwise: classify it with the learned home, so hold it
  // until home is known. Other candidate paths are sent immediately, with a
  // parallel probe to settle Windows refusals once the daemon style is known.
  if (!home && trimmed.startsWith('/') && WIN_UNC.test(trimmed)) {
    held.push({ id: requestId, rest: '', send, reject, abs: trimmed });
    startProbe(send);
    return;
  }
  // Anything non-absolute (`~user`, relative) can never match a reply exactly,
  // so its reply stays unattributed.
  dispatch(requestId, trimmed, send, reject);
  if (!home && needsParallelProbe(trimmed)) startProbe(send);
}

function learnHome(h: string): void {
  home = h;
  probe = null;
  if (styleOf(h) === 'win') {
    const refused = entries.filter((e) => refusesWindowsPath(e.raw));
    // Retire before invoking callbacks: a late reply must never revive a refusal.
    entries = entries.filter((e) => !refusesWindowsPath(e.raw));
    for (const e of refused) e.reject?.(WINDOWS_PATH_REFUSAL);
  }
  const release = held;
  held = [];
  for (const r of release) {
    dispatch(r.id, r.abs !== undefined ? r.abs : underHome(r.rest), r.send, r.reject);
  }
}

/**
 * Resolve which request a reply answers. A tagged reply keeps its id (and
 * retires a matching untagged entry, should one exist). An untagged reply gets
 * the newest request for exactly its path, else `null`. A reply to the home
 * probe teaches home and is attributed to nothing the picker holds.
 */
export function attributeDirectoryListing(listing: DirectoryListing): DirectoryListing {
  if (listing.requestId) {
    const i = entries.findIndex((e) => e.id === listing.requestId);
    if (i >= 0) entries.splice(i, 1);
    return listing;
  }
  const path = listing.path;
  if (!path) return { ...listing, requestId: null };
  if (probe && home === null) {
    const m = /^(.*)[\\/]([^\\/]+)$/.exec(path);
    if (m && m[2] === probe.nonce) {
      const h = m[1] === '' ? '/' : /^[A-Za-z]:$/.test(m[1]) ? m[1] + '\\' : m[1];
      if (styleOf(h)) {
        learnHome(h);
      } else {
        probe = null; // not an absolute home: the daemon did not expand `~`
      }
      return { ...listing, requestId: null };
    }
  }
  const key = keyOf(path);
  if (key === null) return { ...listing, requestId: null };
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i].key === key) {
      const [entry] = entries.splice(i, 1);
      return { ...listing, requestId: entry.id };
    }
  }
  return { ...listing, requestId: null };
}

/** The picker no longer wants this request (timeout, navigation, unmount): retire it. */
export function abandonDirectoryListingRequest(requestId: string): void {
  entries = entries.filter((e) => e.id !== requestId);
  held = held.filter((h) => h.id !== requestId);
}

/** Forget everything (transport closed or replaced: no reply will arrive, home may differ). */
export function resetDirectoryListingRequests(): void {
  entries = [];
  held = [];
  home = null;
  probe = null;
}
