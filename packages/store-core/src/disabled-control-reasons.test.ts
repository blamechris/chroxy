import { describe, expect, it } from 'vitest'
import type { ConnectionPhase } from './types/connection'
import {
  AUTO_GATE_OFF_NOTE,
  CHECK_IN_DISCONNECTED_REASON,
  CHECK_IN_RECONNECTING_REASON,
  CONNECTION_NOTE_MESSAGE_MAX,
  checkInChipLabel,
  deriveBlockedConnectionNotes,
  deriveCheckInReason,
  derivePermissionModeNote,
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

describe('deriveCheckInReason', () => {
  it('has no reason while connected', () => {
    expect(deriveCheckInReason('connected')).toBeNull()
  })
  it('says to reconnect when disconnected or the reconnect ladder gave up', () => {
    for (const phase of ['disconnected', 'server_down'] as ConnectionPhase[]) {
      expect(deriveCheckInReason(phase)).toBe(CHECK_IN_DISCONNECTED_REASON)
    }
  })
  it('says it resolves itself while connecting / reconnecting / restarting', () => {
    for (const phase of ['connecting', 'reconnecting', 'server_restarting'] as ConnectionPhase[]) {
      expect(deriveCheckInReason(phase)).toBe(CHECK_IN_RECONNECTING_REASON)
    }
  })
  it('puts the reason after the elapsed time in the label, and nothing when enabled', () => {
    expect(checkInChipLabel('4m', null)).toBe('Agent quiet for 4m')
    expect(checkInChipLabel('4m', CHECK_IN_DISCONNECTED_REASON))
      .toBe('Agent quiet for 4m. Disconnected — reconnect to check in.')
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
