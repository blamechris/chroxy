import { describe, it, expect } from 'vitest'
import { isPermissionModeDisabled, nextPermissionMode } from './permission-mode-cycle'

const FULL = [
  { id: 'approve' },
  { id: 'acceptEdits' },
  { id: 'auto' },
  { id: 'plan' },
]

describe('isPermissionModeDisabled', () => {
  it('disables a mode the provider cannot honour', () => {
    expect(isPermissionModeDisabled({ id: 'plan', supported: false }, undefined)).toBe(true)
    expect(isPermissionModeDisabled({ id: 'plan' }, undefined)).toBe(false)
  })
  it('disables Auto only when the server gate is explicitly off', () => {
    expect(isPermissionModeDisabled({ id: 'auto' }, false)).toBe(true)
    expect(isPermissionModeDisabled({ id: 'auto' }, true)).toBe(false)
    expect(isPermissionModeDisabled({ id: 'auto' }, undefined)).toBe(false)
    expect(isPermissionModeDisabled({ id: 'approve' }, false)).toBe(false)
  })
})

describe('nextPermissionMode', () => {
  it('walks the full roster in list order and wraps', () => {
    const seen: string[] = []
    let current: string | null = 'approve'
    for (let i = 0; i < 5; i++) {
      current = nextPermissionMode(FULL, current, true)
      seen.push(current!)
    }
    expect(seen).toEqual(['acceptEdits', 'auto', 'plan', 'approve', 'acceptEdits'])
  })

  it('skips Plan on a provider with no plan mode', () => {
    const roster = [{ id: 'approve' }, { id: 'acceptEdits' }, { id: 'auto' }, { id: 'plan', supported: false }]
    expect(nextPermissionMode(roster, 'auto', true)).toBe('approve')
  })

  it('skips Auto when the server gate is off', () => {
    expect(nextPermissionMode(FULL, 'acceptEdits', false)).toBe('plan')
  })

  it('moves a session on an unselectable mode to the first selectable one after it', () => {
    const roster = [{ id: 'approve' }, { id: 'plan', supported: false }, { id: 'acceptEdits' }, { id: 'auto' }]
    expect(nextPermissionMode(roster, 'plan', true)).toBe('acceptEdits')
  })

  it('wraps past the end from an unselectable last mode', () => {
    const roster = [{ id: 'approve' }, { id: 'acceptEdits' }, { id: 'plan', supported: false }]
    expect(nextPermissionMode(roster, 'plan', true)).toBe('approve')
  })

  it('starts at the top when the current mode is not in the roster', () => {
    expect(nextPermissionMode(FULL, 'dontAsk', true)).toBe('approve')
    expect(nextPermissionMode(FULL, null, true)).toBe('approve')
  })

  it('does nothing with one selectable mode', () => {
    expect(nextPermissionMode([{ id: 'approve' }], 'approve', true)).toBeNull()
    const roster = [{ id: 'approve' }, { id: 'plan', supported: false }, { id: 'auto' }]
    expect(nextPermissionMode(roster, 'approve', false)).toBeNull()
  })

  it('does nothing for an empty roster', () => {
    expect(nextPermissionMode([], 'approve', true)).toBeNull()
  })
})
