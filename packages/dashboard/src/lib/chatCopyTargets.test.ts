import { describe, it, expect } from 'vitest'
import { classifyPath, classifyToken, extractToken } from './chatCopyTargets'

describe('classifyPath (#7363)', () => {
  const paths = [
    '~/notes/team-docs/handoffs/NEXT-project.md',
    '/usr/local/bin/node',
    './scripts/run.sh',
    '../shared/x.ts',
    'packages/server/src/ws-server.js',
    'packages/server/src',
    'docs/guide.md',
    'src/',
    'C:\\Users\\dev\\x.txt',
    'C:/Users/dev/x.txt',
  ]
  it.each(paths)('%s is a path', (t) => {
    expect(classifyPath(t)?.path).toBe(t)
  })

  const notPaths = [
    'and/or', 'read/write', 'I/O', 'n/a', '1/2', '12/10/2026', 'node:fs/promises',
    '~/.ssh/*', 'https://example.com/a/b', '//', '/', 'a//b', 'README.md', 'v0.11.0', 'e.g.',
    'npm:pkg/x', 'git@host:owner/repo', 'git@host:owner/repo.git', 'node:internal/fs/promises', 'file:src/a/b.ts', 'a/b?c.js', 'src/{a,b}.js', 'x/y…z/w.js', 'x/.../y/z.js',
    'a/b|c/d.js', 'a/<b>/c.js', 'src\\only', '',
  ]
  it.each(notPaths)('%s is not a path', (t) => {
    expect(classifyPath(t)).toBeNull()
  })

  it('rejects tokens longer than 1024 characters', () => {
    expect(classifyPath('/' + 'a'.repeat(1024))).toBeNull()
    expect(classifyPath('/' + 'a'.repeat(1000))).not.toBeNull()
  })

  it('rejects a control character', () => {
    expect(classifyPath('/usr/lo\u0007cal/bin')).toBeNull()
  })

  it('splits a trailing :LINE and :LINE:COL off the path', () => {
    expect(classifyPath('packages/server/src/x.js:120')).toEqual({
      path: 'packages/server/src/x.js', line: '120', withLine: 'packages/server/src/x.js:120',
    })
    expect(classifyPath('packages/server/src/x.js:120:7')).toEqual({
      path: 'packages/server/src/x.js', line: '120', withLine: 'packages/server/src/x.js:120:7',
    })
    expect(classifyPath('~/a/b.md:3')?.path).toBe('~/a/b.md')
  })

  it('has no line reference when none is written', () => {
    expect(classifyPath('docs/guide.md')).toEqual({ path: 'docs/guide.md' })
  })

  it('does not accept a bare-relative token whose extension has no letter', () => {
    expect(classifyPath('a/1.5')).toBeNull()
  })
})

describe('classifyToken (#7363)', () => {
  it('recognises a bare http(s) URL', () => {
    expect(classifyToken('https://example.com/a/b')).toEqual({ kind: 'url', url: 'https://example.com/a/b' })
    expect(classifyToken('http://localhost:3000')).toEqual({ kind: 'url', url: 'http://localhost:3000' })
  })
  it('does not call a non-http scheme a URL or a path', () => {
    expect(classifyToken('ftp://example.com/a')).toBeNull()
  })
  it('returns a path kind for a path', () => {
    expect(classifyToken('src/a/b.ts')).toEqual({ kind: 'path', path: 'src/a/b.ts' })
  })
})

describe('extractToken (#7363)', () => {
  const text = 'see packages/server/src/x.js now'
  const start = text.indexOf('packages')
  const end = start + 'packages/server/src/x.js'.length
  it.each([
    ['start', start],
    ['middle', start + 8],
    ['end', end],
  ])('finds the token with the offset at its %s', (_n, off) => {
    expect(extractToken(text, off)).toBe('packages/server/src/x.js')
  })

  it('returns null on whitespace with no token on either side', () => {
    expect(extractToken('a   b', 2)).toBeNull()
    expect(extractToken('   ', 1)).toBeNull()
    expect(extractToken('', 0)).toBeNull()
  })

  it('handles a token at the very start and very end of the text', () => {
    expect(extractToken('~/a/b.md and more', 0)).toBe('~/a/b.md')
    expect(extractToken('and more ~/a/b.md', 17)).toBe('~/a/b.md')
  })

  it('strips wrapping quotes, backticks and brackets', () => {
    expect(extractToken('"~/a/b.md"', 3)).toBe('~/a/b.md')
    expect(extractToken('`src/a/b.ts`', 3)).toBe('src/a/b.ts')
    expect(extractToken('(docs/guide.md)', 3)).toBe('docs/guide.md')
    expect(extractToken("['src/a.ts']", 4)).toBe('src/a.ts')
  })

  it('strips trailing sentence punctuation', () => {
    expect(extractToken('Open docs/guide.md.', 6)).toBe('docs/guide.md')
    expect(extractToken('docs/guide.md, then', 3)).toBe('docs/guide.md')
    expect(extractToken('see (src/a.ts);', 6)).toBe('src/a.ts')
  })

  it('keeps a trailing :LINE but not a trailing colon', () => {
    expect(extractToken('at src/x.js:120', 5)).toBe('src/x.js:120')
    expect(extractToken('in src/x.js: boom', 5)).toBe('src/x.js')
  })

  it('strips emphasis only when both ends carry it', () => {
    expect(extractToken('**docs/guide.md**', 5)).toBe('docs/guide.md')
    expect(extractToken('_docs/guide.md_', 5)).toBe('docs/guide.md')
    expect(extractToken('~/.ssh/*', 3)).toBe('~/.ssh/*')
    expect(extractToken('_private/x.js', 3)).toBe('_private/x.js')
  })

  it('does not rejoin tokens split by spaces', () => {
    expect(extractToken('"~/a b/c.md"', 3)).toBe('~/a')
  })
})
