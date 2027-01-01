/** #9695: exercise the App composer and delivery subscription with an in-memory transport. */
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { App } from './App'
import { createEmptySessionState, useConnectionStore } from './store/connection'
import { handleMessage } from './store/message-handler'
import * as images from './utils/image-utils'

vi.mock('./hooks/useVoiceInput', () => ({
  useVoiceInput: () => ({ isRecording: false, transcript: '', isAvailable: false, start: vi.fn(), stop: vi.fn() }),
}))
vi.mock('./components/MultiTerminalView', () => ({ MultiTerminalView: () => null }))

const initial = useConnectionStore.getState()
afterEach(() => {
  cleanup()
  useConnectionStore.setState(initial, true)
  vi.restoreAllMocks()
})

it.each(['', 'Newer draft'])('#9695 restores a refused document and text once with draft "%s"', async (draft) => {
  const inputs: { clientMessageId: string }[] = []
  const socket = {
    readyState: WebSocket.OPEN, close: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(),
    send: (raw: string) => {
      const frame = JSON.parse(raw)
      if (frame.type === 'input') inputs.push(frame)
    },
  } as unknown as WebSocket
  const context = { socket, url: '', token: '', isReconnect: false, silent: false }
  const receive = (frame: unknown) => act(() => handleMessage(frame, context))
  useConnectionStore.setState({
    connectionPhase: 'connected', connect: vi.fn(), socket, activeSessionId: 's1',
    sessions: [{ sessionId: 's1', name: 'Example', cwd: '/example', type: 'cli', provider: 'byok', hasTerminal: false,
      model: null, permissionMode: null, isBusy: false, createdAt: 1, conversationId: null }],
    sessionStates: { s1: createEmptySessionState() },
  })
  vi.spyOn(images, 'fileToBase64').mockResolvedValue('eA==')
  render(<App />)
  const box = screen.getByRole('textbox', { name: /message input/i })
  const type = (value: string) => fireEvent.change(box, { target: { value } })
  const file = { name: 'example.txt', type: 'text/plain', size: 1 }
  fireEvent.drop(screen.getByTestId('input-bar'), { dataTransfer: { files: [file] } })
  await screen.findByTestId('document-chip')
  type('Original')
  const send = screen.getByRole('button', { name: 'Send message' })
  expect(send).toBeEnabled()
  fireEvent.click(send)
  expect(inputs).toHaveLength(1)
  expect(inputs[0]).toMatchObject({ data: 'Original', attachments: [{ name: file.name, data: 'eA==' }] })
  expect(box).toHaveValue('')
  if (draft) type(draft)

  const message = 'This provider does not support attachments.'
  receive({ type: 'session_error', message })
  expect(useConnectionStore.getState().serverErrors).toContainEqual(expect.objectContaining({ message }))
  expect(box).toHaveValue(draft)
  expect(screen.queryByTestId('document-chip')).toBeNull()
  expect(screen.queryByTestId('composer-recovery')).toBeNull()

  const ack = {
    type: 'input_ack', sessionId: 's1', clientMessageId: inputs[0]!.clientMessageId, attempt: 1,
    status: 'rejected', delivery: 'not_dispatched', retrySafe: true, dedupScope: 'process',
    retentionExpiresAt: Date.now() + 60_000, reason: 'unsupported_attachments', message,
  }
  if (draft) {
    receive({ ...ack, clientMessageId: 'other' })
    expect(screen.queryByTestId('composer-recovery')).toBeNull()
  }
  receive(ack)
  if (draft) {
    expect(box).toHaveValue(draft)
    expect(screen.queryByTestId('document-chip')).toBeNull()
    const restore = screen.getByRole('button', { name: 'Restore unsent draft' })
    expect(restore).toBeDisabled()
    receive(ack)
    expect(box).toHaveValue(draft)
    type('')
    expect(restore).toBeEnabled()
    fireEvent.click(restore)
  }
  expect(box).toHaveValue('Original')
  expect(screen.getByTestId('document-chip')).toHaveTextContent(file.name)
  expect(screen.queryByTestId('composer-recovery')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Remove example.txt' }))
  type('')
  receive(ack)
  expect(box).toHaveValue('')
  expect(screen.queryByTestId('document-chip')).toBeNull()
  expect(screen.queryByTestId('composer-recovery')).toBeNull()
  expect(inputs).toHaveLength(1)
})
