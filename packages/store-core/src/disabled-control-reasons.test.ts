import { describe, expect, it } from 'vitest'
import {
  AUTO_GATE_OFF_NOTE,
  CONNECTION_NOTE_MESSAGE_MAX,
  deriveBlockedConnectionNotes,
  derivePermissionModeNote,
  plainModeLabel,
  truncateReason,
} from './disabled-control-reasons'

describe('truncateReason', () => {
  it('leaves a short text alone and collapses whitespace', () => {
    expect(truncateReason('  a\n  b ', 10)).toBe('a b')
  })
  it('cuts to the bound with an ellipsis', () => {
    const out = truncateReason('x'.repeat(50), 10)
    expect(out.length).toBe(10)
    expect(out.endsWith('…')).toBe(true)
  })
})

describe('deriveBlockedConnectionNotes', () => {
  const conn = (id: string, state: string, message: string | null, label = `Label ${id}`) =>
    ({ id, label, readiness: { state, message } })

  it('lists blocked and unsupported connections as label plus message', () => {
    const notes = deriveBlockedConnectionNotes([
      conn('a', 'ready', 'fine'),
      conn('b', 'blocked', 'No API credential.'),
      conn('c', 'unsupported', 'Runtime missing.'),
      conn('d', 'unknown', 'Unverified.'),
    ])
    expect(notes).toEqual([
      { id: 'b', text: 'Label b: No API credential.' },
      { id: 'c', text: 'Label c: Runtime missing.' },
    ])
  })
  it('skips the selected connection (its message is already on screen) but keeps the others', () => {
    const list = [conn('b', 'blocked', 'No credential.'), conn('c', 'unsupported', 'Runtime missing.')]
    expect(deriveBlockedConnectionNotes(list, 'b')).toEqual([{ id: 'c', text: 'Label c: Runtime missing.' }])
    expect(deriveBlockedConnectionNotes(list, 'zzz')).toHaveLength(2)
    expect(deriveBlockedConnectionNotes(list, null)).toHaveLength(2)
  })
  it('returns nothing when none is blocked, or for no connections', () => {
    expect(deriveBlockedConnectionNotes([conn('a', 'ready', 'x')])).toEqual([])
    expect(deriveBlockedConnectionNotes(undefined)).toEqual([])
    expect(deriveBlockedConnectionNotes(null)).toEqual([])
  })
  it('falls back by state when the message is null or empty', () => {
    const notes = deriveBlockedConnectionNotes([conn('b', 'blocked', null), conn('c', 'unsupported', '  ')])
    expect(notes[0].text).toBe('Label b: Not ready.')
    expect(notes[1].text).toBe('Label c: Not supported on this host.')
  })
  it('bounds an over-long message and label with an ellipsis', () => {
    const [note] = deriveBlockedConnectionNotes([conn('b', 'blocked', 'm'.repeat(512), 'L'.repeat(200))])
    expect(note.text.length).toBeLessThanOrEqual(60 + 2 + CONNECTION_NOTE_MESSAGE_MAX)
    expect(note.text.endsWith('…')).toBe(true)
  })
})

describe('derivePermissionModeNote', () => {
  const base = { providerLabel: 'Claude Code (TUI)', autoAdapterUnsupported: false, autoGateOff: false, otherUnsupportedLabels: [] as string[] }

  it('is null when every mode can be picked', () => {
    expect(derivePermissionModeNote(base)).toBeNull()
  })
  it('keeps the adapter Auto text word for word', () => {
    expect(derivePermissionModeNote({ ...base, autoAdapterUnsupported: true }))
      .toBe('Auto is unavailable for Claude Code (TUI): its adapter cannot intercept protected-path or secret-read actions before execution.')
  })
  it('keeps the server-gate Auto text, and the adapter reason wins over it', () => {
    expect(derivePermissionModeNote({ ...base, autoGateOff: true })).toBe(AUTO_GATE_OFF_NOTE)
    expect(derivePermissionModeNote({ ...base, autoGateOff: true, autoAdapterUnsupported: true }))
      .toContain('its adapter cannot intercept')
  })
  it('names an unsupported non-Auto mode and its provider', () => {
    expect(derivePermissionModeNote({ ...base, otherUnsupportedLabels: ['Plan'] }))
      .toBe('Plan is not available for Claude Code (TUI).')
  })
  it('joins several modes and appends them after the Auto reason', () => {
    expect(derivePermissionModeNote({ ...base, otherUnsupportedLabels: ['Plan', 'Accept Edits'] }))
      .toBe('Plan and Accept Edits are not available for Claude Code (TUI).')
    expect(derivePermissionModeNote({ ...base, autoGateOff: true, otherUnsupportedLabels: ['Plan'] }))
      .toBe(`${AUTO_GATE_OFF_NOTE} Plan is not available for Claude Code (TUI).`)
  })
})

describe('plain mode names in the note', () => {
  it('strips a trailing "(unavailable)" the daemon put on a roster label', () => {
    expect(plainModeLabel('Plan (unavailable)')).toBe('Plan')
    expect(plainModeLabel('Accept Edits (Unavailable) ')).toBe('Accept Edits')
    expect(plainModeLabel('Plan')).toBe('Plan')
  })
  it('never lets the suffix reach the sentence', () => {
    const note = derivePermissionModeNote({
      providerLabel: 'smoke-stub', autoAdapterUnsupported: false, autoGateOff: false,
      otherUnsupportedLabels: ['Plan (unavailable)'],
    })
    expect(note).toBe('Plan is not available for smoke-stub.')
  })
})
