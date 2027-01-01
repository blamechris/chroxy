/**
 * #7363 (part 1) — right-click in chat copies the path, link or code under the
 * cursor. The pointer->text lookup (`caretProbe.at`) is replaced; everything
 * after it is the real code.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react'
import { ChatView, type ChatViewMessage } from './ChatView'
import { caretProbe, geometryProbe } from '../lib/chatCopyTargets'
import { writeText } from '../utils/clipboard'
import { useConnectionStore } from '../store/connection'

vi.mock('../utils/clipboard', () => ({ writeText: vi.fn() }))
const mockWriteText = vi.mocked(writeText)

beforeEach(() => {
  // jsdom has no layout: by default the pointer is "on" whatever text it is asked about.
  vi.spyOn(geometryProbe, 'pointInRange').mockReturnValue(true)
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

    it('when Shift is held', () => {
      render(<ChatView isStreaming={false} messages={[reply('at docs/guide.md here')]} />)
      const text = pointAt('docs/guide.md', 2)
      const ev = rightClick(text.parentElement!, { shiftKey: true })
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

  it('menu labels are fixed strings, never message content', () => {
    render(<ChatView isStreaming={false} messages={[reply('at docs/guide.md:5 here')]} />)
    const text = pointAt('docs/guide.md', 2)
    rightClick(text.parentElement!)
    for (const label of items()) expect(label).not.toContain('guide')
  })
})

/** Click an item and return exactly what was written to the clipboard. */
async function choose(label: string): Promise<string> {
  mockWriteText.mockClear()
  fireEvent.click(screen.getByText(label))
  await waitFor(() => expect(mockWriteText).toHaveBeenCalledTimes(1))
  return mockWriteText.mock.calls[0]![0]
}

function show(markdown: string, type: ChatViewMessage['type'] = 'response') {
  render(<ChatView isStreaming={false} messages={[reply(markdown, type)]} />)
}

describe('whole token or nothing, from real rendered markup (#7363 item 1)', () => {
  it('$HOME/notes/a.md in a bash block is not a path: only Copy block', () => {
    show('```bash\ncat $HOME/notes/a.md\n```\n')
    const t = pointAt('notes', 2)
    const ev = rightClick(t.parentElement!)
    expect(ev.defaultPrevented).toBe(true)
    expect(items()).toEqual(['Copy block'])
  })

  it.each(['/var', 'x.log'])('right-click %s in a bash block copies the whole /var/backups/2026-12-11/x.log', async (needle) => {
    show('```bash\ntail /var/backups/2026-12-11/x.log\n```\n')
    const t = pointAt(needle, 1)
    rightClick(t.parentElement!)
    expect(items()).toEqual(['Copy path', 'Copy block'])
    expect(await choose('Copy path')).toBe('/var/backups/2026-12-11/x.log')
  })

  it('url(./img/logo.png) in a css block is not a path: only Copy block', () => {
    show('```css\nbackground: url(./img/logo.png);\n```\n')
    const t = pointAt('./img/logo', 3)
    rightClick(t.parentElement!)
    expect(items()).toEqual(['Copy block'])
  })

  it.each(['guide', 'docs'])('emphasis split: right-click %s copies docs/guide.md whole', async (needle) => {
    show('see *docs*/guide.md for details')
    const t = pointAt(needle, 1)
    const ev = rightClick(t.parentElement!)
    expect(ev.defaultPrevented).toBe(true)
    expect(items()).toEqual(['Copy path'])
    expect(await choose('Copy path')).toBe('docs/guide.md')
  })

  it('a path in a list item', async () => {
    show('- open ./a/b.md now\n- other')
    rightClick(pointAt('./a/b', 2).parentElement!)
    expect(await choose('Copy path')).toBe('./a/b.md')
  })

  it('a path in a table cell', async () => {
    show('| file | note |\n| --- | --- |\n| packages/x/y.ts | hi |\n')
    rightClick(pointAt('packages/x', 2).parentElement!)
    expect(await choose('Copy path')).toBe('packages/x/y.ts')
  })

  it('a bold path', async () => {
    show('open **docs/guide.md** now')
    rightClick(pointAt('docs/guide', 2).parentElement!)
    expect(await choose('Copy path')).toBe('docs/guide.md')
  })

  it('does not join text across two list items', async () => {
    show('- ./a/b\n- c.md')
    rightClick(pointAt('./a/b', 2).parentElement!)
    expect(items()).toEqual(['Copy path'])
    // Without a separator between the items this would copy ./a/bc.md.
    expect(await choose('Copy path')).toBe('./a/b')
  })
})

describe('blank space does not open the menu (#7363 item 2)', () => {
  beforeEach(() => {
    vi.mocked(geometryProbe.pointInRange).mockReturnValue(false)
  })

  it('a paragraph ending in a path: nothing, event not prevented', () => {
    show('See docs/guide.md')
    const ev = rightClick(pointAt('docs/guide', 2).parentElement!)
    expect(ev.defaultPrevented).toBe(false)
    expect(screen.queryByTestId('session-context-menu')).toBeNull()
  })

  it('inside a code block it still offers Copy block', () => {
    show('```\nsee docs/guide.md\n```\n')
    const ev = rightClick(pointAt('docs/guide', 2).parentElement!)
    expect(ev.defaultPrevented).toBe(true)
    expect(items()).toEqual(['Copy block'])
  })

  it('inside inline code it still offers Copy code', () => {
    show('See `docs/guide.md:3` here')
    const ev = rightClick(document.querySelector('.msg code')!)
    expect(ev.defaultPrevented).toBe(true)
    expect(items()).toEqual(['Copy code'])
  })
})

describe('element targets do not need the caret lookup (#7363 item 3)', () => {
  beforeEach(() => {
    vi.spyOn(caretProbe, 'at').mockReturnValue(null)
  })

  it('link, inline code and code block keep their items', () => {
    show('A [docs](https://example.com/a) and `npm run x` and\n\n```\nls -la\n```\n')
    rightClick(document.querySelector('.msg a[href]')!)
    expect(items()).toEqual(['Copy link'])
    cleanup()
    show('A `npm run x` here')
    rightClick(document.querySelector('.msg code')!)
    expect(items()).toEqual(['Copy code'])
    cleanup()
    show('```\nls -la\n```\n')
    rightClick(document.querySelector('.msg pre')!)
    expect(items()).toEqual(['Copy block'])
  })

  it('a plain-text path is left alone', () => {
    show('See docs/guide.md here')
    const ev = rightClick(document.querySelector('.msg p')!)
    expect(ev.defaultPrevented).toBe(false)
  })
})

describe('selection rule (#7363 item 4)', () => {
  let selInside = true
  beforeEach(() => {
    selInside = true
    // The selection under test is the text "docs"; any other range (a token) is "under the pointer".
    vi.mocked(geometryProbe.pointInRange).mockImplementation((r) => (r.toString() === 'docs' ? selInside : true))
  })

  function select(text: Text, a: number, b: number) {
    const range = document.createRange()
    range.setStart(text, a)
    range.setEnd(text, b)
    const sel = window.getSelection()!
    sel.removeAllRanges()
    sel.addRange(range)
  }

  it('pointer inside the selection leaves the event alone', () => {
    show('at docs/guide.md here')
    const t = pointAt('docs/guide.md', 2)
    select(t, 3, 7)
    const ev = rightClick(t.parentElement!)
    expect(ev.defaultPrevented).toBe(false)
    expect(screen.queryByTestId('session-context-menu')).toBeNull()
  })

  it('a selection elsewhere on the page does not suppress the menu', () => {
    show('at docs/guide.md here')
    const t = pointAt('docs/guide.md', 2)
    select(t, 3, 7)
    selInside = false
    const ev = rightClick(t.parentElement!)
    expect(ev.defaultPrevented).toBe(true)
    expect(items()).toEqual(['Copy path'])
  })

  it('a stale sample from an earlier mousedown is ignored', () => {
    show('at docs/guide.md here')
    const t = pointAt('docs/guide.md', 2)
    select(t, 3, 7)
    fireEvent.mouseDown(t.parentElement!, { button: 2, clientX: 10, clientY: 10 }) // sampled: inside
    selInside = false
    // A later, unrelated right-click elsewhere (no matching mousedown).
    const ev = rightClick(t.parentElement!, { clientX: 300, clientY: 200 })
    expect(ev.defaultPrevented).toBe(true)
  })

  it('a non-menu mousedown discards the sample', () => {
    show('at docs/guide.md here')
    const t = pointAt('docs/guide.md', 2)
    select(t, 3, 7)
    fireEvent.mouseDown(t.parentElement!, { button: 2, clientX: 40, clientY: 50 })
    fireEvent.mouseDown(t.parentElement!, { button: 0, clientX: 40, clientY: 50 })
    selInside = false
    const ev = rightClick(t.parentElement!)
    expect(ev.defaultPrevented).toBe(true)
  })

  it('Ctrl + primary button is sampled like a right button', () => {
    show('at docs/guide.md here')
    const t = pointAt('docs/guide.md', 2)
    select(t, 3, 7)
    fireEvent.mouseDown(t.parentElement!, { button: 0, ctrlKey: true, clientX: 40, clientY: 50 })
    selInside = false // changed after the sample: the sample must win for this gesture
    const ev = rightClick(t.parentElement!)
    expect(ev.defaultPrevented).toBe(false)
  })

  it('clears a selection the browser added for this click as the menu opens', () => {
    show('at docs/guide.md here')
    const t = pointAt('docs/guide.md', 2)
    // jsdom's focus() collapses the selection when the menu focuses its first row; a browser does not.
    vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(() => {})
    window.getSelection()!.removeAllRanges()
    fireEvent.mouseDown(t.parentElement!, { button: 2, clientX: 40, clientY: 50 })
    select(t, 3, 7) // the browser selects the word under the pointer
    expect(window.getSelection()!.isCollapsed).toBe(false)
    selInside = false
    const ev = rightClick(t.parentElement!)
    expect(ev.defaultPrevented).toBe(true)
    expect(window.getSelection()!.isCollapsed).toBe(true)
  })

  it('clears a selection the browser adds again just after the menu opened (0 ms pass)', async () => {
    show('at docs/guide.md here')
    const t = pointAt('docs/guide.md', 2)
    vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(() => {})
    window.getSelection()!.removeAllRanges()
    fireEvent.mouseDown(t.parentElement!, { button: 2, clientX: 40, clientY: 50 })
    selInside = false
    rightClick(t.parentElement!)
    select(t, 3, 7) // arrives after the handler returned
    expect(window.getSelection()!.isCollapsed).toBe(false)
    await new Promise<void>((resolve, reject) => {
      const guard = setTimeout(() => reject(new Error('0 ms pass never ran')), 2000)
      setTimeout(() => { clearTimeout(guard); resolve() }, 20)
    })
    expect(window.getSelection()!.isCollapsed).toBe(true)
  })

  it('keeps a selection that was unchanged since mousedown', () => {
    show('at docs/guide.md here')
    const t = pointAt('docs/guide.md', 2)
    select(t, 3, 7)
    selInside = false
    // jsdom's focus() collapses the selection when the menu focuses its first row; a browser does not.
    vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(() => {})
    fireEvent.mouseDown(t.parentElement!, { button: 2, clientX: 40, clientY: 50 })
    const ev = rightClick(t.parentElement!)
    expect(ev.defaultPrevented).toBe(true)
    expect(window.getSelection()!.isCollapsed).toBe(false)
  })
})

describe('form controls keep the browser menu (#7363 item 6)', () => {
  const makers: Array<[string, () => HTMLElement]> = [
    ['input', () => document.createElement('input')],
    ['textarea', () => document.createElement('textarea')],
    ['select', () => document.createElement('select')],
    ['button', () => document.createElement('button')],
    ['contenteditable', () => { const d = document.createElement('div'); d.setAttribute('contenteditable', 'true'); return d }],
  ]
  it.each(makers)('%s inside a message', (_name, make) => {
    show('prose here')
    const control = make()
    const text = document.createTextNode('docs/guide.md')
    control.appendChild(text)
    document.querySelector('.msg')!.appendChild(control)
    vi.spyOn(caretProbe, 'at').mockReturnValue({ node: text, offset: 3 })
    const ev = rightClick(control)
    expect(ev.defaultPrevented).toBe(false)
    expect(screen.queryByTestId('session-context-menu')).toBeNull()
  })
})

describe('a failure inside the handler (#7363 item 7)', () => {
  it('leaves the browser menu alone and warns once', () => {
    show('at docs/guide.md here')
    const t = pointAt('docs/guide.md', 2)
    vi.spyOn(caretProbe, 'at').mockImplementation(() => { throw new Error('boom') })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const ev = rightClick(t.parentElement!)
    expect(ev.defaultPrevented).toBe(false)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('session-context-menu')).toBeNull()
  })
})

describe('runs end at every non-inline boundary (#7363)', () => {
  /** Append markup to the first message body and return it. */
  function appendToBody(html: string): HTMLElement {
    const host = document.createElement('div')
    host.innerHTML = html
    // innerHTML wrapper must not be a boundary the test relies on: move its children in.
    const body = document.querySelector('.msg.assistant')!
    const nodes = Array.from(host.childNodes)
    for (const n of nodes) body.appendChild(n)
    return body as HTMLElement
  }
  function textNode(root: Element, text: string): Text {
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    for (let n = w.nextNode(); n; n = w.nextNode()) if ((n as Text).data === text) return n as Text
    throw new Error('no text node ' + text)
  }
  function pointAtNode(node: Text, offset = 1) {
    vi.spyOn(caretProbe, 'at').mockReturnValue({ node, offset })
  }

  it('two sibling divs directly in the message body do not join', async () => {
    show('lead')
    const body = appendToBody('<div>src/a.ts</div><div>src/b.ts</div>')
    const a = textNode(body, 'src/a.ts')
    pointAtNode(a, 2)
    rightClick(a.parentElement!)
    expect(await choose('Copy path')).toBe('src/a.ts')
    const b = textNode(body, 'src/b.ts')
    pointAtNode(b, 2)
    rightClick(b.parentElement!)
    expect(await choose('Copy path')).toBe('src/b.ts')
  })

  it('an inline-block element in the middle of a path keeps the path whole', async () => {
    show('lead')
    const body = appendToBody('<p>docs/<span style="display:inline-block">guide</span>.md</p>')
    const mid = textNode(body, 'guide')
    pointAtNode(mid, 2)
    rightClick(mid.parentElement!)
    expect(await choose('Copy path')).toBe('docs/guide.md')
  })

  it('a block element in the middle of a paragraph splits the runs', async () => {
    show('lead')
    const body = appendToBody('<p>src/a.ts<span style="display:block">src/b.ts</span></p>')
    const a = textNode(body, 'src/a.ts')
    pointAtNode(a, 2)
    rightClick(a.parentElement!)
    expect(await choose('Copy path')).toBe('src/a.ts')
    const b = textNode(body, 'src/b.ts')
    pointAtNode(b, 2)
    rightClick(b.parentElement!)
    expect(await choose('Copy path')).toBe('src/b.ts')
  })

  it('with no layout information, phrasing elements join and others split', async () => {
    show('lead')
    const body = appendToBody('<p>docs/<em>guide</em>.md</p><section>src/a.ts<div>src/b.ts</div></section>')
    const getStyle = window.getComputedStyle.bind(window)
    const noLayout = document.createElement('span').style
    vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudo) =>
      body.contains(element) ? noLayout : getStyle(element, pseudo),
    )
    const mid = textNode(body, 'guide')
    pointAtNode(mid, 2)
    rightClick(mid.parentElement!)
    expect(await choose('Copy path')).toBe('docs/guide.md')
    const a = textNode(body, 'src/a.ts')
    pointAtNode(a, 2)
    rightClick(a.parentElement!)
    expect(await choose('Copy path')).toBe('src/a.ts')
  })
})

describe('the geometry check gets a Range over exactly the token (#7363)', () => {
  let seen: string[] = []
  beforeEach(() => {
    seen = []
    vi.mocked(geometryProbe.pointInRange).mockImplementation((r) => { seen.push(r.toString()); return true })
  })

  it('a token across two text nodes', () => {
    show('see *docs*/guide.md for details')
    rightClick(pointAt('guide', 1).parentElement!)
    expect(seen).toEqual(['docs/guide.md'])
  })

  it('a token that ends exactly at the end of a text node followed by another', () => {
    show('see **docs/guide.md** tail')
    rightClick(pointAt('docs/guide.md', 2).parentElement!)
    expect(seen).toEqual(['docs/guide.md'])
  })

  it('a token that starts at the start of a text node', () => {
    show('**src/x.ts** and more')
    rightClick(pointAt('src/x.ts', 2).parentElement!)
    expect(seen).toEqual(['src/x.ts'])
  })

  it('the three-node token in a highlighted bash line', () => {
    show('```bash\ntail /var/backups/2026-12-11/x.log\n```\n')
    rightClick(pointAt('x.log', 1).parentElement!)
    expect(seen).toEqual(['/var/backups/2026-12-11/x.log'])
  })
})

describe('diagram text is left to the browser menu (#7363)', () => {
  const NS = 'http://www.w3.org/2000/svg'
  const svgEl = (tag: string, cls?: string, text?: string): SVGElement => {
    const e = document.createElementNS(NS, tag) as SVGElement
    if (cls) e.setAttribute('class', cls)
    if (text !== undefined) e.textContent = text
    return e
  }
  function body(): HTMLElement {
    return document.querySelector('.msg.assistant') as HTMLElement
  }
  /** Append `<svg><text>tspans...</text></svg>`; returns the tspans' text nodes in order. */
  function diagram(lines: Array<Array<string>>): Text[] {
    const svg = svgEl('svg')
    const text = svgEl('text')
    const nodes: Text[] = []
    for (const line of lines) {
      const outer = svgEl('tspan', 'text-outer-tspan')
      for (const word of line) {
        const inner = svgEl('tspan', 'text-inner-tspan', word)
        outer.appendChild(inner)
        nodes.push(inner.firstChild as Text)
      }
      text.appendChild(outer)
    }
    svg.appendChild(text)
    body().appendChild(svg)
    return nodes
  }
  function expectLeftAlone(node: Text, offset = 1) {
    vi.spyOn(caretProbe, 'at').mockReturnValue({ node, offset })
    const ev = rightClick(node.parentElement!)
    expect(ev.defaultPrevented).toBe(false)
    expect(screen.queryByTestId('session-context-menu')).toBeNull()
  }

  it('a wrapped label (one tspan per visual line) offers nothing on either line', () => {
    show('Flow:')
    const [see, path, tail] = diagram([['see', ' src/a.ts'], ['ts.bak']])
    expectLeftAlone(path!, 3)
    expectLeftAlone(tail!, 2)
    expectLeftAlone(see!, 1)
  })

  it('two separate diagram labels offer nothing', () => {
    show('Flow:')
    const svg = svgEl('svg')
    const nodes: Text[] = []
    for (const label of ['src/a.ts', 'src/b.ts']) {
      const g = svgEl('g')
      const t = svgEl('text')
      const ts = svgEl('tspan', undefined, label)
      t.appendChild(ts)
      g.appendChild(t)
      svg.appendChild(g)
      nodes.push(ts.firstChild as Text)
    }
    body().appendChild(svg)
    expectLeftAlone(nodes[0]!, 2)
    expectLeftAlone(nodes[1]!, 2)
  })

  it('a long word split over two lines offers nothing on either line', () => {
    show('Flow:')
    const [first, second] = diagram([['src/components/very/lo'], ['ng/path/File.tsx']])
    expectLeftAlone(first!, 5)
    expectLeftAlone(second!, 5)
  })

  it('diagram text never completes a path from the HTML text next to it', async () => {
    show('lead')
    const msg = body()
    const p = document.createElement('div')
    p.textContent = 'see docs/'
    msg.appendChild(p)
    const svg = svgEl('svg')
    const t = svgEl('text', undefined, 'x.md')
    svg.appendChild(t)
    p.appendChild(svg)
    const node = p.firstChild as Text
    vi.spyOn(caretProbe, 'at').mockReturnValue({ node, offset: 6 })
    rightClick(p)
    // `docs/` alone is a path; it must not have become `docs/x.md`.
    expect(items()).toEqual(['Copy path'])
    expect(await choose('Copy path')).toBe('docs/')
  })

  it.each(['pre', 'code'])('an svg inside a %s element gets no Copy block or Copy code', (tag) => {
    show('lead')
    const holder = document.createElement(tag)
    holder.textContent = 'ls -la '
    const svg = svgEl('svg')
    const t = svgEl('text', undefined, 'label')
    svg.appendChild(t)
    holder.appendChild(svg)
    body().appendChild(holder)
    vi.spyOn(caretProbe, 'at').mockReturnValue(null)
    const ev = rightClick(t)
    expect(ev.defaultPrevented).toBe(false)
    expect(screen.queryByTestId('session-context-menu')).toBeNull()
  })

  it('an HTML link holding an svg icon still gives Copy link', async () => {
    show('lead')
    const a = document.createElement('a')
    a.setAttribute('href', 'https://example.com/a/b')
    a.appendChild(svgEl('svg'))
    a.firstChild!.appendChild(svgEl('text', undefined, 'icon'))
    body().appendChild(a)
    vi.spyOn(caretProbe, 'at').mockReturnValue(null)
    const ev = rightClick(a.firstChild as Element)
    expect(ev.defaultPrevented).toBe(true)
    expect(items()).toEqual(['Copy link'])
    expect(await choose('Copy link')).toBe('https://example.com/a/b')
  })

  it('a path in a paragraph right after a diagram still gives its whole path', async () => {
    show('lead')
    diagram([['src/a.ts']])
    const p = document.createElement('p')
    p.textContent = 'then open docs/guide.md now'
    body().appendChild(p)
    const node = p.firstChild as Text
    vi.spyOn(caretProbe, 'at').mockReturnValue({ node, offset: 12 })
    rightClick(p)
    expect(await choose('Copy path')).toBe('docs/guide.md')
  })
})
