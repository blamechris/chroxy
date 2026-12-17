import { describe, it, expect } from 'vitest'
import { resolveOpenableChatPath } from './chatOpenPath'

const CWD = '/work/app'

describe('resolveOpenableChatPath (#7363 part 2)', () => {
  const openable: Array<[string, string, string | undefined, string, number | undefined]> = [
    ['relative', 'src/a.ts', undefined, '/work/app/src/a.ts', undefined],
    ['dot-relative', './src/a.ts', undefined, '/work/app/src/a.ts', undefined],
    ['absolute inside', '/work/app/src/a.ts', undefined, '/work/app/src/a.ts', undefined],
    ['.. that stays inside (relative)', 'src/../lib/b.ts', undefined, '/work/app/lib/b.ts', undefined],
    ['.. that stays inside (absolute)', '/work/app/src/../lib/b.ts', undefined, '/work/app/lib/b.ts', undefined],
    ['with a line', 'src/a.ts', '120', '/work/app/src/a.ts', 120],
    ['absolute with a line', '/work/app/src/a.ts', '7', '/work/app/src/a.ts', 7],
  ]
  it.each(openable)('%s', (_name, path, line, want, wantLine) => {
    const got = resolveOpenableChatPath(path, line, CWD)
    expect(got?.path).toBe(want)
    expect(got?.line).toBe(wantLine)
  })

  it('a trailing slash on the working folder changes nothing', () => {
    expect(resolveOpenableChatPath('a/b.ts', undefined, '/work/app/')?.path).toBe('/work/app/a/b.ts')
  })

  it('a line of 0 or past safe integers is dropped, the path still opens', () => {
    expect(resolveOpenableChatPath('a/b.ts', '0', CWD)).toEqual({ path: '/work/app/a/b.ts' })
    expect(resolveOpenableChatPath('a/b.ts', '99999999999999999999', CWD)).toEqual({ path: '/work/app/a/b.ts' })
  })

  const refused: Array<[string, string, string | null]> = [
    ['absolute outside', '/etc/passwd', CWD],
    ['sibling that shares a prefix', '/work/app-two/x.ts', CWD],
    ['.. that escapes (relative)', '../other/x.ts', CWD],
    ['.. that escapes after descending', 'src/../../other/x.ts', CWD],
    ['.. that escapes (absolute)', '/work/app/../other/x.ts', CWD],
    ['.. past the root', '/../../etc/passwd', CWD],
    ['tilde path', '~/notes/a.md', CWD],
    ['tilde user', '~root/x', CWD],
    ['the folder itself', '/work/app', CWD],
    ['the folder itself with a slash', '/work/app/', CWD],
    ['the folder itself through ..', '/work/app/src/..', CWD],
    ['a directory', 'src/', CWD],
    ['dot', '.', CWD],
    ['no working folder', 'src/a.ts', null],
    ['an empty working folder', 'src/a.ts', ''],
    ['a relative working folder', 'src/a.ts', 'work/app'],
    ['a session at the filesystem root', '/etc/x', '/'],
  ]
  it.each(refused)('not openable: %s', (_name, path, cwd) => {
    expect(resolveOpenableChatPath(path, undefined, cwd)).toBeNull()
  })

  it('a line never makes a refused path openable', () => {
    expect(resolveOpenableChatPath('/etc/passwd', '3', CWD)).toBeNull()
    expect(resolveOpenableChatPath('~/a.md', '3', CWD)).toBeNull()
  })

  describe('windows folders', () => {
    const WIN = 'C:\\Users\\dev\\app'
    it('absolute inside, drive letter case ignored', () => {
      expect(resolveOpenableChatPath('c:/Users/dev/app/src/a.ts', '4', WIN)).toEqual({ path: 'C:/Users/dev/app/src/a.ts', line: 4 })
      expect(resolveOpenableChatPath('C:\\Users\\dev\\app\\src\\a.ts', undefined, WIN)?.path).toBe('C:/Users/dev/app/src/a.ts')
    })
    it('relative resolves against it', () => {
      expect(resolveOpenableChatPath('src/a.ts', undefined, WIN)?.path).toBe('C:/Users/dev/app/src/a.ts')
    })
    it('another drive, outside, or a posix path is refused', () => {
      expect(resolveOpenableChatPath('D:/Users/dev/app/a.ts', undefined, WIN)).toBeNull()
      expect(resolveOpenableChatPath('C:/Users/dev/other/a.ts', undefined, WIN)).toBeNull()
      expect(resolveOpenableChatPath('/Users/dev/app/a.ts', undefined, WIN)).toBeNull()
    })
  })
})
