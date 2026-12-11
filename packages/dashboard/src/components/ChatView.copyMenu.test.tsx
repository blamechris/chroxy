/**
 * #7363 (part 1) — right-click in chat copies the path, link or code under the
 * cursor. The pointer->text lookup (`caretProbe.at`) is replaced; everything
 * after it is the real code.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react'
import { ChatView, type ChatViewMessage } from './ChatView'
import { caretProbe } from '../lib/chatCopyTargets'
import { writeText } from '../utils/clipboard'
import { useConnectionStore } from '../store/connection'

vi.mock('../utils/clipboard', () => ({ writeText: vi.fn() }))
const mockWriteText = vi.mocked(writeText)

beforeEach(() => {
  mockWriteText.mockReset()
  mockWriteText.mockResolvedValue(true)
  useConnectionStore.setState({ serverErrors: [] })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  window.getSelection()?.removeAllRanges()
})

const reply = (content: string, type: ChatViewMessage['type'] = 'response'): ChatViewMessage => ({
  id: 'm1', type, content, timestamp: 1000,
})

/** Point the stubbed caret lookup at `needle` inside the text node containing it. */
function pointAt(needle: string, within: number = 0) {
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
  let n: Node | null
  while ((n = walker.nextNode())) {
    const text = (n as Text).data
    const idx = text.indexOf(needle)
    if (idx >= 0 && n.parentElement?.closest('.msg')) {
      vi.spyOn(caretProbe, 'at').mockReturnValue({ node: n as Text, offset: idx + within })
      return n as Text
    }
  }
  throw new Error(`text not found: ${needle}`)
}

function rightClick(el: Element, init: MouseEventInit = {}): MouseEvent {
  const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 50, ...init })
  act(() => { el.dispatchEvent(ev) })
  return ev
}

const items = () => screen.queryAllByRole('menuitem').map((li) => li.textContent)

describe('ChatView right-click copy menu (#7363)', () => {
  it('a path in an assistant message offers Copy path and copies exactly it', async () => {
    render(<ChatView isStreaming={false} messages={[reply('Handoff is at ~/notes/team-docs/handoffs/NEXT-project.md for you.')]} />)
    const text = pointAt('~/notes', 4)
    const ev = rightClick(text.parentElement!)
    expect(ev.defaultPrevented).toBe(true)
    expect(items()).toEqual(['Copy path'])
    fireEvent.click(screen.getByText('Copy path'))
    await waitFor(() => expect(mockWriteText).toHaveBeenCalledTimes(1))
    expect(mockWriteText).toHaveBeenCalledWith('~/notes/team-docs/handoffs/NEXT-project.md')
    expect(screen.queryByTestId('session-context-menu')).toBeNull()
  })

  it('a path in a user message offers Copy path', () => {
    render(<ChatView isStreaming={false} messages={[reply('look at docs/guide.md please', 'user_input')]} />)
    const text = pointAt('docs/guide.md', 2)
    rightClick(text.parentElement!)
    expect(items()).toEqual(['Copy path'])
  })

  it('a path with a line reference offers both items, each copying the right string', async () => {
    render(<ChatView isStreaming={false} messages={[reply('Fails at packages/server/src/x.js:120:7 today')]} />)
    const text = pointAt('packages/server', 3)
    rightClick(text.parentElement!)
    expect(items()).toEqual(['Copy path', 'Copy path with line'])
    fireEvent.click(screen.getByText('Copy path'))
    await waitFor(() => expect(mockWriteText).toHaveBeenCalledWith('packages/server/src/x.js'))

    rightClick(text.parentElement!)
    fireEvent.click(screen.getByText('Copy path with line'))
    await waitFor(() => expect(mockWriteText).toHaveBeenLastCalledWith('packages/server/src/x.js:120:7'))
  })

  it('a rendered link offers Copy link with the href', async () => {
    render(<ChatView isStreaming={false} messages={[reply('Read [the docs](https://example.com/a/b) now')]} />)
    const a = document.querySelector('.msg a[href]')!
    vi.spyOn(caretProbe, 'at').mockReturnValue(null)
    const ev = rightClick(a)
    expect(ev.defaultPrevented).toBe(true)
    expect(items()).toEqual(['Copy link'])
    fireEvent.click(screen.getByText('Copy link'))
    await waitFor(() => expect(mockWriteText).toHaveBeenCalledWith('https://example.com/a/b'))
  })

  it('a bare URL in plain text offers Copy link', async () => {
    render(<ChatView isStreaming={false} messages={[reply('go to https://example.com/x?y=1 soon', 'user_input')]} />)
    const text = pointAt('https://', 3)
    rightClick(text.parentElement!)
    fireEvent.click(screen.getByText('Copy link'))
    await waitFor(() => expect(mockWriteText).toHaveBeenCalledWith('https://example.com/x?y=1'))
  })

  it('inline code offers Copy code with its text', async () => {
    render(<ChatView isStreaming={false} messages={[reply('Run `npm run build` first')]} />)
    const code = document.querySelector('.msg code')!
    pointAt('npm run build', 1)
    rightClick(code)
    expect(items()).toEqual(['Copy code'])
    fireEvent.click(screen.getByText('Copy code'))
    await waitFor(() => expect(mockWriteText).toHaveBeenCalledWith('npm run build'))
  })

  it('inline code that holds a path with a line offers Copy path then Copy code', async () => {
    render(<ChatView isStreaming={false} messages={[reply('See `src/a/b.ts:9` there')]} />)
    const code = document.querySelector('.msg code')!
    pointAt('src/a', 1)
    rightClick(code)
    expect(items()).toEqual(['Copy path', 'Copy code'])
    fireEvent.click(screen.getByText('Copy path'))
    await waitFor(() => expect(mockWriteText).toHaveBeenCalledWith('src/a/b.ts'))
  })

  it('inline code that is exactly a path offers only Copy code', () => {
    render(<ChatView isStreaming={false} messages={[reply('See `src/a/b.ts` there')]} />)
    pointAt('src/a', 1)
    rightClick(document.querySelector('.msg code')!)
    expect(items()).toEqual(['Copy code'])
  })

  it('a code block offers Copy block, equal to what the block copy button copies', async () => {
    render(<ChatView isStreaming={false} messages={[reply('Here:\n\n```js\nconst a = 1\nconst b = 2\n```\n')]} />)
    const code = document.querySelector('.msg pre code')!
    vi.spyOn(caretProbe, 'at').mockReturnValue(null)
    const ev = rightClick(code)
    expect(ev.defaultPrevented).toBe(true)
    expect(items()).toEqual(['Copy block'])
    fireEvent.click(screen.getByText('Copy block'))
    await waitFor(() => expect(mockWriteText).toHaveBeenCalledTimes(1))
    const viaMenu = mockWriteText.mock.calls[0]![0]

    mockWriteText.mockClear()
    fireEvent.click(document.querySelector('.code-copy-btn')!)
    await waitFor(() => expect(mockWriteText).toHaveBeenCalledTimes(1))
    expect(viaMenu).toBe(mockWriteText.mock.calls[0]![0])
    expect(viaMenu).toBe('const a = 1\nconst b = 2\n')
  })

  it('a path inside a code block offers Copy path then Copy block', () => {
    render(<ChatView isStreaming={false} messages={[reply('```\ncat ./scripts/run.sh\n```\n')]} />)
    const code = document.querySelector('.msg pre code')!
    pointAt('./scripts', 3)
    rightClick(code)
    expect(items()).toEqual(['Copy path', 'Copy block'])
  })

  it('a failed copy reports failure and never reports success', async () => {
    mockWriteText.mockResolvedValue(false)
    render(<ChatView isStreaming={false} messages={[reply('at docs/guide.md here')]} />)
    const text = pointAt('docs/guide.md', 2)
    rightClick(text.parentElement!)
    fireEvent.click(screen.getByText('Copy path'))
    await waitFor(() => expect(useConnectionStore.getState().serverErrors.length).toBe(1))
    const err = useConnectionStore.getState().serverErrors[0]!
    expect(err.message).toBe('Failed to copy to clipboard. Please try again.')
    expect(err.severity).toBe('warning')
  })

  describe('leaves the browser menu alone', () => {
    it('when nothing recognised is under the cursor', () => {
      render(<ChatView isStreaming={false} messages={[reply('just some prose and/or words')]} />)
      const text = pointAt('and/or', 1)
      const ev = rightClick(text.parentElement!)
      expect(ev.defaultPrevented).toBe(false)
      expect(screen.queryByTestId('session-context-menu')).toBeNull()
    })

    it('when no caret API gives a text node', () => {
      render(<ChatView isStreaming={false} messages={[reply('at docs/guide.md here')]} />)
      vi.spyOn(caretProbe, 'at').mockReturnValue(null)
      const ev = rightClick(document.querySelector('.msg')!)
      expect(ev.defaultPrevented).toBe(false)
    })

    it('when text is selected', () => {
      render(<ChatView isStreaming={false} messages={[reply('at docs/guide.md here')]} />)
      const text = pointAt('docs/guide.md', 2)
      const range = document.createRange()
      range.setStart(text, 0)
      range.setEnd(text, 5)
      window.getSelection()!.addRange(range)
      const ev = rightClick(text.parentElement!)
      expect(ev.defaultPrevented).toBe(false)
      expect(screen.queryByTestId('session-context-menu')).toBeNull()
    })

    it('when Shift is held', () => {
      render(<ChatView isStreaming={false} messages={[reply('at docs/guide.md here')]} />)
      const text = pointAt('docs/guide.md', 2)
      const ev = rightClick(text.parentElement!, { shiftKey: true })
      expect(ev.defaultPrevented).toBe(false)
      expect(screen.queryByTestId('session-context-menu')).toBeNull()
    })

    it('inside a form control that sits in a message', () => {
      render(<ChatView isStreaming={false} messages={[reply('at docs/guide.md here')]} />)
      const msg = document.querySelector('.msg')!
      const ta = document.createElement('textarea')
      ta.value = 'docs/guide.md'
      msg.appendChild(ta)
      const text = pointAt('docs/guide.md', 2)
      vi.spyOn(caretProbe, 'at').mockReturnValue({ node: text, offset: 2 })
      const ev = rightClick(ta)
      expect(ev.defaultPrevented).toBe(false)
      expect(screen.queryByTestId('session-context-menu')).toBeNull()
    })

    it('on a system message', () => {
      render(<ChatView isStreaming={false} messages={[reply('see docs/guide.md', 'system')]} />)
      const text = pointAt('docs/guide.md', 2)
      const ev = rightClick(text.parentElement!)
      expect(ev.defaultPrevented).toBe(false)
    })
  })

  it('still offers the menu when the browser auto-selected the word at right-mousedown', () => {
    render(<ChatView isStreaming={false} messages={[reply('at docs/guide.md here')]} />)
    const text = pointAt('docs/guide.md', 2)
    const target = text.parentElement!
    // Nothing was selected when the button went down ...
    fireEvent.mouseDown(target, { button: 2 })
    // ... then the browser selected the word under the pointer.
    const range = document.createRange()
    range.setStart(text, 3)
    range.setEnd(text, 8)
    window.getSelection()!.addRange(range)
    const ev = rightClick(target)
    expect(ev.defaultPrevented).toBe(true)
    expect(items()).toEqual(['Copy path'])
  })

  it('keeps the browser menu when text was already selected at right-mousedown', () => {
    render(<ChatView isStreaming={false} messages={[reply('at docs/guide.md here')]} />)
    const text = pointAt('docs/guide.md', 2)
    const range = document.createRange()
    range.setStart(text, 0)
    range.setEnd(text, 5)
    window.getSelection()!.addRange(range)
    const target = text.parentElement!
    fireEvent.mouseDown(target, { button: 2 })
    const ev = rightClick(target)
    expect(ev.defaultPrevented).toBe(false)
  })

  it('menu labels are fixed strings, never message content', () => {
    render(<ChatView isStreaming={false} messages={[reply('at docs/guide.md:5 here')]} />)
    const text = pointAt('docs/guide.md', 2)
    rightClick(text.parentElement!)
    for (const label of items()) expect(label).not.toContain('guide')
  })
})
