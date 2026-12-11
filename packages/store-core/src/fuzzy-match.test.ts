import { describe, it, expect } from 'vitest'
import {
  fuzzyScore, fuzzyRank,
  CHAR_SCORE, BOUNDARY_BONUS, NAME_BONUS, ADJACENT_BONUS, SUBSTRING_BONUS,
} from './fuzzy-match'

const s = (q: string, c: string) => fuzzyScore(q, c)
const higher = (q: string, better: string, worse: string) => {
  const a = s(q, better)
  const b = s(q, worse)
  expect(a, `${q} in ${better}`).not.toBeNull()
  expect(b, `${q} in ${worse}`).not.toBeNull()
  expect(a! > b!, `${better} (${a}) should outscore ${worse} (${b}) for ${q}`).toBe(true)
}
const rank = (q: string, items: string[]) => fuzzyRank(q, items, x => x)

describe('fuzzyScore matching', () => {
  it('matches letters in order that are not contiguous', () => {
    expect(s('cnctn', 'src/connection.ts')).not.toBeNull()
  })

  it('returns null when the query is not a subsequence', () => {
    expect(s('xyz', 'src/connection.ts')).toBeNull()
    expect(s('nc', 'cn')).toBeNull()
  })

  it('is case-insensitive in both directions', () => {
    expect(s('README', 'readme.md')).not.toBeNull()
    expect(s('readme', 'README.md')).not.toBeNull()
  })

  it('scores an empty query as 0 and an empty candidate as no match', () => {
    expect(s('', 'anything')).toBe(0)
    expect(s('', '')).toBe(0)
    expect(s('a', '')).toBeNull()
  })

  it('does not match a query longer than the candidate', () => {
    expect(s('abcdef', 'abc')).toBeNull()
  })

  it('treats regular-expression characters as plain characters', () => {
    expect(s('.', 'a.b')).not.toBeNull()
    expect(s('(', 'fn(x)')).not.toBeNull()
    expect(s('[', 'a[0]')).not.toBeNull()
    expect(s('\\', 'a\\b')).not.toBeNull()
    expect(s('+', 'c++.cpp')).not.toBeNull()
    expect(s('a.c', 'abc')).toBeNull()
    expect(s('a+', 'aaa')).toBeNull()
  })

  it('does not throw on non-ASCII names', () => {
    expect(() => s('é', 'src/café.ts')).not.toThrow()
    expect(s('é', 'src/café.ts')).not.toBeNull()
    expect(() => s('i', 'İstanbul.ts')).not.toThrow()
    expect(() => s('日本', '日本語/ファイル.ts')).not.toThrow()
    expect(s('日本', '日本語/ファイル.ts')).not.toBeNull()
    expect(() => s('x', '😀.ts')).not.toThrow()
  })

  it('keeps everything that matched as a plain substring', () => {
    const paths = ['src/utils/helpers.ts', 'README.md', 'package.json', 'a/b/c/deep-file_name.test.tsx']
    for (const p of paths) {
      for (let i = 0; i < p.length; i += 3) {
        const sub = p.slice(i, i + 4)
        if (sub) expect(s(sub, p), `${sub} in ${p}`).not.toBeNull()
      }
    }
  })
})

describe('fuzzyScore ranking rules', () => {
  it('rule 1: an exact substring outranks a scattered subsequence', () => {
    higher('abc', 'xxabcxx', 'a-b-c')
  })

  it('rule 2: a match in the file name outranks the same match in a directory', () => {
    higher('util', 'lib/util.ts', 'util/lib.ts')
  })

  it('rule 3: a word-boundary match outranks a mid-word match', () => {
    higher('bar', 'foo-bar.ts', 'foobar.ts')
    higher('bar', 'foo_bar.ts', 'foobar.ts')
    higher('bar', 'foo.bar.ts', 'foobar.ts')
    higher('bar', 'src/bar.ts', 'src/xbar.ts')
  })

  it('rule 3: a lower-to-upper case change counts as a boundary', () => {
    higher('bar', 'fooBar.ts', 'foobar.ts')
  })

  it('rule 4: a longer contiguous run outranks the same letters scattered', () => {
    higher('abc', 'abxc', 'axbxc')
  })
})

describe('a plain substring is scored on its contiguous occurrence (#6758)', () => {
  // Worth of one matched character: base, plus the boundary and file-name bonuses.
  const plain = CHAR_SCORE + NAME_BONUS
  const start = CHAR_SCORE + BOUNDARY_BONUS + NAME_BONUS

  it('scores "app" in approval-prompt.png as the approval occurrence, not a scattered a/p/p', () => {
    // a-p-p at the start of the name "approval-prompt.png", adjacent; no scattered extras.
    const expected = start + 2 * plain + 2 * ADJACENT_BONUS + SUBSTRING_BONUS
    expect(s('app', 'docs/assets/approval-prompt.png')).toBe(expected)
  })

  it('scores a camel-case run with its inner word-start bonus', () => {
    const name = 'InputBar'
    // I at the start of the name, B a lower-to-upper boundary, the rest plain.
    const expected = start + 7 * plain + BOUNDARY_BONUS + (name.length - 1) * ADJACENT_BONUS + SUBSTRING_BONUS
    expect(s('inputbar', 'packages/dashboard/src/components/InputBar.tsx')).toBe(expected)
  })

  it('with several occurrences takes the best one (the file name, not the directory)', () => {
    // packages/app/ offers a at a boundary but outside the name; App.tsx offers it inside.
    const dirOccurrence = CHAR_SCORE + BOUNDARY_BONUS + 2 * CHAR_SCORE + 2 * ADJACENT_BONUS + SUBSTRING_BONUS
    const nameOccurrence = start + 2 * plain + 2 * ADJACENT_BONUS + SUBSTRING_BONUS
    expect(nameOccurrence > dirOccurrence).toBe(true)
    expect(s('app', 'packages/app/src/App.tsx')).toBe(nameOccurrence)
  })

  it('lists app.json first for "app" on real repository paths', () => {
    const paths = [
      'docs/assets/approval-prompt.png',
      'packages/app/src/App.tsx',
      'app.json',
    ]
    const out = rank('app', paths)
    expect(out[0]).toBe('app.json')
    expect(out.indexOf('docs/assets/approval-prompt.png') > out.indexOf('app.json')).toBe(true)
    expect(out.indexOf('docs/assets/approval-prompt.png') > out.indexOf('packages/app/src/App.tsx')).toBe(true)
  })

  it('lists InputBar.tsx above InputBarDisabledReasons.test.tsx for "inputbar"', () => {
    const paths = [
      'packages/dashboard/src/components/InputBarDisabledReasons.test.tsx',
      'packages/dashboard/src/components/InputBar.tsx',
    ]
    expect(rank('inputbar', paths)[0]).toBe('packages/dashboard/src/components/InputBar.tsx')
  })

  it('rule 1 still holds: a substring candidate outranks a scattered-only candidate', () => {
    higher('app', 'zzz/qapp', 'a-p-p/a-p-p')
  })
})

describe('fuzzyRank', () => {
  it('returns the list unchanged for an empty query', () => {
    const items = ['b', 'a', 'c']
    const out = rank('', items)
    expect(out).toEqual(['b', 'a', 'c'])
    expect(out).not.toBe(items)
  })

  it('drops items that do not match', () => {
    expect(rank('zz', ['a', 'b'])).toEqual([])
  })

  it('rule 5: on equal score the shorter candidate comes first', () => {
    // Same alignment, same score; only the trailing length differs.
    expect(s('bar', 'bar')).toBe(s('bar', 'bar.ts'))
    expect(rank('bar', ['bar.test.ts', 'bar.ts', 'bar'])).toEqual(['bar', 'bar.ts', 'bar.test.ts'])
  })

  it('rule 5: on equal score and length the original order is kept', () => {
    const items = ['m/bar', 'k/bar', 'a/bar', 'z/bar']
    expect(rank('bar', items)).toEqual(items)
    expect(rank('bar', items.slice().reverse())).toEqual(items.slice().reverse())
  })

  it('ranks on the best of several texts and breaks ties on the winning text', () => {
    const items = [
      { name: 'zzz', uri: 'file:///docs/readme.md' },
      { name: 'readme', uri: 'x://q' },
    ]
    const out = fuzzyRank('readme', items, r => [r.name, r.uri])
    expect(out.map(r => r.name)).toEqual(['readme', 'zzz'])
  })
})

describe('fuzzyRank regression table', () => {
  const paths = [
    'README.md',
    'package.json',
    'src/index.ts',
    'src/connection.ts',
    'src/connection-state.ts',
    'src/utils/helpers.ts',
    'src/utils/format-date.ts',
    'src/components/InputBar.tsx',
    'src/components/FilePicker.tsx',
    'src/components/FileOpenPalette.tsx',
    'src/components/SymbolSearchPalette.tsx',
    'src/store/connection.ts',
    'src/store/message-handler.ts',
    'tests/connection.test.ts',
    'tests/helpers.test.ts',
    'docs/architecture/reference.md',
    'docs/guides/setup.md',
    'scripts/bump-version.sh',
    'config/server.json',
    'lib/server/ws-server.js',
  ]
  const cases: [string, string][] = [
    ['cnctn', 'src/connection.ts'],
    ['readme', 'README.md'],
    ['fpick', 'src/components/FilePicker.tsx'],
    ['ibar', 'src/components/InputBar.tsx'],
    ['msghand', 'src/store/message-handler.ts'],
    ['bumpv', 'scripts/bump-version.sh'],
    ['wsserv', 'lib/server/ws-server.js'],
    ['setup', 'docs/guides/setup.md'],
    ['fmtdate', 'src/utils/format-date.ts'],
    ['symsearch', 'src/components/SymbolSearchPalette.tsx'],
    ['helpers.test', 'tests/helpers.test.ts'],
    ['index', 'src/index.ts'],
  ]

  for (const [query, first] of cases) {
    it(`"${query}" lists ${first} first`, () => {
      expect(rank(query, paths)[0]).toBe(first)
    })
  }

  it('loses nothing that matched by plain substring', () => {
    for (const q of ['conn', 'util', 'test', 'src/', '.ts', 'er', 'a']) {
      const bySubstring = paths.filter(p => p.toLowerCase().includes(q))
      const ranked = new Set(rank(q, paths))
      for (const p of bySubstring) expect(ranked.has(p), `${q} lost ${p}`).toBe(true)
    }
  })

  it('lists substring matches before scattered ones', () => {
    const q = 'conn'
    const out = rank(q, paths)
    const lastSubstring = Math.max(...paths.filter(p => p.includes(q)).map(p => out.indexOf(p)))
    const firstScattered = out.findIndex(p => !p.includes(q))
    expect(firstScattered === -1 || lastSubstring < firstScattered).toBe(true)
  })
})
