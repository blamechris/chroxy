/**
 * Composer controls that are disabled say why (#8222): while the dashboard is
 * not connected every control points at the status line with aria-describedby,
 * and none points at it while it is absent or the control is usable.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import { InputBar } from './InputBar'

afterEach(cleanup)

const REASON = 'Disconnected from the server.'
const voice = { isRecording: false, isAvailable: true, transcript: '', error: null, start: vi.fn(), stop: vi.fn() }

function bar(props: Partial<React.ComponentProps<typeof InputBar>> = {}) {
  return (
    <InputBar
      onSend={vi.fn()}
      onInterrupt={vi.fn()}
      onAttachFiles={vi.fn()}
      onEvaluate={vi.fn()}
      voiceInput={voice}
      controlledValue="a draft"
      onValueChange={vi.fn()}
      {...props}
    />
  )
}

function describedText(el: HTMLElement): string[] {
  const ids = (el.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean)
  return ids.map((id) => {
    const target = document.getElementById(id)
    expect(target, `aria-describedby points at a missing element: ${id}`).not.toBeNull()
    return target!.textContent ?? ''
  })
}

describe('not connected: every composer control points at the reason', () => {
  const controls: Array<[string, () => HTMLElement]> = [
    ['message textarea', () => screen.getByRole('textbox', { name: 'Message input' })],
    ['mic button', () => screen.getByTestId('mic-button')],
    ['Evaluate button', () => screen.getByTestId('evaluate-button')],
    ['Send button', () => screen.getByTestId('send-button')],
    ['Attach files button', () => screen.getByTestId('attach-button')],
  ]

  for (const [name, get] of controls) {
    it(`${name} is disabled and described by the status line`, () => {
      render(bar({ disabled: true, sendStatus: REASON }))
      const el = get()
      expect((el as HTMLButtonElement).disabled).toBe(true)
      expect(describedText(el)).toContain(REASON)
    })

    it(`${name} leaves no aria-describedby for the reason when the line is absent`, () => {
      render(bar({ disabled: true }))
      const ids = (get().getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean)
      for (const id of ids) expect(document.getElementById(id), `dangling id ${id}`).not.toBeNull()
      expect(screen.queryByTestId('input-bar-send-status')).toBeNull()
      expect(describedText(get())).not.toContain(REASON)
    })
  }

  it('the textarea keeps its shortcut-hint description and adds the reason after it', () => {
    render(bar({ disabled: true, sendStatus: REASON }))
    const texts = describedText(screen.getByRole('textbox', { name: 'Message input' }))
    expect(texts).toHaveLength(2)
    expect(texts[1]).toBe(REASON)
  })

  it('Send follow-up (a turn is running) is described by the reason too', () => {
    render(bar({ disabled: true, sendStatus: REASON, isBusy: true }))
    const send = screen.getByRole('button', { name: 'Send follow-up' }) as HTMLButtonElement
    expect(send.disabled).toBe(true)
    expect(describedText(send)).toEqual([REASON])
  })
})

describe('connected and ready: nothing points at a reason', () => {
  it('no control carries a reason description and no status line renders', () => {
    render(bar())
    expect(screen.queryByTestId('input-bar-send-status')).toBeNull()
    for (const id of ['mic-button', 'evaluate-button', 'send-button', 'attach-button']) {
      expect(screen.getByTestId(id).hasAttribute('aria-describedby'), id).toBe(false)
    }
    // The textarea keeps only its shortcut hint.
    expect(describedText(screen.getByRole('textbox', { name: 'Message input' }))).toHaveLength(1)
  })

  it('Evaluate with an empty draft is disabled with no reason and no description', () => {
    render(bar({ controlledValue: '' }))
    const evaluate = screen.getByTestId('evaluate-button') as HTMLButtonElement
    expect(evaluate.disabled).toBe(true)
    expect(evaluate.hasAttribute('aria-describedby')).toBe(false)
    expect(screen.queryByTestId('input-bar-send-status')).toBeNull()
  })
})

describe('the status line is a live region only for session readiness', () => {
  it('disabled (a connection phase): no role and no aria-live', () => {
    render(bar({ disabled: true, sendStatus: REASON }))
    const line = screen.getByTestId('input-bar-send-status')
    expect(line.hasAttribute('role')).toBe(false)
    expect(line.hasAttribute('aria-live')).toBe(false)
  })
  it('enabled (session initializing): role=status as before', () => {
    render(bar({ sendInhibited: true, sendStatus: 'Session initializing — your draft is kept.' }))
    expect(screen.getByTestId('input-bar-send-status').getAttribute('role')).toBe('status')
  })
})

describe('placeholder while disabled', () => {
  it('is the one passed in even while a turn is busy', () => {
    render(bar({ disabled: true, isBusy: true, placeholder: 'Reconnecting...' }))
    expect((screen.getByRole('textbox', { name: 'Message input' }) as HTMLTextAreaElement).placeholder).toBe('Reconnecting...')
  })
  it('enabled and busy: the follow-up placeholder, as before', () => {
    render(bar({ isBusy: true, placeholder: 'Type a message' }))
    expect((screen.getByRole('textbox', { name: 'Message input' }) as HTMLTextAreaElement).placeholder).toBe('Type to send follow-up...')
  })
})

describe('connected but the session is not ready', () => {
  const STATUS = 'Session initializing — your draft is kept.'
  it('Send is described by the status line; the controls that stay usable are not', () => {
    render(bar({ sendInhibited: true, sendStatus: STATUS }))
    const send = screen.getByTestId('send-button') as HTMLButtonElement
    expect(send.disabled).toBe(true)
    expect(describedText(send)).toEqual([STATUS])
    expect((screen.getByTestId('attach-button') as HTMLButtonElement).disabled).toBe(false)
    expect(screen.getByTestId('attach-button').hasAttribute('aria-describedby')).toBe(false)
    expect(describedText(screen.getByRole('textbox', { name: 'Message input' }))).toHaveLength(1)
  })
})
