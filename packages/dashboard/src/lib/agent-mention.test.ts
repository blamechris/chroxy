import { describe, it, expect } from 'vitest'
import type { CustomAgent } from '@chroxy/store-core'
import { groupCustomAgents, insertMention } from './agent-mention'

const agent = (name: string, source: 'project' | 'user'): CustomAgent => ({ name, description: '', source })

describe('groupCustomAgents (#6777)', () => {
  it('lists project agents first, then user agents, each alphabetical', () => {
    const groups = groupCustomAgents([
      agent('zeta', 'user'), agent('beta', 'project'), agent('alpha', 'user'), agent('alpha-2', 'project'),
    ])
    expect(groups.map(g => g.label)).toEqual(['Project', 'User'])
    expect(groups[0]!.agents.map(a => a.name)).toEqual(['alpha-2', 'beta'])
    expect(groups[1]!.agents.map(a => a.name)).toEqual(['alpha', 'zeta'])
  })

  it('keeps both rows when one name is defined under both sources', () => {
    const groups = groupCustomAgents([agent('reviewer', 'user'), agent('reviewer', 'project')])
    expect(groups.map(g => `${g.source}:${g.agents.map(a => a.name).join(',')}`)).toEqual(['project:reviewer', 'user:reviewer'])
  })

  it('returns no groups for an empty list and omits an empty source', () => {
    expect(groupCustomAgents([])).toEqual([])
    expect(groupCustomAgents([agent('a', 'user')]).map(g => g.source)).toEqual(['user'])
  })

  it('does not reorder the caller\'s array', () => {
    const input = [agent('b', 'project'), agent('a', 'project')]
    groupCustomAgents(input)
    expect(input.map(a => a.name)).toEqual(['b', 'a'])
  })
})

describe('insertMention (#6777)', () => {
  it('fills an empty composer with the mention and one trailing space', () => {
    expect(insertMention('', null, 'reviewer')).toEqual({ text: '@reviewer ', caret: 10 })
  })

  it('appends after existing text when the caret is unknown, adding a space before the @', () => {
    expect(insertMention('please look', null, 'reviewer')).toEqual({ text: 'please look @reviewer ', caret: 22 })
  })

  it('does not add a second space when the text already ends in whitespace', () => {
    expect(insertMention('please look ', null, 'reviewer').text).toBe('please look @reviewer ')
  })

  it('inserts at the caret in the middle of the text and keeps everything', () => {
    const r = insertMention('ask  now', 4, 'reviewer')
    expect(r.text).toBe('ask @reviewer now')
    expect(r.caret).toBe(4 + '@reviewer '.length)
  })

  it('adds no second space when whitespace already follows (caret at the bar in "hello| world")', () => {
    const r = insertMention('hello world', 5, 'reviewer')
    expect(r.text).toBe('hello @reviewer world')
    expect(r.caret).toBe('hello @reviewer '.length)
  })

  it('adds the trailing space when text follows directly ("please |look")', () => {
    const r = insertMention('please look', 7, 'reviewer')
    expect(r.text).toBe('please @reviewer look')
    expect(r.caret).toBe('please @reviewer '.length)
  })

  it('treats a newline after the caret as the following whitespace', () => {
    expect(insertMention('a\nb', 1, 'x').text).toBe('a @x\nb')
  })

  it('start of text: a mention before existing words gets its own trailing space', () => {
    const r = insertMention('hello', 0, 'a')
    expect(r.text).toBe('@a hello')
    expect(r.caret).toBe(3)
  })

  it('end of text: appends with a leading and trailing space as needed', () => {
    expect(insertMention('hello', 5, 'a').text).toBe('hello @a ')
    expect(insertMention('hello ', 6, 'a').text).toBe('hello @a ')
  })

  it('adds a space when the character before the caret is not whitespace', () => {
    expect(insertMention('askhere', 3, 'a').text).toBe('ask @a here')
  })

  it('clamps an out-of-range caret', () => {
    expect(insertMention('hi', 99, 'a').text).toBe('hi @a ')
    expect(insertMention('hi', -5, 'a').text).toBe('@a hi')
  })
})
