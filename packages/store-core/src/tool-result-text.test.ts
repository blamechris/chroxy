import { describe, it, expect } from 'vitest'
import { getStoppedToolOutput, unwrapToolResultText } from './tool-result-text'

describe('getStoppedToolOutput (#9783)', () => {
  it.each([
    undefined, '', '  ', 'Interrupted by user before execution', 'Request cancelled',
    'Stopped. Check whether it took effect before retrying.',
    'Stopped before this tool returned a result. Check whether it took effect before retrying.',
  ])('omits the no-output result %j', (result) => {
    expect(getStoppedToolOutput(result, 'user_stop')).toBeUndefined()
  })

  it.each([
    'stdout: line-one\n[aborted, exit=killed, signal=SIGTERM, ~2600ms]',
    'Request cancelled\nthis is command output, not a cancellation placeholder',
    '  stderr: partial output  ',
  ])('preserves output verbatim: %j', (result) => {
    expect(getStoppedToolOutput(result, 'user_stop')).toBe(result)
  })

  it.each(['user_stop_before_run', 'permission_mode_switch', 'future_reason', undefined])(
    'leaves other termination reasons unchanged: %j', (reason) => {
      expect(getStoppedToolOutput('result', reason)).toBeUndefined()
    },
  )
})

// #5800 — moved verbatim from packages/dashboard/src/lib/tool-result-text.test.ts
// when the implementation was hoisted into store-core. The dashboard keeps a
// thin test (importing through the re-export shim) to prove the shim resolves.
describe('unwrapToolResultText (#5778 / #5800)', () => {
  it('passes plain strings through unchanged', () => {
    expect(unwrapToolResultText('total 0\ndrwxr-xr-x')).toBe('total 0\ndrwxr-xr-x')
  })

  it('unwraps a stdout/stderr JSON envelope to stdout text', () => {
    const envelope = JSON.stringify({
      stdout: 'total 0\ndrwxr-xr-x@ 2 blamechris staff 64 Jun 14',
      stderr: '',
      interrupted: false,
    })
    expect(unwrapToolResultText(envelope)).toBe('total 0\ndrwxr-xr-x@ 2 blamechris staff 64 Jun 14')
  })

  it('appends stderr after stdout when both are present', () => {
    const envelope = JSON.stringify({ stdout: 'out line', stderr: 'err line' })
    expect(unwrapToolResultText(envelope)).toBe('out line\nerr line')
  })

  it('does not double a trailing newline when stdout already ends in one', () => {
    const envelope = JSON.stringify({ stdout: 'out line\n', stderr: 'err line' })
    // Exactly one newline between the streams — no blank line.
    expect(unwrapToolResultText(envelope)).toBe('out line\nerr line')
  })

  it('coerces a non-string input to a safe string', () => {
    expect(unwrapToolResultText(null as unknown as string)).toBe('')
    expect(unwrapToolResultText(undefined as unknown as string)).toBe('')
    expect(unwrapToolResultText(42 as unknown as string)).toBe('42')
  })

  it('never throws on exotic non-string values (null-prototype object)', () => {
    // Object.create(null) has no toString/valueOf, so String() would throw.
    expect(unwrapToolResultText(Object.create(null) as unknown as string)).toBe('')
  })

  it('renders stderr alone when stdout is empty', () => {
    const envelope = JSON.stringify({ stdout: '', stderr: 'boom' })
    expect(unwrapToolResultText(envelope)).toBe('boom')
  })

  it('leaves JSON objects without stdout/stderr untouched', () => {
    const json = JSON.stringify({ foo: 'bar' })
    expect(unwrapToolResultText(json)).toBe(json)
  })

  it('falls back to the original string on invalid JSON', () => {
    expect(unwrapToolResultText('{not valid json')).toBe('{not valid json')
  })

  it('does not munge plain text that merely starts with a brace', () => {
    expect(unwrapToolResultText('{ this is just text }')).toBe('{ this is just text }')
  })

  it('leaves JSON arrays untouched', () => {
    const arr = JSON.stringify([1, 2, 3])
    expect(unwrapToolResultText(arr)).toBe(arr)
  })
})
