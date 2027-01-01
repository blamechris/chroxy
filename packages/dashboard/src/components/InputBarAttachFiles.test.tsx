/**
 * #6763 — composer file attachments: attach button + native picker, document
 * paste/drop, rejection messages, document chips.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { InputBar } from './InputBar'
import { processComposerFiles, attachmentBytes, type MediaAttachment } from '../utils/attachment-intake'

afterEach(cleanup)

function fileOf(name: string, type: string, content = 'hello'): File {
  return new File([content], name, { type })
}

/** The real intake wired the way App.tsx wires it, with its own tray state. */
function Harness({ onSend = vi.fn(), disabled, sendStatus }: { onSend?: () => void; disabled?: boolean; sendStatus?: string }) {
  const [tray, setTray] = useState<MediaAttachment[]>([])
  return (
    <InputBar
      onSend={onSend}
      onInterrupt={vi.fn()}
      disabled={disabled}
      sendStatus={sendStatus}
      imageAttachments={tray}
      onRemoveImage={(i) => setTray(prev => prev.filter((_, idx) => idx !== i))}
      onAttachFiles={async (files) => {
        const { accepted, rejected } = await processComposerFiles(files, {
          existingCount: tray.length,
          existingBytes: tray.reduce((n, a) => n + attachmentBytes(a), 0),
        })
        setTray(prev => [...prev, ...accepted])
        return { rejected }
      }}
    />
  )
}

function pick(files: File[]) {
  const input = screen.getByTestId('attach-file-input') as HTMLInputElement
  fireEvent.change(input, { target: { files } })
}

describe('InputBar attach button', () => {
  it('renders a real button with an accessible name and opens the hidden multi-file input', () => {
    render(<Harness />)
    const button = screen.getByRole('button', { name: 'Attach files' })
    expect(button.tagName).toBe('BUTTON')
    expect(button).toHaveAttribute('type', 'button')
    const input = screen.getByTestId('attach-file-input') as HTMLInputElement
    expect(input.type).toBe('file')
    expect(input.multiple).toBe(true)
    expect(input.accept).toContain('.md')
    expect(input.accept).toContain('application/pdf')
    expect(input.accept).toContain('image/png')
    const clicked = vi.fn()
    input.addEventListener('click', clicked)
    fireEvent.click(button)
    expect(clicked).toHaveBeenCalledTimes(1)
  })

  it('is absent when the composer has no attach handler', () => {
    render(<InputBar onSend={vi.fn()} onInterrupt={vi.fn()} />)
    expect(screen.queryByTestId('attach-button')).toBeNull()
  })

  it('is disabled with the composer and points at the visible reason', () => {
    render(<Harness disabled sendStatus="Reconnecting to the server" />)
    const button = screen.getByTestId('attach-button')
    expect(button).toBeDisabled()
    const describedBy = button.getAttribute('aria-describedby')
    expect(describedBy).toBeTruthy()
    expect(document.getElementById(describedBy as string)?.textContent).toBe('Reconnecting to the server')
  })

  it('has no aria-describedby when it is enabled', () => {
    render(<Harness sendStatus="something" />)
    expect(screen.getByTestId('attach-button')).not.toHaveAttribute('aria-describedby')
  })

  it('has a 44px minimum hit area in the stylesheet', async () => {
    const fs = await import('node:fs')
    const path = await import('node:path')
    const css = fs.readFileSync(path.resolve(__dirname, '../theme/components.css'), 'utf8')
    const rule = /\.btn-attach\s*\{([^}]*)\}/.exec(css)?.[1] ?? ''
    expect(rule.includes('min-width: 44px')).toBe(true)
    expect(rule.includes('min-height: 44px')).toBe(true)
    const chipRule = /\.document-chip \.chip-remove\s*\{([^}]*)\}/.exec(css)?.[1] ?? ''
    expect(chipRule.includes('min-width: 44px')).toBe(true)
    expect(chipRule.includes('min-height: 44px')).toBe(true)
  })

  it('gives the pending-resource cancel and the block chip controls a 44px hit area (#6975)', async () => {
    const fs = await import('node:fs')
    const path = await import('node:path')
    const css = fs.readFileSync(path.resolve(__dirname, '../theme/components.css'), 'utf8')
    const cancel = /\.mcp-resource-pending-chips \.chip-remove\s*\{([^}]*)\}/.exec(css)?.[1] ?? ''
    expect(cancel.includes('min-width: 44px')).toBe(true)
    expect(cancel.includes('min-height: 44px')).toBe(true)
    const blockButtons = /\.pasted-text-chip button\s*\{([^}]*)\}/.exec(css)?.[1] ?? ''
    expect(blockButtons.includes('min-width: 44px')).toBe(true)
    expect(blockButtons.includes('min-height: 44px')).toBe(true)
  })

  it('lets the pending-resource chip shrink to its row, truncating the label, with Cancel kept whole (#6975)', async () => {
    const fs = await import('node:fs')
    const path = await import('node:path')
    const css = fs.readFileSync(path.resolve(__dirname, '../theme/components.css'), 'utf8')
    const chip = /\.mcp-resource-pending-chips \.attachment-chip\s*\{([^}]*)\}/.exec(css)?.[1] ?? ''
    expect(chip.includes('min-width: 0')).toBe(true)
    expect(chip.includes('max-width: min(200px, 100%)')).toBe(true)
    expect(chip.includes('flex: 0 1 auto')).toBe(true)
    const label = /\.mcp-resource-pending-chips \.chip-filename\s*\{([^}]*)\}/.exec(css)?.[1] ?? ''
    expect(label.includes('min-width: 0')).toBe(true)
    expect(label.includes('flex: 1 1 0')).toBe(true)
    const cancel = /\.mcp-resource-pending-chips \.chip-remove\s*\{([^}]*)\}/.exec(css)?.[1] ?? ''
    expect(cancel.includes('flex-shrink: 0')).toBe(true)
  })
})

describe('InputBar picking files', () => {
  it('attaches picked documents as chips with name and size', async () => {
    render(<Harness />)
    pick([fileOf('notes.md', '', '# title'), fileOf('data.csv', '', 'a,b')])
    await waitFor(() => expect(screen.getAllByTestId('document-chip')).toHaveLength(2))
    const [first] = screen.getAllByTestId('document-chip')
    expect(within(first as HTMLElement).getByTestId('chip-filename').textContent).toBe('notes.md')
    expect(within(first as HTMLElement).getByTestId('chip-size').textContent).toBe('7 B')
  })

  it('uses the same intact filename for the chip, tooltip and Remove button when truncated', async () => {
    render(<Harness />)
    const prefix = 'a'.repeat(58)
    pick([fileOf(prefix + '😀more.txt', 'text/plain')])
    const chip = await screen.findByTestId('document-chip')
    expect(within(chip).getByTestId('chip-filename').textContent).toBe(prefix + '…')
    expect(chip).toHaveAttribute('title', prefix + '…')
    expect(within(chip).getByRole('button', { name: `Remove ${prefix}…` })).toBeInTheDocument()
  })

  it('resets the input so the same file can be picked twice', async () => {
    render(<Harness />)
    const input = screen.getByTestId('attach-file-input') as HTMLInputElement
    const file = fileOf('a.txt', 'text/plain')
    fireEvent.change(input, { target: { files: [file] } })
    expect(input.value).toBe('')
    await waitFor(() => expect(screen.getAllByTestId('document-chip')).toHaveLength(1))
    fireEvent.change(input, { target: { files: [file] } })
    await waitFor(() => expect(screen.getAllByTestId('document-chip')).toHaveLength(2))
  })

  it('attaches an image from the picker as a thumbnail, not a chip', async () => {
    render(<Harness />)
    pick([new File([new Uint8Array([1, 2, 3])], 'p.png', { type: 'image/png' })])
    await waitFor(() => expect(screen.getAllByTestId('image-thumbnail')).toHaveLength(1))
    expect(screen.queryByTestId('document-chip')).toBeNull()
  })

  it('removes a document chip with its remove button', async () => {
    render(<Harness />)
    pick([fileOf('a.txt', 'text/plain'), fileOf('b.txt', 'text/plain')])
    await waitFor(() => expect(screen.getAllByTestId('document-chip')).toHaveLength(2))
    fireEvent.click(screen.getByRole('button', { name: 'Remove a.txt' }))
    const left = screen.getAllByTestId('document-chip')
    expect(left).toHaveLength(1)
    expect(within(left[0] as HTMLElement).getByTestId('chip-filename').textContent).toBe('b.txt')
  })

  it('removes the named image while keeping another image and document (#9697)', async () => {
    render(<Harness />)
    pick([
      fileOf('notes.txt', 'text/plain'),
      fileOf('shot\u202e.png', 'image/png'),
      fileOf('keep.png', 'image/png'),
    ])
    const remove = await screen.findByRole('button', { name: 'Remove shot.png' })
    fireEvent.click(remove)
    expect(screen.queryByRole('img', { name: 'shot.png' })).toBeNull()
    expect(screen.getByRole('img', { name: 'keep.png' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Remove notes.txt' })).toBeInTheDocument()
  })

  it('removes the right entry when images and documents are mixed', async () => {
    render(<Harness />)
    pick([fileOf('a.txt', 'text/plain'), new File([new Uint8Array([1])], 'p.png', { type: 'image/png' }), fileOf('b.txt', 'text/plain')])
    await waitFor(() => expect(screen.getAllByTestId('document-chip')).toHaveLength(2))
    fireEvent.click(screen.getByRole('button', { name: 'Remove b.txt' }))
    expect(screen.getAllByTestId('document-chip')).toHaveLength(1)
    expect(screen.getAllByTestId('image-thumbnail')).toHaveLength(1)
  })

  it('renders a hostile file name as text only', async () => {
    render(<Harness />)
    pick([fileOf('<img src=x onerror=alert(1)>.txt', 'text/plain')])
    await waitFor(() => expect(screen.getAllByTestId('document-chip')).toHaveLength(1))
    expect(document.querySelector('img[src="x"]')).toBeNull()
    expect(screen.getByTestId('chip-filename').textContent).toContain('<img src=x')
  })
})

describe('InputBar drop and paste', () => {
  it('attaches a dropped document', async () => {
    render(<Harness />)
    fireEvent.drop(screen.getByTestId('input-bar'), { dataTransfer: { files: [fileOf('doc.pdf', 'application/pdf')] } })
    await waitFor(() => expect(screen.getAllByTestId('document-chip')).toHaveLength(1))
    expect(screen.queryByTestId('attach-notice')).toBeNull()
  })

  it('attaches a pasted document and keeps the paste from reaching the textarea', async () => {
    render(<Harness />)
    const textarea = screen.getByRole('textbox')
    const file = fileOf('data.json', '', '{}')
    const notPrevented = fireEvent.paste(textarea, { clipboardData: { files: [file], getData: () => '' } })
    expect(notPrevented).toBe(false)
    await waitFor(() => expect(screen.getAllByTestId('document-chip')).toHaveLength(1))
  })

  it('leaves a plain text paste alone', () => {
    const onAttachFiles = vi.fn()
    render(<InputBar onSend={vi.fn()} onInterrupt={vi.fn()} onAttachFiles={onAttachFiles} />)
    const notPrevented = fireEvent.paste(screen.getByRole('textbox'), { clipboardData: { files: [], getData: () => 'just text' } })
    expect(notPrevented).toBe(true)
    expect(onAttachFiles).not.toHaveBeenCalled()
  })

  it('lets text through when the clipboard has text and only an unsupported file, and hands the file over to be named', () => {
    const onAttachFiles = vi.fn()
    render(<InputBar onSend={vi.fn()} onInterrupt={vi.fn()} onAttachFiles={onAttachFiles} />)
    const bin = fileOf('x.bin', '')
    const notPrevented = fireEvent.paste(screen.getByRole('textbox'), {
      clipboardData: { files: [bin], getData: () => 'some text' },
    })
    expect(notPrevented).toBe(true)
    expect(onAttachFiles).toHaveBeenCalledTimes(1)
    expect(onAttachFiles.mock.calls[0]![0]).toEqual([bin])
  })

  it('names an unsupported pasted file even when the clipboard also has text, and still pastes the text', async () => {
    render(<Harness />)
    const notPrevented = fireEvent.paste(screen.getByRole('textbox'), {
      clipboardData: { files: [fileOf('archive.zip', 'application/zip')], getData: () => 'archive.zip' },
    })
    expect(notPrevented).toBe(true)
    await waitFor(() => expect(screen.getByTestId('attach-notice')).toBeInTheDocument())
    expect(screen.getByTestId('attach-notice').textContent).toContain('archive.zip')
    expect(screen.queryByTestId('document-chip')).toBeNull()
  })

  it('shows a document name without direction overrides in its chip', async () => {
    render(<Harness />)
    pick([fileOf(`report${String.fromCharCode(0x202e)}gnp.txt`, 'text/plain')])
    await waitFor(() => expect(screen.getAllByTestId('document-chip')).toHaveLength(1))
    expect(screen.getByTestId('chip-filename').textContent).toBe('reportgnp.txt')
  })

  it('explains an unsupported pasted file when there is no text to paste instead', async () => {
    render(<Harness />)
    fireEvent.paste(screen.getByRole('textbox'), { clipboardData: { files: [fileOf('x.bin', '')], getData: () => '' } })
    await waitFor(() => expect(screen.getByTestId('attach-notice')).toBeInTheDocument())
    expect(screen.getByTestId('attach-notice').textContent).toContain('x.bin')
  })

  it('does not attach while the composer is disabled', () => {
    const onAttachFiles = vi.fn()
    render(<InputBar onSend={vi.fn()} onInterrupt={vi.fn()} disabled onAttachFiles={onAttachFiles} />)
    fireEvent.drop(screen.getByTestId('input-bar'), { dataTransfer: { files: [fileOf('a.txt', 'text/plain')] } })
    expect(onAttachFiles).not.toHaveBeenCalled()
  })
})

describe('InputBar rejection message', () => {
  it('attaches the good files of a mixed drop and lists the bad ones in an alert', async () => {
    render(<Harness />)
    fireEvent.drop(screen.getByTestId('input-bar'), {
      dataTransfer: { files: [fileOf('ok.txt', 'text/plain'), fileOf('bad.exe', 'application/x-msdownload'), fileOf('empty.md', '', '')] },
    })
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument())
    expect(screen.getAllByTestId('document-chip')).toHaveLength(1)
    const alert = screen.getByRole('alert')
    expect(alert.textContent).toContain('bad.exe')
    expect(alert.textContent).toContain('unsupported file type')
    expect(alert.textContent).toContain('empty.md')
  })

  it('says why when too many files are attached', async () => {
    render(<Harness />)
    const files = Array.from({ length: 7 }, (_, i) => fileOf(`f${i}.txt`, 'text/plain'))
    fireEvent.drop(screen.getByTestId('input-bar'), { dataTransfer: { files } })
    await waitFor(() => expect(screen.getByTestId('attach-notice')).toBeInTheDocument())
    expect(screen.getAllByTestId('document-chip')).toHaveLength(5)
    expect(screen.getByTestId('attach-notice').textContent).toContain('f5.txt')
    expect(screen.getByTestId('attach-notice').textContent).toContain('Limit is 5')
  })

  it('clears on the next successful attach', async () => {
    render(<Harness />)
    pick([fileOf('bad.exe', '')])
    await waitFor(() => expect(screen.getByTestId('attach-notice')).toBeInTheDocument())
    pick([fileOf('good.txt', 'text/plain')])
    await waitFor(() => expect(screen.queryByTestId('attach-notice')).toBeNull())
  })

  it('clears on send', async () => {
    const onSend = vi.fn()
    render(<Harness onSend={onSend} />)
    pick([fileOf('bad.exe', '')])
    await waitFor(() => expect(screen.getByTestId('attach-notice')).toBeInTheDocument())
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'hello' } })
    fireEvent.click(screen.getByTestId('send-button'))
    expect(onSend).toHaveBeenCalled()
    expect(screen.queryByTestId('attach-notice')).toBeNull()
  })

  it('reports a failing intake instead of dropping the files silently', async () => {
    render(<InputBar onSend={vi.fn()} onInterrupt={vi.fn()} onAttachFiles={async () => { throw new Error('boom') }} />)
    pick([fileOf('a.txt', 'text/plain')])
    await waitFor(() => expect(screen.getByTestId('attach-notice')).toBeInTheDocument())
  })
})

describe('legacy image props without the intake', () => {
  it('still ignores a dropped non-image when only onImageDrop is wired', () => {
    const onImageDrop = vi.fn()
    render(<InputBar onSend={vi.fn()} onInterrupt={vi.fn()} onImageDrop={onImageDrop} />)
    fireEvent.drop(screen.getByTestId('input-bar'), { dataTransfer: { files: [fileOf('a.pdf', 'application/pdf')] } })
    expect(onImageDrop).not.toHaveBeenCalled()
  })
})
