/**
 * ModelPickerModal (#6220) — modal model picker behaviour: list + group header,
 * default/active marking, select → onSelect+onClose, search filter, arrow-key
 * roving focus, disabled (forward-compat) rows, and Escape (via shared Modal).
 */
import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup, fireEvent } from '@testing-library/react'
import { ModelPickerModal, type ModelPickerModalProps } from './ModelPickerModal'

afterEach(cleanup)

const MODELS = [
  { id: 'sonnet', label: 'Sonnet', fullId: 'claude-sonnet-4-6', contextWindow: 200000 },
  { id: 'opus', label: 'Opus', fullId: 'claude-opus-4-8', contextWindow: 1_000_000 },
  { id: 'haiku', label: 'Haiku', fullId: 'claude-haiku-4-5' },
]

function renderModal(overrides: Partial<ModelPickerModalProps> = {}) {
  const props: ModelPickerModalProps = {
    open: true,
    onClose: vi.fn(),
    availableModels: MODELS,
    activeModel: 'sonnet',
    defaultModelId: 'opus',
    providerLabel: 'claude-cli',
    onSelect: vi.fn(),
    ...overrides,
  }
  return { props, ...render(<ModelPickerModal {...props} />) }
}

describe('ModelPickerModal (#6220)', () => {
  it('renders nothing when closed', () => {
    renderModal({ open: false })
    expect(screen.queryByTestId('model-picker')).toBeNull()
  })

  it('lists every available model under the provider group header', () => {
    renderModal()
    // #9580: the provider's display name, not its id.
    expect(screen.getByTestId('model-picker-group').textContent).toBe('Claude Code (CLI)')
    expect(screen.getByTestId('model-picker-item-sonnet')).toBeInTheDocument()
    expect(screen.getByTestId('model-picker-item-opus')).toBeInTheDocument()
    expect(screen.getByTestId('model-picker-item-haiku')).toBeInTheDocument()
  })

  // #9580: a "Default" badge, not "(default)" folded into the label.
  it('marks the default model with a Default badge', () => {
    renderModal({ defaultModelId: 'opus' })
    expect(screen.getByTestId('model-picker-item-opus').textContent).toBe('OpusDefault')
    expect(screen.getByTestId('model-picker-item-sonnet').textContent).not.toMatch(/default/i)
  })

  it('marks the active model as aria-selected', () => {
    renderModal({ activeModel: 'sonnet' })
    expect(screen.getByTestId('model-picker-item-sonnet').getAttribute('aria-selected')).toBe('true')
    expect(screen.getByTestId('model-picker-item-opus').getAttribute('aria-selected')).toBe('false')
  })

  it('resolves a full-id activeModel to the right row (#5628)', () => {
    renderModal({ activeModel: 'claude-opus-4-8' })
    expect(screen.getByTestId('model-picker-item-opus').getAttribute('aria-selected')).toBe('true')
  })

  it('calls onSelect with the model id and closes when a row is clicked', () => {
    const onSelect = vi.fn()
    const onClose = vi.fn()
    renderModal({ onSelect, onClose })
    fireEvent.click(screen.getByTestId('model-picker-item-haiku'))
    expect(onSelect).toHaveBeenCalledWith('haiku')
    expect(onClose).toHaveBeenCalled()
  })

  it('filters the list by the search query (label, id, or fullId)', () => {
    renderModal()
    fireEvent.change(screen.getByTestId('model-picker-search'), { target: { value: 'opus' } })
    expect(screen.getByTestId('model-picker-item-opus')).toBeInTheDocument()
    expect(screen.queryByTestId('model-picker-item-sonnet')).toBeNull()
    expect(screen.queryByTestId('model-picker-item-haiku')).toBeNull()
  })

  it('shows an empty state when nothing matches the query', () => {
    renderModal()
    fireEvent.change(screen.getByTestId('model-picker-search'), { target: { value: 'zzz-no-match' } })
    expect(screen.getByTestId('model-picker-empty')).toBeInTheDocument()
  })

  it('renders a disabled (forward-compat) model as a non-selectable row', () => {
    const onSelect = vi.fn()
    const models = [...MODELS, { id: 'fable', label: 'Fable', fullId: 'claude-fable-5', disabled: true }]
    renderModal({ availableModels: models as ModelPickerModalProps['availableModels'], onSelect })
    const row = screen.getByTestId('model-picker-item-fable') as HTMLButtonElement
    expect(row.disabled).toBe(true)
    fireEvent.click(row)
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('arrow keys move focus between option rows', () => {
    renderModal()
    const sonnet = screen.getByTestId('model-picker-item-sonnet')
    sonnet.focus()
    expect(document.activeElement).toBe(sonnet)
    // #9580: the default (opus) is listed first, then the active (sonnet), then haiku.
    fireEvent.keyDown(screen.getByTestId('model-picker-list'), { key: 'ArrowDown' })
    expect(document.activeElement).toBe(screen.getByTestId('model-picker-item-haiku'))
    fireEvent.keyDown(screen.getByTestId('model-picker-list'), { key: 'ArrowUp' })
    expect(document.activeElement).toBe(sonnet)
  })

  // #6238 — search-then-arrow: ArrowDown from the search field jumps into the
  // first (enabled) result without an intermediate Tab.
  it('ArrowDown from the search field focuses the first result row', () => {
    renderModal()
    const search = screen.getByTestId('model-picker-search')
    search.focus()
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    // #9580: the default is listed first.
    expect(document.activeElement).toBe(screen.getByTestId('model-picker-item-opus'))
  })

  it('ArrowDown from search skips a disabled first row to the first enabled one', () => {
    const models = [
      { id: 'sonnet', label: 'Sonnet', fullId: 'claude-sonnet-4-6', disabled: true },
      { id: 'opus', label: 'Opus', fullId: 'claude-opus-4-8' },
    ]
    renderModal({ availableModels: models as ModelPickerModalProps['availableModels'] })
    const search = screen.getByTestId('model-picker-search')
    search.focus()
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(screen.getByTestId('model-picker-item-opus'))
  })

  it('Enter in the search field selects when the filter narrows to exactly one match', () => {
    const onSelect = vi.fn()
    const onClose = vi.fn()
    renderModal({ onSelect, onClose })
    const search = screen.getByTestId('model-picker-search')
    fireEvent.change(search, { target: { value: 'opus' } })
    fireEvent.keyDown(search, { key: 'Enter' })
    expect(onSelect).toHaveBeenCalledWith('opus')
    expect(onClose).toHaveBeenCalled()
  })

  it('Enter in the search field does NOT select when more than one match remains', () => {
    const onSelect = vi.fn()
    renderModal({ onSelect })
    const search = screen.getByTestId('model-picker-search')
    // Empty query → all three models match; Enter must not pick arbitrarily.
    fireEvent.keyDown(search, { key: 'Enter' })
    expect(onSelect).not.toHaveBeenCalled()
  })

  // #8064 — the Enter that commits an IME composition must not be read as
  // "select the single matching model", even when the filter has narrowed
  // to exactly one match.
  it('Enter in the search field during IME composition does not select', () => {
    const onSelect = vi.fn()
    const onClose = vi.fn()
    renderModal({ onSelect, onClose })
    const search = screen.getByTestId('model-picker-search')
    fireEvent.change(search, { target: { value: 'opus' } })
    fireEvent.keyDown(search, { key: 'Enter', isComposing: true })
    expect(onSelect).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })
})

describe('model target identity (#8260)', () => {
  const aliases = [
    { id: 'haiku', fullId: 'haiku', label: 'Haiku 4.5' },
    { id: 'haiku-4-5', fullId: 'claude-haiku-4-5', label: 'Haiku 4.5' },
    { id: 'haiku-4-5-20251001', fullId: 'claude-haiku-4-5-20251001', label: 'Haiku 4.5' },
  ]
  it('names every distinct target and sends its original selection ID', () => {
    const onSelect = vi.fn()
    renderModal({ availableModels: aliases, activeModel: aliases[2]!.fullId, defaultModelId: null, onSelect })
    // #9580: the version pin is redundant with the alias, so it sits under "More".
    fireEvent.click(screen.getByTestId('model-picker-more-toggle'))
    expect(screen.getByTestId('model-picker-item-haiku').textContent).toBe('Haiku 4.5Latest')
    expect(screen.getByTestId('model-picker-item-haiku-4-5').textContent).toBe('Haiku 4.5Pinned')
    expect(screen.getByTestId('model-picker-item-haiku-4-5-20251001').textContent).toBe('Haiku 4.5Snapshot✓')
    expect(screen.getAllByRole('option').filter(row => row.getAttribute('aria-selected') === 'true')).toHaveLength(1)
    expect(screen.getByTestId('model-picker-item-haiku-4-5-20251001').getAttribute('aria-selected')).toBe('true')
    fireEvent.click(screen.getByTestId('model-picker-item-haiku-4-5'))
    expect(onSelect).toHaveBeenCalledWith('haiku-4-5')
  })
  it('never highlights a family substitute for an absent dated running ID', () => {
    renderModal({ availableModels: aliases, activeModel: 'claude-haiku-4-5-20251101', defaultModelId: 'haiku' })
    expect(screen.getAllByRole('option').filter(row => row.getAttribute('aria-selected') === 'true')).toHaveLength(0)
  })
})

it('marks one shared-target row as active and default when different accepted aliases name it (#8260)', () => {
  renderModal({ availableModels: [{ id: 'a', fullId: 'same-target', label: 'Shared' }, { id: 'b', fullId: 'same-target', label: 'Shared' }], activeModel: 'b', defaultModelId: 'a' })
  expect(screen.getAllByRole('option')).toHaveLength(1)
  const row = screen.getByTestId('model-picker-item-a')
  expect(row.getAttribute('aria-selected')).toBe('true')
  expect(row.textContent).toBe('SharedDefault✓')
})

it('selects Chroxy Sonnet 5.5 Default while keeping the upstream Default and Fable choices (#8603)', () => {
  const onSelect = vi.fn()
  renderModal({
    availableModels: [
      { id: 'sonnet-5-5', fullId: 'claude-sonnet-5-5', label: 'Sonnet 5.5' },
      { id: 'default', fullId: 'default', label: 'Fable 5.1' },
      { id: 'fable-5-1', fullId: 'claude-fable-5-1', label: 'Fable 5.1' },
    ],
    activeModel: 'claude-sonnet-5-5',
    defaultModelId: 'sonnet-5-5',
    onSelect,
  })
  expect(screen.getByTestId('model-picker-item-sonnet-5-5').textContent).toBe('Sonnet 5.5Default✓')
  fireEvent.click(screen.getByTestId('model-picker-item-sonnet-5-5'))
  expect(onSelect).toHaveBeenCalledWith('sonnet-5-5')
  expect(screen.getByTestId('model-picker-item-default')).toBeInTheDocument()
  expect(screen.getByTestId('model-picker-item-fable-5-1')).toBeInTheDocument()
})

it('keeps unknown Claude unselected while retaining the selectable recommendation', () => {
  const onSelect = vi.fn()
  renderModal({ activeModel: null, onSelect })
  expect(screen.getAllByRole('option').filter(row => row.getAttribute('aria-selected') === 'true')).toHaveLength(0)
  expect(screen.getByTestId('model-picker-item-opus').textContent).toContain('Default')
  fireEvent.click(screen.getByTestId('model-picker-item-opus'))
  expect(onSelect).toHaveBeenCalledWith('opus')
})
it('preserves a named non-Claude producer default current row', () => {
  renderModal({ activeModel: null, providerLabel: 'codex' })
  expect(screen.getByTestId('model-picker-item-opus')).toHaveAttribute('aria-selected', 'true')
})

describe('ModelPickerModal — models the backend refused (#8909)', () => {
  it('renders a rejected row disabled and marked, with an explanatory title', () => {
    renderModal({ rejectedModelIds: ['claude-opus-4-8'] })
    const row = screen.getByTestId('model-picker-item-opus') as HTMLButtonElement
    expect(row.disabled).toBe(true)
    expect(row.textContent).toMatch(/refused by this session/)
    expect(row.title).toMatch(/rejected/)
    expect((screen.getByTestId('model-picker-item-haiku') as HTMLButtonElement).disabled).toBe(false)
    expect(screen.getByTestId('model-picker-item-haiku').textContent).not.toMatch(/refused/)
  })

  it('matches on the short id too, and does not call onSelect on click', () => {
    const { props } = renderModal({ rejectedModelIds: ['opus'] })
    fireEvent.click(screen.getByTestId('model-picker-item-opus'))
    expect(props.onSelect).not.toHaveBeenCalled()
    expect(props.onClose).not.toHaveBeenCalled()
  })

  it('Enter on a single filtered rejected match does not select', () => {
    const { props } = renderModal({ rejectedModelIds: ['opus'] })
    const search = screen.getByTestId('model-picker-search')
    fireEvent.change(search, { target: { value: 'opus' } })
    fireEvent.keyDown(search, { key: 'Enter' })
    expect(props.onSelect).not.toHaveBeenCalled()
  })

  it('ArrowDown from search skips a rejected first row', () => {
    renderModal({ rejectedModelIds: ['sonnet'] })
    fireEvent.keyDown(screen.getByTestId('model-picker-search'), { key: 'ArrowDown' })
    expect(document.activeElement).toBe(screen.getByTestId('model-picker-item-opus'))
  })

  it('keeps the active checkmark when the active model is rejected', () => {
    renderModal({ activeModel: 'sonnet', rejectedModelIds: ['sonnet'] })
    const row = screen.getByTestId('model-picker-item-sonnet')
    expect(row.getAttribute('aria-selected')).toBe('true')
    expect(row.textContent).toMatch(/✓/)
  })

  it('an empty or absent list changes nothing', () => {
    renderModal({ rejectedModelIds: [] })
    for (const id of ['sonnet', 'opus', 'haiku']) {
      expect((screen.getByTestId(`model-picker-item-${id}`) as HTMLButtonElement).disabled).toBe(false)
    }
  })
})

describe('ModelPickerModal retained rows (#9013)', () => {
  const RETAINED = { id: 'opus-4-1', label: 'Opus 4.1', fullId: 'claude-opus-4-1', offered: false as const }

  it('renders a "no longer offered" hint on an offered:false row, still selectable', () => {
    const { props } = renderModal({ availableModels: [...MODELS, RETAINED], activeModel: 'opus-4-1' })
    const row = screen.getByTestId('model-picker-item-opus-4-1')
    expect(row.textContent).toMatch(/no longer offered/)
    expect((row as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(row)
    expect(props.onSelect).toHaveBeenCalledWith('opus-4-1')
  })

  it('renders no hint on a normal row', () => {
    renderModal({ availableModels: [...MODELS, RETAINED] })
    expect(screen.getByTestId('model-picker-item-sonnet').textContent).not.toMatch(/no longer offered/)
    expect(screen.getByTestId('model-picker-item-opus').textContent).not.toMatch(/no longer offered/)
  })
})

// #9580: the picker groups rows, lists recommended rows first, folds older and
// pinned rows under "More", shows pinning and the default as badges, and its
// search spans every group (including "More").
describe('ModelPickerModal grouping (#9580)', () => {
  const ROSTER = [
    { id: 'sonnet', fullId: 'sonnet', label: 'Sonnet 5.5' },
    { id: 'sonnet-5-5', fullId: 'claude-sonnet-5-5', label: 'Sonnet 5.5' },
    { id: 'opus', fullId: 'opus', label: 'Opus 5.5' },
    { id: 'sonnet-4-6', fullId: 'claude-sonnet-4-6', label: 'Sonnet 4.6' },
    { id: 'haiku-4-5-20251001', fullId: 'claude-haiku-4-5-20251001', label: 'Haiku 4.5' },
  ]
  const rowIds = () => Array.from(document.querySelectorAll('[role="option"]')).map(el => el.getAttribute('data-testid')!.replace('model-picker-item-', ''))

  it('heads the group with the provider display name and lists the default first', () => {
    renderModal({ availableModels: ROSTER, activeModel: 'opus', defaultModelId: 'sonnet-5-5', providerLabel: 'claude-sdk' })
    expect(screen.getByTestId('model-picker-group').textContent).toBe('Claude Code (SDK)')
    expect(rowIds()).toEqual(['sonnet-5-5', 'opus', 'sonnet'])
  })

  it('folds older, redundant-pinned and snapshot rows under More until expanded', () => {
    renderModal({ availableModels: ROSTER, activeModel: 'opus', defaultModelId: 'opus', providerLabel: 'claude-sdk' })
    expect(rowIds()).toEqual(['opus', 'sonnet'])
    const toggle = screen.getByTestId('model-picker-more-toggle')
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(toggle.textContent).toMatch(/\(3\)/)
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(rowIds()).toEqual(['opus', 'sonnet', 'sonnet-5-5', 'sonnet-4-6', 'haiku-4-5-20251001'])
  })

  it('shows default and pin as badges, never as parenthesised label text', () => {
    renderModal({ availableModels: ROSTER, activeModel: 'opus', defaultModelId: 'sonnet-5-5', providerLabel: 'claude-sdk' })
    const pinned = screen.getByTestId('model-picker-item-sonnet-5-5')
    expect(pinned.textContent).not.toMatch(/\(/)
    expect(pinned.textContent).toMatch(/Sonnet 5\.5.*Default.*Pinned/)
    expect(pinned.getAttribute('title')).toMatch(/stays on Sonnet 5\.5 when the sonnet alias moves/)
    // The alias shares the name with a pinned row, so it says "Latest"; Opus alias has no twin and no badge.
    expect(screen.getByTestId('model-picker-item-sonnet').textContent).toMatch(/Latest/)
    expect(screen.getByTestId('model-picker-item-opus').textContent).toBe('Opus 5.5✓')
  })

  it('searches every row, including folded ones, without the More toggle', () => {
    renderModal({ availableModels: ROSTER, activeModel: 'opus', defaultModelId: 'opus', providerLabel: 'claude-sdk' })
    fireEvent.change(screen.getByTestId('model-picker-search'), { target: { value: 'haiku' } })
    expect(rowIds()).toEqual(['haiku-4-5-20251001'])
    expect(screen.queryByTestId('model-picker-more-toggle')).toBeNull()
  })

  it('takes a provider grouping, rendering one section per group', () => {
    const catalog = [
      { id: 'anthropic/claude-sonnet-5.5', fullId: 'anthropic/claude-sonnet-5.5', label: 'Claude Sonnet 5.5' },
      { id: 'openai/gpt-5.5', fullId: 'openai/gpt-5.5', label: 'GPT-5.5' },
    ]
    renderModal({
      availableModels: catalog,
      activeModel: 'openai/gpt-5.5',
      defaultModelId: null,
      providerLabel: 'openrouter',
      grouping: { groupOf: m => ({ id: m.id.split('/')[0]!, label: m.id.split('/')[0]! }) },
    })
    expect(screen.getAllByTestId('model-picker-group').map(el => el.textContent)).toEqual(['anthropic', 'openai'])
    fireEvent.change(screen.getByTestId('model-picker-search'), { target: { value: 'openai' } })
    expect(rowIds()).toEqual(['openai/gpt-5.5'])
  })
})
