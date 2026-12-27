import { describe, expect, it } from 'vitest'
import type { ConnectionPhase } from './types/connection'
import {
  AUTO_GATE_OFF_NOTE,
  CHECK_IN_DISABLED_REASONS,
  CONNECTION_MISSING_REASON,
  PROVIDER_CREDENTIALS_MISSING_TEXT,
  deriveCheckInDisabledReason,
  deriveCreateBlockedByConnectionReason,
  deriveUnreadyProviderNotes,
  COMPOSER_DISABLED_PLACEHOLDERS,
  COMPOSER_DISABLED_REASONS,
  COMPOSER_DISCONNECTED_RECONNECT_REASON,
  DISCONNECTED_BANNER_FALLBACK,
  CONNECTION_NOTE_MESSAGE_MAX,
  RESTORE_DRAFT_COMPOSER_BUSY_REASON,
  RESTORE_DRAFT_NEEDS_SESSION_REASON,
  RESTORE_DRAFT_SWITCH_REASON,
  SESSION_STARTING_REASON,
  SESSION_STARTING_TEXT,
  STOP_DISABLED_REASONS,
  connectionBillingText,
  resolveConnectionChoice,
  connectionReadinessText,
  deriveBlockedConnectionNotes,
  deriveCreatePermissionModeOptions,
  deriveComposerDisabledPlaceholder,
  deriveComposerDisabledReason,
  deriveRestoreDraftReason,
  deriveStopDisabledReason,
  derivePermissionModeNote,
  plainModeLabel,
  unsupportedPermissionModeLabel,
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

describe('connectionBillingText (#9747)', () => {
  const conn = (source: string, route: string) => ({ provenance: { source }, entitlement: { route } })

  it('speaks only for an explicit API connection', () => {
    expect(connectionBillingText(conn('configured', 'api'))).toMatch(/API key, not to a subscription/)
    expect(connectionBillingText(conn('configured', 'subscription'))).toBeNull()
    expect(connectionBillingText(conn('legacy', 'api'))).toBeNull()
    expect(connectionBillingText(undefined)).toBeNull()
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

describe('derivePermissionModeNote without a provider name', () => {
  it('says "this provider" rather than a blank or "null"', () => {
    const none = { providerLabel: null, autoAdapterUnsupported: false, autoGateOff: false, otherUnsupportedLabels: [] as string[] }
    expect(derivePermissionModeNote({ ...none, otherUnsupportedLabels: ['Plan'] }))
      .toBe('Plan is not available for this provider.')
    expect(derivePermissionModeNote({ ...none, autoAdapterUnsupported: true }))
      .toContain('Auto is unavailable for this provider:')
    expect(derivePermissionModeNote({ ...none, providerLabel: '  ', otherUnsupportedLabels: ['Plan'] }))
      .toBe('Plan is not available for this provider.')
  })
})

describe('unsupportedPermissionModeLabel', () => {
  it('names the provider the mode is not available for', () => {
    expect(unsupportedPermissionModeLabel('Plan', 'Claude Code (TUI)')).toBe('Plan (not available for Claude Code (TUI))')
  })
  it('replaces the daemon\'s "(unavailable)" suffix instead of stacking on it', () => {
    expect(unsupportedPermissionModeLabel('Plan (unavailable)', 'Codex')).toBe('Plan (not available for Codex)')
  })
  it('keeps a true "(unavailable)" when the provider is not known', () => {
    expect(unsupportedPermissionModeLabel('Plan', null)).toBe('Plan (unavailable)')
    expect(unsupportedPermissionModeLabel('Plan (unavailable)', undefined)).toBe('Plan (unavailable)')
    expect(unsupportedPermissionModeLabel('Plan', '  ')).toBe('Plan (unavailable)')
  })
})

describe('connectionReadinessText', () => {
  it('uses the daemon message, shortened', () => {
    expect(connectionReadinessText('blocked', '  No   credential. ')).toBe('No credential.')
    expect(connectionReadinessText('blocked', 'x'.repeat(500)).length).toBe(CONNECTION_NOTE_MESSAGE_MAX)
  })
  it('falls back by state when the message is null or blank', () => {
    expect(connectionReadinessText('blocked', null)).toBe('Not ready.')
    expect(connectionReadinessText('blocked', '   ')).toBe('Not ready.')
    expect(connectionReadinessText('unsupported', undefined)).toBe('Not supported on this host.')
  })
  it('says nothing for a connection that is neither blocked nor unsupported and has no message', () => {
    expect(connectionReadinessText('ready', null)).toBe('')
  })
})

describe('composer disabled reason per connection phase', () => {
  it('has the exact sentence for each disabled phase', () => {
    expect(deriveComposerDisabledReason('disconnected')).toBe('Disconnected from the server.')
    expect(deriveComposerDisabledReason('connecting')).toBe('Connecting — your draft is kept.')
    expect(deriveComposerDisabledReason('reconnecting')).toBe('Reconnecting — your draft is kept.')
    expect(deriveComposerDisabledReason('server_restarting')).toBe('Server restarting — your draft is kept.')
    expect(deriveComposerDisabledReason('server_down')).toBe('Server appears to be down — reconnect to send. Your draft is kept.')
  })
  it('is null when connected and for a phase it does not know', () => {
    expect(deriveComposerDisabledReason('connected')).toBeNull()
    expect(deriveComposerDisabledReason('toString' as ConnectionPhase)).toBeNull()
    expect(deriveComposerDisabledReason('' as ConnectionPhase)).toBeNull()
  })
  it('with no Reconnect button on screen, only server_down tells the user to reconnect', () => {
    const asksToReconnect = Object.entries(COMPOSER_DISABLED_REASONS)
      .filter(([, text]) => text.toLowerCase().includes('reconnect to send'))
      .map(([phase]) => phase)
    expect(asksToReconnect).toEqual(['server_down'])
  })
  it('every plain sentence but the disconnected one says the draft is kept; plain disconnected promises nothing', () => {
    for (const [phase, text] of Object.entries(COMPOSER_DISABLED_REASONS)) {
      expect(text.toLowerCase().includes('draft is kept'), phase).toBe(phase !== 'disconnected')
    }
  })
  it('disconnected with the Reconnect button on screen names the action and promises the draft (#9706)', () => {
    expect(COMPOSER_DISCONNECTED_RECONNECT_REASON).toBe('Disconnected — reconnect to send. Your draft is kept.')
    expect(deriveComposerDisabledReason('disconnected', { reconnectOffered: true })).toBe(COMPOSER_DISCONNECTED_RECONNECT_REASON)
  })
  it('disconnected without the button stays the plain fact, however the option is spelled', () => {
    expect(deriveComposerDisabledReason('disconnected', { reconnectOffered: false })).toBe('Disconnected from the server.')
    expect(deriveComposerDisabledReason('disconnected', {})).toBe('Disconnected from the server.')
    expect(deriveComposerDisabledReason('disconnected')).toBe('Disconnected from the server.')
    expect(deriveComposerDisabledReason('disconnected', { reconnectOffered: undefined })).toBe('Disconnected from the server.')
  })
  it('reconnectOffered changes no other phase and never makes a connected composer say anything', () => {
    for (const phase of ['connecting', 'reconnecting', 'server_restarting', 'server_down'] as ConnectionPhase[]) {
      expect(deriveComposerDisabledReason(phase, { reconnectOffered: true }), phase).toBe(deriveComposerDisabledReason(phase))
    }
    expect(deriveComposerDisabledReason('connected', { reconnectOffered: true })).toBeNull()
  })
  it('the banner fallback for a disconnect with no error text is the plain fact', () => {
    expect(DISCONNECTED_BANNER_FALLBACK).toBe('Disconnected from the server.')
    expect(DISCONNECTED_BANNER_FALLBACK).toBe(COMPOSER_DISABLED_REASONS.disconnected)
  })
  it('has one placeholder per phase, none for connected', () => {
    expect(deriveComposerDisabledPlaceholder('connecting')).toBe('Connecting...')
    expect(deriveComposerDisabledPlaceholder('reconnecting')).toBe('Reconnecting...')
    expect(deriveComposerDisabledPlaceholder('server_restarting')).toBe('Server restarting...')
    expect(deriveComposerDisabledPlaceholder('disconnected')).toBe('Disconnected')
    expect(deriveComposerDisabledPlaceholder('server_down')).toBe('Server appears to be down')
    expect(deriveComposerDisabledPlaceholder('connected')).toBeNull()
    // Every real phase but connected has a sentence and a placeholder.
    const phases: ConnectionPhase[] = ['disconnected', 'connecting', 'connected', 'reconnecting', 'server_restarting', 'server_down']
    for (const phase of phases.filter(p => p !== 'connected')) {
      expect(deriveComposerDisabledReason(phase), phase).toBeTruthy()
      expect(deriveComposerDisabledPlaceholder(phase), phase).toBeTruthy()
    }
    expect(Object.keys(COMPOSER_DISABLED_PLACEHOLDERS).sort()).toEqual(Object.keys(COMPOSER_DISABLED_REASONS).sort())
  })
})

describe('deriveStopDisabledReason (#9708)', () => {
  it('has one sentence per not-connected phase, the same phases the composer has, and none when connected', () => {
    expect(Object.keys(STOP_DISABLED_REASONS).sort()).toEqual(Object.keys(COMPOSER_DISABLED_REASONS).sort())
    for (const phase of Object.keys(COMPOSER_DISABLED_REASONS) as ConnectionPhase[]) {
      expect(deriveStopDisabledReason(phase), phase).toBe(STOP_DISABLED_REASONS[phase as keyof typeof STOP_DISABLED_REASONS])
      expect(deriveStopDisabledReason(phase), phase).toBeTruthy()
    }
    expect(deriveStopDisabledReason('connected')).toBeNull()
    expect(deriveStopDisabledReason('toString' as ConnectionPhase)).toBeNull()
  })
  it('is worded for Stop, says the turn may still be running, and promises no queued delivery', () => {
    for (const [phase, text] of Object.entries(STOP_DISABLED_REASONS)) {
      expect(text.startsWith('Stop cannot reach the server'), phase).toBe(true)
      expect(text.includes('may still be running'), phase).toBe(true)
      expect(/after|later|queued|will be sent/i.test(text), phase).toBe(false)
    }
  })
  it('only server_down tells the user to reconnect: that banner always has the button', () => {
    const asks = Object.entries(STOP_DISABLED_REASONS).filter(([, t]) => /reconnect first/i.test(t)).map(([p]) => p)
    expect(asks).toEqual(['server_down'])
  })
})

describe('deriveRestoreDraftReason', () => {
  const ok = { hasActiveSession: true, originalExists: true, originalIsActive: true, composerHasContent: false }
  it('is null when nothing blocks the restore', () => {
    expect(deriveRestoreDraftReason(ok)).toBeNull()
    expect(deriveRestoreDraftReason({ ...ok, originalExists: false, originalIsActive: false })).toBeNull()
  })
  it('asks for a session when none is active', () => {
    expect(deriveRestoreDraftReason({ ...ok, hasActiveSession: false })).toBe(RESTORE_DRAFT_NEEDS_SESSION_REASON)
    expect(RESTORE_DRAFT_NEEDS_SESSION_REASON).toBe('Open a session first.')
  })
  it('asks to switch when the original is open but not active', () => {
    expect(deriveRestoreDraftReason({ ...ok, originalIsActive: false })).toBe(RESTORE_DRAFT_SWITCH_REASON)
    expect(RESTORE_DRAFT_SWITCH_REASON).toBe('Switch to the original session to restore this draft.')
  })
  it('asks to clear the composer when it holds content', () => {
    expect(deriveRestoreDraftReason({ ...ok, composerHasContent: true })).toBe(RESTORE_DRAFT_COMPOSER_BUSY_REASON)
    expect(RESTORE_DRAFT_COMPOSER_BUSY_REASON).toBe('Clear the composer first.')
    // The original is closed: the draft would land in the active session, so a full composer is the only cause.
    expect(deriveRestoreDraftReason({ ...ok, originalExists: false, originalIsActive: false, composerHasContent: true }))
      .toBe(RESTORE_DRAFT_COMPOSER_BUSY_REASON)
  })
  it('with several causes, the first the user can act on wins', () => {
    expect(deriveRestoreDraftReason({ hasActiveSession: false, originalExists: true, originalIsActive: false, composerHasContent: true }))
      .toBe(RESTORE_DRAFT_NEEDS_SESSION_REASON)
    expect(deriveRestoreDraftReason({ hasActiveSession: true, originalExists: true, originalIsActive: false, composerHasContent: true }))
      .toBe(RESTORE_DRAFT_SWITCH_REASON)
  })
})

describe('a starting session', () => {
  it('has a short visible text and a full sentence', () => {
    expect(SESSION_STARTING_TEXT).toBe('Starting…')
    expect(SESSION_STARTING_REASON).toBe('Session starting — not ready to open yet')
  })
})

describe('deriveCreatePermissionModeOptions (#9729)', () => {
  const caps = (planMode?: boolean, autoPermissionMode?: boolean) => ({ planMode, autoPermissionMode })
  const roster = [
    { id: 'approve', label: 'Approve' },
    { id: 'acceptEdits', label: 'Accept Edits' },
    { id: 'auto', label: 'Auto (unavailable)', supported: false },
    { id: 'plan', label: 'Plan', supported: true },
  ]
  const find = (opts: ReturnType<typeof deriveCreatePermissionModeOptions>, id: string) => opts.find((o) => o.id === id)!

  it('uses the roster held for the chosen provider, judging support by its capabilities', () => {
    const opts = deriveCreatePermissionModeOptions({
      byProvider: { codex: roster }, provider: 'codex', capabilities: caps(false, true), autoGateOff: false,
    })
    expect(opts.map((o) => o.id)).toEqual(['approve', 'acceptEdits', 'auto', 'plan'])
    expect(find(opts, 'plan').selectable).toBe(false)
    expect(find(opts, 'plan').supported).toBe(false)
    // The roster's own flag for Auto is not the chosen provider's word.
    expect(find(opts, 'auto').selectable).toBe(true)
    expect(find(opts, 'auto').label).toBe('Auto')
    expect(find(opts, 'plan').rosterEntry).toBe(roster[3])
  })

  it('falls back to the standard four when no roster is held for it', () => {
    const opts = deriveCreatePermissionModeOptions({
      byProvider: { 'claude-sdk': roster }, provider: 'codex', capabilities: caps(true, true), autoGateOff: false,
    })
    expect(opts.map((o) => o.label)).toEqual(['Approve', 'Accept Edits', 'Auto', 'Plan'])
    expect(opts.every((o) => o.selectable && o.rosterEntry === null)).toBe(true)
  })

  it('lists Plan, not selectable, for a provider with no plan mode, even when the roster omits it', () => {
    const opts = deriveCreatePermissionModeOptions({
      byProvider: { p: roster.slice(0, 3) }, provider: 'p', capabilities: caps(false), autoGateOff: false,
    })
    expect(find(opts, 'plan').selectable).toBe(false)
  })

  it('marks Auto gated, not unsupported, when the server gate is off', () => {
    const opts = deriveCreatePermissionModeOptions({ byProvider: {}, provider: 'p', capabilities: caps(true, true), autoGateOff: true })
    expect(find(opts, 'auto')).toMatchObject({ selectable: false, gated: true, supported: true })
  })

  it('does not call Auto gated when the provider has none at all', () => {
    const opts = deriveCreatePermissionModeOptions({ byProvider: {}, provider: 'p', capabilities: caps(true, false), autoGateOff: true })
    expect(find(opts, 'auto')).toMatchObject({ selectable: false, gated: false, supported: false })
  })

  it('treats an unknown provider id, or none, as capable of everything', () => {
    for (const provider of ['nope', '', null, undefined]) {
      const opts = deriveCreatePermissionModeOptions({ byProvider: { codex: roster }, provider, capabilities: undefined, autoGateOff: false })
      expect(opts.every((o) => o.selectable)).toBe(true)
      expect(opts.every((o) => o.rosterEntry === null)).toBe(true)
    }
  })
})

describe('resolveConnectionChoice (#9747)', () => {
  const list = [{ id: 'auto' }, { id: 'key' }]
  it.each([
    ['nothing chosen yet: the first one', '', list, false, 'auto'],
    ['the choice is offered', 'key', list, false, 'key'],
    ['the list is empty during a reconnect: kept', 'key', undefined, false, 'key'],
    ['the list came back without it: kept, not swapped', 'key', [{ id: 'auto' }], false, 'key'],
    ['the provider changed: the first one of the new provider', 'key', [{ id: 'other' }], true, 'other'],
    ['the provider changed to one that has none', 'key', [], true, ''],
    ['the list came back empty: kept, not cleared', 'key', [], false, 'key'],
  ] as const)('%s', (_name, current, connections, changed, expected) => {
    expect(resolveConnectionChoice(current, connections, changed)).toBe(expected)
  })
})

describe('deriveCheckInDisabledReason (#9689)', () => {
  it.each(Object.keys(CHECK_IN_DISABLED_REASONS))('%s has a sentence', (phase) => {
    expect(deriveCheckInDisabledReason(phase as ConnectionPhase)).toBe(CHECK_IN_DISABLED_REASONS[phase as keyof typeof CHECK_IN_DISABLED_REASONS])
  })
  it('is null when connected', () => {
    expect(deriveCheckInDisabledReason('connected')).toBeNull()
  })
})

describe('deriveUnreadyProviderNotes (#9689)', () => {
  it('lists only unready providers, hint first then detail then the fallback', () => {
    const notes = deriveUnreadyProviderNotes([
      { id: 'a', label: 'Alpha', ready: true, auth: { hint: 'x' } },
      { id: 'b', label: 'Beta', ready: false, auth: { hint: 'Run `beta login`', detail: 'no key' } },
      { id: 'c', label: 'Gamma', ready: false, auth: { hint: '', detail: 'no key' } },
      { id: 'd', label: 'Delta', ready: false },
    ])
    expect(notes).toEqual([
      { id: 'b', text: 'Beta: Run `beta login`' },
      { id: 'c', text: 'Gamma: no key' },
      { id: 'd', text: `Delta: ${PROVIDER_CREDENTIALS_MISSING_TEXT}` },
    ])
  })
  it('shortens a long message and tolerates no list', () => {
    const [note] = deriveUnreadyProviderNotes([{ id: 'a', label: 'A', ready: false, auth: { hint: 'x'.repeat(500) } }])
    expect(note!.text.length).toBeLessThanOrEqual(3 + CONNECTION_NOTE_MESSAGE_MAX)
    expect(deriveUnreadyProviderNotes(undefined)).toEqual([])
  })
})

describe('deriveCreateBlockedByConnectionReason (#9689)', () => {
  const conn = (state: string, message?: string | null) => ({ readiness: { state, message } })
  it('is null when nothing is chosen or the connection is ready', () => {
    expect(deriveCreateBlockedByConnectionReason({ connectionId: '', selectedConnection: undefined })).toBeNull()
    expect(deriveCreateBlockedByConnectionReason({ connectionId: 'k', selectedConnection: conn('ready') })).toBeNull()
  })
  it('says the connection is gone when it is chosen but not listed', () => {
    expect(deriveCreateBlockedByConnectionReason({ connectionId: 'k', selectedConnection: undefined })).toBe(CONNECTION_MISSING_REASON)
  })
  it('uses the daemon message, or the plain fallback, for a blocked or unsupported connection', () => {
    expect(deriveCreateBlockedByConnectionReason({ connectionId: 'k', selectedConnection: conn('blocked', 'No API key set.') })).toBe('No API key set.')
    expect(deriveCreateBlockedByConnectionReason({ connectionId: 'k', selectedConnection: conn('blocked', null) })).toBe('Not ready.')
    expect(deriveCreateBlockedByConnectionReason({ connectionId: 'k', selectedConnection: conn('unsupported') })).toBe('Not supported on this host.')
  })
})
