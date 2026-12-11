/**
 * #6777 — a click on a custom agent puts `@name ` into the REAL composer.
 *
 * The real InputBar is driven by an App-like parent (controlled draft, as App's
 * `inputDraftsRef` + `handleDraftChange`) and the real `useMentionAgent` hook.
 * The agent list is a synthetic fixture in a mocked store.
 */
import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, cleanup, screen, fireEvent, act } from '@testing-library/react'
import { useCallback, useRef, useState } from 'react'
import type { CustomAgent } from '@chroxy/store-core'
import { InputBar } from './InputBar'
import { SidebarAgentsView } from './SidebarAgentsView'
import { useMentionAgent } from '../hooks/useMentionAgent'

let mockAgents: CustomAgent[] = []
const mockFetch = vi.fn()
vi.mock('../store/connection', () => ({
  useConnectionStore: (selector: (s: Record<string, unknown>) => unknown) => selector({
    customAgents: mockAgents,
    activeSessionId: 'sess-a',
    connectionPhase: 'connected',
    fetchCustomAgents: mockFetch,
  }),
}))

const FILES = [{ path: 'README.md', type: 'file' as const, size: 1 }]

function Harness({ onSend, onFileTrigger }: { onSend: (t: string) => void; onFileTrigger: () => void }) {
  const draftRef = useRef('')
  const [draft, setDraftState] = useState('')
  const setDraft = useCallback((next: string) => {
    draftRef.current = next
    setDraftState(next)
  }, [])
  const mention = useMentionAgent({ draftValue: draft, getDraft: () => draftRef.current, setDraft })
  return (
    <div>
      <SidebarAgentsView onMention={mention} />
      <InputBar
        onSend={onSend}
        onInterrupt={vi.fn()}
        sendOnEnter
        filePickerFiles={FILES}
        onFileTrigger={onFileTrigger}
        controlledValue={draft}
        onValueChange={setDraft}
      />
    </div>
  )
}

function setup(agents: CustomAgent[] = [{ name: 'reviewer', description: 'Reviews code', source: 'project' }]) {
  mockAgents = agents
  const onSend = vi.fn()
  const onFileTrigger = vi.fn()
  const ui = render(<Harness onSend={onSend} onFileTrigger={onFileTrigger} />)
  // Deliver the reply to the view's request (a new array identity).
  mockAgents = [...agents]
  ui.rerender(<Harness onSend={onSend} onFileTrigger={onFileTrigger} />)
  const textarea = ui.container.querySelector('.input-bar textarea') as HTMLTextAreaElement
  const row = (source = 'project', name = 'reviewer') =>
    screen.getByTestId(`sidebar-agents-view-row-${source}-${name}`)
  return { ui, onSend, onFileTrigger, textarea, row }
}

function type(textarea: HTMLTextAreaElement, text: string, caret = text.length) {
  textarea.focus()
  fireEvent.change(textarea, { target: { value: text, selectionStart: caret, selectionEnd: caret } })
  textarea.setSelectionRange(caret, caret)
}

afterEach(() => {
  cleanup()
  mockAgents = []
})

describe('mentioning a custom agent from the sidebar (#6777)', () => {
  it('fills an empty composer with "@name " and focuses it', () => {
    const { textarea, row } = setup()
    fireEvent.click(row())
    expect(textarea.value).toBe('@reviewer ')
    expect(document.activeElement).toBe(textarea)
    expect(textarea.selectionStart).toBe('@reviewer '.length)
  })

  it('keeps what was typed and appends after it, with a space before the @', () => {
    const { textarea, row } = setup()
    type(textarea, 'please run')
    fireEvent.click(row())
    expect(textarea.value).toBe('please run @reviewer ')
  })

  it('inserts at the caret in the middle of the text without losing either side', () => {
    const { textarea, row } = setup()
    type(textarea, 'ask  now', 4)
    fireEvent.click(row())
    expect(textarea.value).toBe('ask @reviewer now')
    expect(textarea.selectionStart).toBe(4 + '@reviewer '.length)
  })

  it('does not double the space when whitespace follows the caret', () => {
    const { textarea, row } = setup()
    type(textarea, 'hello world', 5)
    fireEvent.click(row())
    expect(textarea.value).toBe('hello @reviewer world')
    expect(textarea.selectionStart).toBe('hello @reviewer '.length)
  })

  it('does nothing when no composer is mounted, and leaves nothing pending for a later one', () => {
    mockAgents = [{ name: 'reviewer', description: '', source: 'project' }]
    const setDraft = vi.fn()
    function NoComposer({ show }: { show: boolean }) {
      const mention = useMentionAgent({ draftValue: '', getDraft: () => '', setDraft })
      return (
        <div>
          <button data-testid="go" onClick={() => mention('reviewer')} />
          {show && <div className="input-bar"><textarea defaultValue="" /></div>}
        </div>
      )
    }
    const ui = render(<NoComposer show={false} />)
    fireEvent.click(screen.getByTestId('go'))
    expect(setDraft).not.toHaveBeenCalled()
    ui.rerender(<NoComposer show />)
    expect(document.activeElement).not.toBe(ui.container.querySelector('textarea'))
  })

  it('adds a space when the character before the caret is not whitespace', () => {
    const { textarea, row } = setup()
    type(textarea, 'askhere', 3)
    fireEvent.click(row())
    expect(textarea.value).toBe('ask @reviewer here')
  })

  it('never sends and never opens the @ file picker', () => {
    const { textarea, row, onSend, onFileTrigger } = setup()
    type(textarea, 'look at ')
    fireEvent.click(row())
    expect(textarea.value).toBe('look at @reviewer ')
    expect(onSend).not.toHaveBeenCalled()
    expect(onFileTrigger).not.toHaveBeenCalled()
    expect(screen.queryByTestId('file-picker')).toBeNull()
    // Even with the caret parked right after the mention's name boundary.
    act(() => { textarea.setSelectionRange(textarea.value.length - 1, textarea.value.length - 1) })
    fireEvent.select(textarea)
    expect(screen.queryByTestId('file-picker')).toBeNull()
  })

  it('a second mention adds to the first', () => {
    const { textarea, row } = setup([
      { name: 'reviewer', description: '', source: 'project' },
      { name: 'planner', description: '', source: 'user' },
    ])
    fireEvent.click(row())
    fireEvent.click(row('user', 'planner'))
    expect(textarea.value).toBe('@reviewer @planner ')
  })
})
