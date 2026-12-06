/**
 * #9579 — an OpenRouter session's discovered catalog shows up in the model picker
 * (#9580's grouped picker): titled "OpenRouter", grouped by vendor through the
 * grouping registered in lib/model-picker-grouping.ts, and searchable across groups.
 * (Kept out of ModelPickerModal.test.tsx, which the picker rework owns.)
 */
import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup, fireEvent } from '@testing-library/react'
import { ModelPickerModal } from './ModelPickerModal'
import { modelPickerGrouping } from '../lib/model-picker-grouping'

afterEach(cleanup)

const OPENROUTER_MODELS = [
  { id: 'anthropic/claude-sonnet-4', label: 'Claude Sonnet 4', fullId: 'anthropic/claude-sonnet-4', contextWindow: 200000 },
  { id: 'meta-llama/llama-4', label: 'Llama 4', fullId: 'meta-llama/llama-4', contextWindow: 128000 },
  { id: 'deepseek/deepseek-chat', label: 'DeepSeek Chat', fullId: 'deepseek/deepseek-chat', contextWindow: 64000 },
]

const headers = () => screen.getAllByTestId('model-picker-group').map((el) => el.textContent)

describe('ModelPickerModal with an OpenRouter session (#9579)', () => {
  it('titles an ungrouped OpenRouter catalog "OpenRouter", not the raw id', () => {
    render(
      <ModelPickerModal
        open
        onClose={vi.fn()}
        availableModels={[{ id: 'auto', label: 'Auto', fullId: 'auto', contextWindow: 128000 }]}
        activeModel="auto"
        defaultModelId="auto"
        providerLabel="openrouter"
        onSelect={vi.fn()}
      />,
    )
    expect(headers()).toEqual(['OpenRouter'])
  })

  it('groups the catalog by vendor, filters across groups by search, and selects', () => {
    const onSelect = vi.fn()
    render(
      <ModelPickerModal
        open
        onClose={vi.fn()}
        availableModels={OPENROUTER_MODELS}
        activeModel="anthropic/claude-sonnet-4"
        defaultModelId="anthropic/claude-sonnet-4"
        providerLabel="openrouter"
        grouping={modelPickerGrouping('openrouter')}
        onSelect={onSelect}
      />,
    )
    expect([...headers()].sort()).toEqual(['anthropic', 'deepseek', 'meta-llama'])
    expect(screen.getByTestId('model-picker-item-meta-llama/llama-4')).toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('Search models'), { target: { value: 'llama' } })
    expect(screen.queryByTestId('model-picker-item-deepseek/deepseek-chat')).toBeNull()
    fireEvent.click(screen.getByTestId('model-picker-item-meta-llama/llama-4'))
    expect(onSelect).toHaveBeenCalledWith('meta-llama/llama-4')
  })
})
