import { describe, expect, it } from 'vitest'
import * as git from './git'
import type { GitFileStatus } from '../types'

// These classify canonical cwd-relative status paths for the clients. Server
// containment remains authoritative; this is not a general path validator.
describe('git status outside-session selection (#8187)', () => {
  it.each(['../sibling.txt', '../../other/file', '..', '/etc/passwd', '/', 'D:/x', 'c:/x/y', 'D:\\x\\y'])('classifies %s outside', path => {
    expect(git.isGitPathOutsideCwd(path)).toBe(true)
  })
  it.each(['inside.txt', 'dir/file', '..notes', 'dir/../literal', '', 'C:foo', 'a:b/c', 'dir/D:/x', 'sub/dir/file'])('does not reject in-folder status spelling %s', path => {
    expect(git.isGitPathOutsideCwd(path)).toBe(false)
  })
  it.each([
    { path: '../new', oldPath: 'old', status: 'renamed' as const },
    { path: 'new', oldPath: '../old', status: 'renamed' as const },
    { path: '../new', oldPath: '../../old', status: 'renamed' as const },
    { path: '../plain', status: 'modified' as const },
  ])('marks the whole outside entry $path nonselectable', entry => {
    expect(git.isGitFileOutsideCwd(entry)).toBe(true)
    expect(git.expandRenamePathsForStaging([entry.path], [entry])).toEqual([])
  })
  it('treats an absolute-path rename half as outside the whole entry', () => {
    expect(git.isGitFileOutsideCwd({ path: 'in', oldPath: 'D:/old', status: 'renamed' })).toBe(true)
    expect(git.expandRenamePathsForStaging(['in', '/abs'], [{ path: 'in', oldPath: '/old', status: 'renamed' }])).toEqual([])
  })
  it('exports one hint string for every client', () => {
    expect(git.GIT_OUTSIDE_CWD_HINT).toBe('Outside this session’s folder')
  })
  it('drops directly selected outside paths even without matching entries', () => {
    expect(git.expandRenamePathsForStaging(['../outside', 'inside', '../../outside'], [])).toEqual(['inside'])
  })
  it('preserves both halves of an in-folder rename in first-seen order', () => {
    const entries: GitFileStatus[] = [{ path: 'new', oldPath: 'dir/old', status: 'renamed' }]
    expect(git.isGitFileOutsideCwd(entries[0]!)).toBe(false)
    expect(git.expandRenamePathsForStaging(['plain', 'new', 'new', 'dir/old'], entries)).toEqual(['plain', 'dir/old', 'new'])
  })
  it('retains legitimate independent source selection beside an outside rename', () => {
    const entries: GitFileStatus[] = [{ path: '../new', oldPath: 'old', status: 'renamed' }, { path: 'old', status: 'modified' }]
    expect(git.expandRenamePathsForStaging(['../new', 'old'], entries)).toEqual(['old'])
  })
  it('keeps COPY source independent even if it is outside', () => {
    const entry: GitFileStatus = { path: 'copy', oldPath: '../source', status: 'copied' }
    expect(git.isGitFileOutsideCwd(entry)).toBe(false)
    expect(git.expandRenamePathsForStaging(['copy'], [entry])).toEqual(['copy'])
  })
  it('handles empty and repeated selections without changing inputs', () => {
    const entries: GitFileStatus[] = [{ path: 'new', oldPath: '../old', status: 'renamed' }, { path: 'ok', status: 'modified' }]
    const paths = ['new', 'ok', 'new', 'ok']
    expect(git.expandRenamePathsForStaging([], entries)).toEqual([])
    expect(git.expandRenamePathsForStaging(paths, entries)).toEqual(['ok'])
    expect(paths).toEqual(['new', 'ok', 'new', 'ok'])
    expect(entries[0]!.oldPath).toBe('../old')
  })
  it('uses current status entries, not a cached rename classification', () => {
    expect(git.expandRenamePathsForStaging(['new'], [{ path: 'new', oldPath: 'old', status: 'renamed' }])).toEqual(['old', 'new'])
    expect(git.expandRenamePathsForStaging(['new'], [{ path: 'new', oldPath: '../old', status: 'renamed' }])).toEqual([])
    expect(git.expandRenamePathsForStaging(['new'], [{ path: 'new', status: 'modified' }])).toEqual(['new'])
  })
})

// The server resolves symlinks, which no client can do from the path text (#9156).
describe('server-reported outsideCwd (#9156)', () => {
  it('a true flag wins over an inside-looking path', () => {
    const entry: GitFileStatus = { path: 'link-to-elsewhere', status: 'modified', outsideCwd: true }
    expect(git.isGitFileOutsideCwd(entry)).toBe(true)
    expect(git.expandRenamePathsForStaging(['link-to-elsewhere', 'ok'], [entry, { path: 'ok', status: 'modified' }])).toEqual(['ok'])
  })
  it('a false or absent flag never makes an outside-looking path selectable', () => {
    for (const outsideCwd of [false, undefined]) {
      const entry: GitFileStatus = { path: '../back-in', status: 'modified', outsideCwd }
      expect(git.isGitFileOutsideCwd(entry)).toBe(true)
      expect(git.expandRenamePathsForStaging(['../back-in'], [entry])).toEqual([])
    }
    expect(git.isGitFileOutsideCwd({ path: 'in', status: 'modified', outsideCwd: false })).toBe(false)
  })
  it('gives a daemon-marked row the daemon hint and a text-outside row the plain hint', () => {
    expect(git.gitFileOutsideHint({ path: 'link', status: 'modified', outsideCwd: true })).toBe(git.GIT_DAEMON_REFUSED_HINT)
    expect(git.gitFileOutsideHint({ path: '../x', status: 'modified', outsideCwd: true })).toBe(git.GIT_OUTSIDE_CWD_HINT)
    expect(git.gitFileOutsideHint({ path: '../x', status: 'modified' })).toBe(git.GIT_OUTSIDE_CWD_HINT)
    expect(git.gitFileOutsideHint({ path: 'in', status: 'modified', outsideCwd: false })).toBeNull()
    expect(git.gitUntrackedOutsideHint('link', ['link'])).toBe(git.GIT_DAEMON_REFUSED_HINT)
    expect(git.gitUntrackedOutsideHint('../x', ['../x'])).toBe(git.GIT_OUTSIDE_CWD_HINT)
    expect(git.gitUntrackedOutsideHint('in', ['link'])).toBeNull()
    expect(git.GIT_DAEMON_REFUSED_HINT).not.toBe(git.GIT_OUTSIDE_CWD_HINT)
  })
  it('an absent flag falls back to the path text (older daemon)', () => {
    expect(git.isGitFileOutsideCwd({ path: '../x', status: 'modified' })).toBe(true)
    expect(git.isGitFileOutsideCwd({ path: 'x', status: 'modified' })).toBe(false)
  })
  it('an untracked path is outside when listed by the server, or by its text when the server says nothing', () => {
    expect(git.isGitUntrackedOutsideCwd('link', ['link'])).toBe(true)
    expect(git.isGitUntrackedOutsideCwd('other', ['link'])).toBe(false)
    expect(git.isGitUntrackedOutsideCwd('other', [])).toBe(false)
    expect(git.isGitUntrackedOutsideCwd('../x')).toBe(true)
    expect(git.isGitUntrackedOutsideCwd('x')).toBe(false)
  })
  it('parses the flag and the untracked list, defaulting to none', () => {
    const parsed = git.handleGitStatusResult({
      branch: 'main',
      staged: [],
      unstaged: [{ path: 'l', status: 'modified', outsideCwd: true }, { path: 'bad', status: 'modified', outsideCwd: 'yes' }],
      untracked: ['u'],
      untrackedOutsideCwd: ['u', 7],
      error: null,
    })
    expect(parsed.unstaged).toEqual([{ path: 'l', status: 'modified', outsideCwd: true }])
    expect(parsed.untrackedOutsideCwd).toEqual(['u'])
    expect(git.handleGitStatusResult({ branch: 'main', staged: [], unstaged: [], untracked: [], error: null }).untrackedOutsideCwd).toEqual([])
  })
})

