/**
 * #9579 — an OpenRouter session's discovered catalog shows up in the existing model
 * picker, searchable, under the provider's group header. (Kept out of
 * ModelPickerModal.test.tsx, which the picker rework owns.)
 *
 * What the header shows is exactly the `providerLabel` the call site passes. AppHeader
 * passes the session's provider id, and the same prop also decides Claude-backed
 * defaulting inside the modal, so it cannot be swapped for a display label at the call
 * site without changing that logic; a separate display-label prop belongs to the picker
 * rework.
 */
import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup, fireEvent } from '@testing-library/react'
import { ModelPickerModal } from './ModelPickerModal'

afterEach(cleanup)

const OPENROUTER_MODELS = [
  { id: 'anthropic/claude-sonnet-4', label: 'Claude Sonnet 4', fullId: 'anthropic/claude-sonnet-4', contextWindow: 200000 },
  { id: 'meta-llama/llama-4', label: 'Llama 4', fullId: 'meta-llama/llama-4', contextWindow: 128000 },
  { id: 'deepseek/deepseek-chat', label: 'DeepSeek Chat', fullId: 'deepseek/deepseek-chat', contextWindow: 64000 },
]

describe('ModelPickerModal with an OpenRouter session (#9579)', () => {
  it('lists non-Anthropic discovered models under the provider group and filters them by search', () => {
    const onSelect = vi.fn()
    render(
      <ModelPickerModal
        open
        onClose={vi.fn()}
        availableModels={OPENROUTER_MODELS}
        activeModel="anthropic/claude-sonnet-4"
        defaultModelId="anthropic/claude-sonnet-4"
        providerLabel="openrouter"
        onSelect={onSelect}
      />,
    )
    expect(screen.getByTestId('model-picker-group').textContent).toBe('openrouter')
    expect(screen.getByTestId('model-picker-item-meta-llama/llama-4')).toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('Search models'), { target: { value: 'llama' } })
    expect(screen.queryByTestId('model-picker-item-deepseek/deepseek-chat')).toBeNull()
    fireEvent.click(screen.getByTestId('model-picker-item-meta-llama/llama-4'))
    expect(onSelect).toHaveBeenCalledWith('meta-llama/llama-4')
  })
})
