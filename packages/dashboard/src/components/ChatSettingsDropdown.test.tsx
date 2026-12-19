/**
 * ChatSettingsDropdown — model trigger button (opens the modal picker, #6220) +
 * native <select> elements for Permission Mode and Thinking Level.
 */
import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup, fireEvent } from '@testing-library/react'
import { ChatSettingsDropdown, type ChatSettingsDropdownProps } from './ChatSettingsDropdown'
import { modelDisplayTarget } from '@chroxy/store-core'
import { COLLAPSIBLE_HEADER_KINDS } from '../utils/header-collapse'

afterEach(cleanup)

const MODELS = [
  { id: 'sonnet', label: 'Sonnet', fullId: 'claude-sonnet-4', contextWindow: 200000 },
  { id: 'haiku', label: 'Haiku', fullId: 'claude-haiku' },
  { id: 'opus', label: 'Opus', fullId: 'claude-opus-4-7', contextWindow: 200000 },
]

const PERMISSION_MODES = [
  { id: 'approve', label: 'Approve' },
  { id: 'auto-edit', label: 'Accept Edits' },
  { id: 'auto', label: 'Auto Approve' },
  { id: 'plan', label: 'Plan' },
]

/** Render ChatSettingsDropdown with sensible defaults; override any prop. */
function renderDropdown(overrides: Partial<ChatSettingsDropdownProps> = {}) {
  const props: ChatSettingsDropdownProps = {
    availableModels: MODELS,
    activeModel: 'sonnet',
    defaultModelId: null,
    onModelChange: vi.fn(),
    availablePermissionModes: PERMISSION_MODES,
    permissionMode: 'approve',
    onPermissionModeChange: vi.fn(),
    showThinkingLevel: false,
    thinkingLevel: null,
    onThinkingLevelChange: vi.fn(),
    ...overrides,
  }
  return render(<ChatSettingsDropdown {...props} />)
}

describe('ChatSettingsDropdown', () => {
  it('disables permission modes the active provider reports as unsupported', () => {
    const { container } = renderDropdown({
      availablePermissionModes: [
        { id: 'approve', label: 'Approve', supported: true, enforcement: 'chroxy' },
        { id: 'auto', label: 'Auto (unavailable)', supported: false, enforcement: 'unsupported' },
      ],
    })
    const auto = container.querySelector('select[data-kind="permission"] option[value="auto"]') as HTMLOptionElement
    expect(auto.disabled).toBe(true)
  })

  // #8619: the server's allowAutoPermissionMode gate is a SECOND reason Auto
  // can be unavailable, distinct from adapter support — and the header has no
  // Permissions section, so the reason has to live in the option's own label.
  describe('allowAutoPermissionMode gate (#8619)', () => {
    const roster = [
      { id: 'approve', label: 'Approve', supported: true, enforcement: 'unknown' as const },
      { id: 'auto', label: 'Auto', description: 'Auto copy', supported: true, enforcement: 'unknown' as const },
    ]
    const autoOption = (container: HTMLElement) =>
      container.querySelector('select[data-kind="permission"] option[value="auto"]') as HTMLOptionElement

    it('disables Auto and says why in its label when the server reports the gate off', () => {
      const { container } = renderDropdown({ availablePermissionModes: roster, autoPermissionModeAllowed: false })
      const auto = autoOption(container)
      expect(auto.disabled).toBe(true)
      expect(auto.textContent).toBe('Auto (disabled on this server)')
      expect(auto.title).toMatch(/allowAutoPermissionMode: true/)
    })

    it('offers Auto as the roster describes it when the gate is on', () => {
      const { container } = renderDropdown({ availablePermissionModes: roster, autoPermissionModeAllowed: true })
      const auto = autoOption(container)
      expect(auto.disabled).toBe(false)
      expect(auto.textContent).toBe('Auto')
      expect(auto.title).toBe('Auto copy')
    })

    it('leaves Auto alone when the daemon does not advertise the gate', () => {
      const { container } = renderDropdown({ availablePermissionModes: roster })
      const auto = autoOption(container)
      expect(auto.disabled).toBe(false)
      expect(auto.textContent).toBe('Auto')
    })

    it('keeps the adapter-unsupported label when both reasons apply (adapter reason wins)', () => {
      const { container } = renderDropdown({
        availablePermissionModes: [{ id: 'auto', label: 'Auto (unavailable)', supported: false, enforcement: 'unsupported' }],
        autoPermissionModeAllowed: false,
      })
      const auto = autoOption(container)
      expect(auto.disabled).toBe(true)
      expect(auto.textContent).toBe('Auto (unavailable)')
    })
  })

  // #8222: why a mode cannot be picked, said in the select's label and described
  // beside it, in the New Session modal's own words.
  describe('why a permission mode is unavailable (#8222)', () => {
    const AUTO_GATE_SENTENCE = 'Auto is disabled on this server: allowAutoPermissionMode is not enabled'
    const AUTO_GATE_SENTENCE_FULL = 'Auto is disabled on this server: allowAutoPermissionMode is not enabled, so no session can switch to Auto. Set allowAutoPermissionMode: true in the server config file on the dev machine (Settings → Security in the desktop app), then restart the daemon.'
    const gatedRoster = [
      { id: 'approve', label: 'Approve', supported: true, enforcement: 'unknown' as const },
      { id: 'auto', label: 'Auto', description: 'Auto copy', supported: true, enforcement: 'unknown' as const },
    ]
    const planRoster = [
      { id: 'approve', label: 'Approve', supported: true, enforcement: 'unknown' as const },
      { id: 'plan', label: 'Plan (unavailable)', description: 'Plan copy', supported: false, enforcement: 'unsupported' as const },
    ]
    const bothRoster = [...gatedRoster, planRoster[1]!]
    const permissionSelect = (container: HTMLElement) =>
      container.querySelector('select[data-kind="permission"]') as HTMLSelectElement
    const optionText = (container: HTMLElement, id: string) =>
      (container.querySelector(`select[data-kind="permission"] option[value="${id}"]`) as HTMLOptionElement).textContent
    const describedText = (select: HTMLElement) => {
      const id = select.getAttribute('aria-describedby')
      return id ? (select.ownerDocument.getElementById(id)?.textContent ?? null) : null
    }

    it('names the provider an unsupported mode is missing from, in the label', () => {
      const { container } = renderDropdown({ availablePermissionModes: planRoster, providerLabel: 'claude-tui' })
      expect(optionText(container, 'plan')).toBe('Plan (not available for Claude Code (TUI))')
    })

    it('keeps a true "(unavailable)" when the provider is not known', () => {
      const { container } = renderDropdown({ availablePermissionModes: planRoster, providerLabel: null })
      expect(optionText(container, 'plan')).toBe('Plan (unavailable)')
    })

    it('leaves the Auto gate label as it was', () => {
      const { container } = renderDropdown({ availablePermissionModes: gatedRoster, autoPermissionModeAllowed: false, providerLabel: 'claude-tui' })
      expect(optionText(container, 'auto')).toBe('Auto (disabled on this server)')
    })

    it('inline: describes the select by the gate reason, once, in a visually hidden element', () => {
      const { container } = renderDropdown({ availablePermissionModes: gatedRoster, autoPermissionModeAllowed: false, providerLabel: 'claude-tui' })
      const select = permissionSelect(container)
      expect(describedText(select)).toContain(AUTO_GATE_SENTENCE)
      expect(container.querySelectorAll(`#${CSS.escape(select.getAttribute('aria-describedby')!)}`)).toHaveLength(1)
      expect(container.querySelector(`#${CSS.escape(select.getAttribute('aria-describedby')!)}`)!.className).toContain('sr-only')
      expect(container.querySelector('[data-testid="permission-mode-note"]')).toBeNull()
    })

    it('inline: the select title ends with the same reason, and each option keeps its own title', () => {
      const { container } = renderDropdown({ availablePermissionModes: bothRoster, autoPermissionModeAllowed: false, providerLabel: 'claude-tui', permissionMode: 'approve' })
      const select = permissionSelect(container)
      const note = describedText(select)!
      expect(note).toContain(AUTO_GATE_SENTENCE)
      expect(note).toContain('Plan is not available for Claude Code (TUI).')
      expect(select.title.endsWith(note)).toBe(true)
      expect(select.title.startsWith('Permission mode: what the agent may do without asking. Now: Approve.')).toBe(true)
      expect((container.querySelector('option[value="plan"]') as HTMLOptionElement).title).toBe('Plan copy')
    })

    it('names a selected unsupported mode by the label its option shows, in the title too', () => {
      const inline = renderDropdown({ availablePermissionModes: planRoster, providerLabel: 'claude-tui', permissionMode: 'plan' })
      const title = permissionSelect(inline.container).title
      expect(title.startsWith('Permission mode: what the agent may do without asking. Now: Plan (not available for Claude Code (TUI)). Plan copy')).toBe(true)
      expect(title.includes('(unavailable)')).toBe(false)
      expect(title.endsWith('Plan is not available for Claude Code (TUI).')).toBe(true)
      inline.unmount()
      const menu = renderDropdown({ availablePermissionModes: planRoster, providerLabel: 'claude-tui', permissionMode: 'plan', placement: 'menu', collapsedKinds: new Set(['permission']) })
      expect(permissionSelect(menu.container).title).toBe('Permission mode: what the agent may do without asking. Now: Plan (not available for Claude Code (TUI)). Plan copy')
    })

    it('in the menu: sizes the menu for a selected unsupported mode\'s label, and for no other selection', () => {
      const selected = renderDropdown({ availablePermissionModes: planRoster, providerLabel: 'claude-tui', permissionMode: 'plan', placement: 'menu', collapsedKinds: new Set(['permission']) })
      const sizers = selected.container.querySelectorAll('.header-overflow-control-sizer')
      expect(sizers).toHaveLength(1)
      expect(sizers[0]!.textContent).toBe('Plan (not available for Claude Code (TUI))')
      expect(sizers[0]!.getAttribute('aria-hidden')).toBe('true')
      selected.unmount()
      const other = renderDropdown({ availablePermissionModes: planRoster, providerLabel: 'claude-tui', permissionMode: 'approve', placement: 'menu', collapsedKinds: new Set(['permission']) })
      expect(other.container.querySelector('.header-overflow-control-sizer')).toBeNull()
      other.unmount()
      const inline = renderDropdown({ availablePermissionModes: planRoster, providerLabel: 'claude-tui', permissionMode: 'plan' })
      expect(inline.container.querySelector('.header-overflow-control-sizer')).toBeNull()
    })

    it('Auto selected while the server gate is off: the sizer, the title and the note all name it, in the menu and inline', () => {
      const props = { availablePermissionModes: gatedRoster, autoPermissionModeAllowed: false, providerLabel: 'claude-tui', permissionMode: 'auto' }
      const menu = renderDropdown({ ...props, placement: 'menu', collapsedKinds: new Set(['permission']) })
      const sizers = menu.container.querySelectorAll('.header-overflow-control-sizer')
      expect(sizers).toHaveLength(1)
      expect(sizers[0]!.textContent).toBe('Auto (disabled on this server)')
      const menuSelect = permissionSelect(menu.container)
      expect(menuSelect.title).toBe('Permission mode: what the agent may do without asking. Now: Auto (disabled on this server). Auto copy')
      expect(screen.getByTestId('permission-mode-note').textContent).toBe(AUTO_GATE_SENTENCE_FULL)
      menu.unmount()
      const inline = renderDropdown(props)
      const select = permissionSelect(inline.container)
      expect(inline.container.querySelector('.header-overflow-control-sizer')).toBeNull()
      expect(select.title).toBe(`Permission mode: what the agent may do without asking. Now: Auto (disabled on this server). Auto copy ${AUTO_GATE_SENTENCE_FULL}`)
      expect(describedText(select)).toBe(AUTO_GATE_SENTENCE_FULL)
    })

    it('describes an unsupported mode the same way, with the provider named', () => {
      const { container } = renderDropdown({ availablePermissionModes: planRoster, providerLabel: 'codex' })
      expect(describedText(permissionSelect(container))).toBe('Plan is not available for Codex (CLI).')
    })

    it('says "this provider" when the provider is not known', () => {
      const { container } = renderDropdown({ availablePermissionModes: planRoster, providerLabel: null })
      expect(describedText(permissionSelect(container))).toBe('Plan is not available for this provider.')
    })

    it('says nothing when every mode is available: no description, no title suffix, no note', () => {
      const { container } = renderDropdown({ availablePermissionModes: gatedRoster, autoPermissionModeAllowed: true, providerLabel: 'claude-tui' })
      const select = permissionSelect(container)
      expect(select.hasAttribute('aria-describedby')).toBe(false)
      expect(select.title).toBe('Permission mode: what the agent may do without asking. Now: Approve.')
      expect(container.querySelector('.sr-only')).toBeNull()
    })

    it('in the menu: a visible note under the select, tied to it, and no hidden copy', () => {
      const { container } = renderDropdown({
        availablePermissionModes: bothRoster, autoPermissionModeAllowed: false, providerLabel: 'claude-tui',
        placement: 'menu', collapsedKinds: new Set(['permission']),
      })
      const select = permissionSelect(container)
      const note = screen.getByTestId('permission-mode-note')
      expect(note.getAttribute('role')).toBe('note')
      expect(note.textContent).toContain(AUTO_GATE_SENTENCE)
      expect(note.textContent).toContain('Plan is not available for Claude Code (TUI).')
      expect(select.getAttribute('aria-describedby')).toBe(note.id)
      // The note is on screen under the select: the title does not repeat it.
      expect(select.title.includes(AUTO_GATE_SENTENCE)).toBe(false)
      expect(select.title).toBe('Permission mode: what the agent may do without asking. Now: Approve.')
      expect(container.querySelector('.sr-only')).toBeNull()
    })

    it('in the menu: no note and no description when every mode is available', () => {
      const { container } = renderDropdown({
        availablePermissionModes: gatedRoster, autoPermissionModeAllowed: true, providerLabel: 'claude-tui',
        placement: 'menu', collapsedKinds: new Set(['permission']),
      })
      expect(screen.queryByTestId('permission-mode-note')).toBeNull()
      expect(permissionSelect(container).hasAttribute('aria-describedby')).toBe(false)
    })

    it('does not announce anything repeatedly: no live region carries the note', () => {
      const { container } = renderDropdown({
        availablePermissionModes: bothRoster, autoPermissionModeAllowed: false, providerLabel: 'claude-tui',
        placement: 'menu', collapsedKinds: new Set(['permission']),
      })
      expect(container.querySelector('[aria-live], [role="status"], [role="alert"]')).toBeNull()
    })
  })

  // #6220 — the model picker is now a button that opens a modal (was a native
  // <select>). Only permission + thinking remain native <select> comboboxes.
  describe('model trigger button (#6220)', () => {
    it('renders the model trigger as a button (not a native select)', () => {
      renderDropdown()
      const trigger = screen.getByTestId('chat-settings-trigger')
      expect(trigger).toBeInTheDocument()
      expect(trigger.tagName.toLowerCase()).toBe('button')
    })

    it('shows the active model label', () => {
      renderDropdown({ activeModel: 'sonnet' })
      expect(screen.getByTestId('chat-settings-trigger').textContent).toContain('Sonnet')
    })

    // #9580: the label is the model's name once; "server default" is in the tooltip.
    it('names the server-default model once and says it is the default in the tooltip', () => {
      renderDropdown({ defaultModelId: 'sonnet', activeModel: 'sonnet' })
      const trigger = screen.getByTestId('chat-settings-trigger')
      expect(trigger.textContent).toBe('Sonnet')
      expect(trigger.getAttribute('title')).toContain('Server default for new sessions.')
    })

    it('resolves a full-id activeModel to its label, not "Default" (#5628)', () => {
      renderDropdown({ defaultModelId: 'sonnet', activeModel: 'claude-opus-4-7' })
      const t = screen.getByTestId('chat-settings-trigger').textContent || ''
      expect(t).toContain('Opus')
      expect(t).not.toMatch(/^Default/)
    })

    it('carries the data-kind="model" sizing hook + the model tooltip (#5181/#3888)', () => {
      renderDropdown({ activeModel: 'opus' })
      const trigger = screen.getByTestId('chat-settings-trigger')
      expect(trigger.getAttribute('data-kind')).toBe('model')
      expect(trigger.getAttribute('title')).toContain('claude-opus-4-7')
      expect(trigger.getAttribute('aria-label')).toBe(trigger.getAttribute('title'))
    })

    it('opens the modal picker on click and lists every model', () => {
      renderDropdown()
      expect(screen.queryByTestId('model-picker')).toBeNull()
      fireEvent.click(screen.getByTestId('chat-settings-trigger'))
      expect(screen.getByTestId('model-picker')).toBeInTheDocument()
      expect(screen.getByTestId('model-picker-item-sonnet')).toBeInTheDocument()
      expect(screen.getByTestId('model-picker-item-haiku')).toBeInTheDocument()
      expect(screen.getByTestId('model-picker-item-opus')).toBeInTheDocument()
    })

    it('threads rejectedModelIds into the picker so the refused row is disabled (#8909)', () => {
      renderDropdown({ rejectedModelIds: ['opus'] })
      fireEvent.click(screen.getByTestId('chat-settings-trigger'))
      expect((screen.getByTestId('model-picker-item-opus') as HTMLButtonElement).disabled).toBe(true)
      expect((screen.getByTestId('model-picker-item-sonnet') as HTMLButtonElement).disabled).toBe(false)
    })

    it('calls onModelChange when a model is picked from the modal', () => {
      const onModelChange = vi.fn()
      renderDropdown({ onModelChange })
      fireEvent.click(screen.getByTestId('chat-settings-trigger'))
      fireEvent.click(screen.getByTestId('model-picker-item-haiku'))
      expect(onModelChange).toHaveBeenCalledWith('haiku')
    })
  })

  it('renders a permission-mode select alongside the model button', () => {
    renderDropdown()
    // Model is a button now; permission is the only combobox by default.
    expect(screen.getAllByRole('combobox').length).toBeGreaterThanOrEqual(1)
  })

  it('hides thinking level when showThinkingLevel is false (permission only)', () => {
    renderDropdown({ showThinkingLevel: false })
    expect(screen.getAllByRole('combobox')).toHaveLength(1)
  })

  it('shows thinking level when showThinkingLevel is true', () => {
    renderDropdown({ showThinkingLevel: true, thinkingLevel: 'default' })
    // Permission + Thinking = 2 comboboxes (model is a button).
    expect(screen.getAllByRole('combobox')).toHaveLength(2)
  })

  it('explains an unsupported Codex switch without claiming the driver prompts (#9857)', () => {
    renderDropdown({ providerLabel: 'codex', showPermissionMode: false })
    expect(screen.queryByRole('combobox')).toBeNull()
    const badge = screen.getByText('Modes unavailable')
    expect(badge).toHaveAccessibleName(/Codex.*does not support permission mode switching/i)
    expect(badge).not.toHaveAccessibleName(/Approve/i)
  })

  it('explains a missing Codex roster in overflow without inventing modes (#9857)', () => {
    renderDropdown({
      providerLabel: 'codex', availablePermissionModes: [], permissionMode: null,
      placement: 'menu', collapsedKinds: new Set(['permission']),
    })
    expect(screen.queryByRole('combobox')).toBeNull()
    expect(screen.getByText(/server has not sent permission modes/i)).toBeVisible()
  })

  it('hides permission mode select when showPermissionMode is false (#3835)', () => {
    renderDropdown({ showPermissionMode: false })
    // Model is a button (not a combobox); with permission + thinking hidden none remain.
    expect(screen.queryAllByRole('combobox')).toHaveLength(0)
    expect(screen.getByTestId('chat-settings-trigger')).toBeInTheDocument()
  })

  it('defaults to showing permission mode when showPermissionMode is omitted', () => {
    renderDropdown()
    expect(screen.getAllByRole('combobox')).toHaveLength(1)
  })

  it('calls onPermissionModeChange when mode is selected', () => {
    const onPermissionModeChange = vi.fn()
    renderDropdown({ onPermissionModeChange })
    // Permission is the first (only) combobox now that the model is a button.
    fireEvent.change(screen.getAllByRole('combobox')[0]!, { target: { value: 'auto' } })
    expect(onPermissionModeChange).toHaveBeenCalledWith('auto')
  })

  it('calls onThinkingLevelChange when level is selected', () => {
    const onThinkingLevelChange = vi.fn()
    renderDropdown({ showThinkingLevel: true, thinkingLevel: 'default', onThinkingLevelChange })
    // Order: permission (0), thinking (1).
    fireEvent.change(screen.getAllByRole('combobox')[1]!, { target: { value: 'high' } })
    expect(onThinkingLevelChange).toHaveBeenCalledWith('high')
  })

  // #7730 — the three literal <option>s that used to live in this component were
  // a copy of the Claude vocabulary, so a codex session could only ever be
  // offered levels codex does not have. The options now come from the ACTIVE
  // MODEL's row.
  describe('per-model thinking levels (#7730)', () => {
    function thinkingSelect() {
      return screen.getAllByRole('combobox')[1] as HTMLSelectElement
    }
    function optionValues() {
      return Array.from(thinkingSelect().options).map(o => o.value)
    }

    it('offers whatever the model advertises — including a level no list in this repo contains', () => {
      renderDropdown({
        showThinkingLevel: true,
        thinkingLevel: 'zzz',
        thinkingLevels: [
          { id: 'low', label: 'Low' },
          { id: 'zzz', label: 'Zzz' },
          { id: 'xhigh', label: 'Xhigh' },
        ],
      })
      expect(optionValues()).toEqual(['low', 'zzz', 'xhigh'])
      expect(thinkingSelect().value).toBe('zzz')
    })

    it('emits the invented level verbatim on change', () => {
      const onThinkingLevelChange = vi.fn()
      renderDropdown({
        showThinkingLevel: true,
        thinkingLevel: 'low',
        thinkingLevels: [{ id: 'low', label: 'Low' }, { id: 'zzz', label: 'Zzz' }],
        onThinkingLevelChange,
      })
      fireEvent.change(thinkingSelect(), { target: { value: 'zzz' } })
      expect(onThinkingLevelChange).toHaveBeenCalledWith('zzz')
    })

    // #7786 — clearing the override from the picker.
    describe('Model default entry (#7786)', () => {
      const codexRoster = [{ id: 'low', label: 'Low' }, { id: 'xhigh', label: 'Xhigh' }]

      it('is offered on a roster with no `default` level, and sends the CLEAR, not a level', () => {
        const onThinkingLevelChange = vi.fn()
        const onThinkingLevelClear = vi.fn()
        renderDropdown({ showThinkingLevel: true, thinkingLevel: 'xhigh', thinkingLevels: codexRoster, onThinkingLevelChange, onThinkingLevelClear })
        expect(optionValues()).toEqual(['low', 'xhigh', ''])
        expect(Array.from(thinkingSelect().options).map(o => o.textContent)).toEqual(['Low', 'Xhigh', 'Model default'])
        fireEvent.change(thinkingSelect(), { target: { value: '' } })
        expect(onThinkingLevelClear).toHaveBeenCalledTimes(1)
        expect(onThinkingLevelChange).not.toHaveBeenCalled()
      })

      it('stays offered on a fresh codex session whose current level is the placeholder `default`', () => {
        renderDropdown({ showThinkingLevel: true, thinkingLevel: 'default', thinkingLevels: codexRoster, onThinkingLevelClear: vi.fn() })
        // `default` is APPENDED as the current level; the clear entry must not vanish because of it.
        expect(optionValues()).toEqual(['low', 'xhigh', 'default', ''])
      })

      it('is NOT offered where `default` is already a level (Claude: Auto is that choice)', () => {
        renderDropdown({ showThinkingLevel: true, thinkingLevel: 'high', onThinkingLevelClear: vi.fn() })
        expect(optionValues()).toEqual(['default', 'high', 'max'])
      })

      it('is NOT offered when the client supplies no clear handler', () => {
        renderDropdown({ showThinkingLevel: true, thinkingLevel: 'xhigh', thinkingLevels: codexRoster })
        expect(optionValues()).toEqual(['low', 'xhigh'])
      })

      it('a normal level still goes through onThinkingLevelChange', () => {
        const onThinkingLevelChange = vi.fn()
        const onThinkingLevelClear = vi.fn()
        renderDropdown({ showThinkingLevel: true, thinkingLevel: 'low', thinkingLevels: codexRoster, onThinkingLevelChange, onThinkingLevelClear })
        fireEvent.change(thinkingSelect(), { target: { value: 'xhigh' } })
        expect(onThinkingLevelChange).toHaveBeenCalledWith('xhigh')
        expect(onThinkingLevelClear).not.toHaveBeenCalled()
      })
    })

    // The other half of the pair: a row with no reasoning levels — every Claude
    // provider today — renders exactly what it always did.
    it('falls back to the Claude triple when the model advertises no levels', () => {
      renderDropdown({ showThinkingLevel: true, thinkingLevel: 'default' })
      expect(optionValues()).toEqual(['default', 'high', 'max'])
      expect(Array.from(thinkingSelect().options).map(o => o.textContent)).toEqual(['Auto', 'High', 'Max'])
    })

    it('an empty levels array falls back too (an empty picker is never the answer)', () => {
      renderDropdown({ showThinkingLevel: true, thinkingLevel: 'high', thinkingLevels: [] })
      expect(optionValues()).toEqual(['default', 'high', 'max'])
    })

    // #5628's trap, re-applied: a <select> whose value matches no <option>
    // silently renders the FIRST one, so the control would claim the session is
    // at a level it is not.
    it('APPENDS a current level the model does not offer rather than mis-selecting the first option', () => {
      renderDropdown({
        showThinkingLevel: true,
        thinkingLevel: 'default',
        thinkingLevels: [{ id: 'low', label: 'Low' }, { id: 'xhigh', label: 'Xhigh' }],
      })
      expect(optionValues()).toEqual(['low', 'xhigh', 'default'])
      expect(thinkingSelect().value).toBe('default')
      // The LABEL matters as much as the value, and pinning only values is what
      // let the appended option render its raw id: `default` is 'Auto'
      // everywhere else in this control, and this is the path a fresh codex
      // session takes (ws-history replays `thinkingLevel || 'default'`).
      expect(Array.from(thinkingSelect().options).map(o => o.textContent)).toEqual(['Low', 'Xhigh', 'Auto'])
    })
  })

  it('does not render any prompt-evaluator checkbox in the header', () => {
    renderDropdown()
    expect(screen.queryByTestId('prompt-evaluator-toggle')).toBeNull()
    expect(screen.queryByTestId('prompt-evaluator-checkbox')).toBeNull()
  })

  // #3888 — the trigger button surfaces model + context-window via title/aria so
  // a visually-truncated label is never lost to AT users. (The picker's option
  // list + default/active marking are covered in ModelPickerModal.test.tsx.)
  describe('active-model tooltip (#3888)', () => {
    // #8594: App passes a target that has already been resolved from the
    // selection ID. Another row may legally use that target as its own ID.
    describe.each([true, false])('colliding model targets (caller resolves: %s)', callerResolves => {
      const models = [
        { id: 'chosen', fullId: 'model-one', label: 'First', contextWindow: 200000 },
        { id: 'model-one', fullId: 'model-two', label: 'Second', contextWindow: 1000000 },
      ]

      it.each([
        // #9580: the label is the model's name once; "server default" moved to the tooltip.
        { activeModel: 'chosen', defaultModelId: 'model-one', label: 'First', isDefault: false },
        { activeModel: null, defaultModelId: 'chosen', label: 'First', isDefault: true },
      ])('keeps the accepted target, row and opaque selection for $label (default: $isDefault)', ({ activeModel, defaultModelId, label, isDefault }) => {
        const onModelChange = vi.fn()
        // Native Storage is a proxy: spying on the instance can silently
        // store a key instead of replacing its method. Cover the polyfill too.
        const prototype = Object.getPrototypeOf(localStorage) as Storage
        const storage = typeof prototype.setItem === 'function' ? prototype : localStorage
        const setPreference = vi.spyOn(storage, 'setItem')
        const removePreference = vi.spyOn(storage, 'removeItem')
        const clearPreferences = vi.spyOn(storage, 'clear')
        try {
          const target = modelDisplayTarget(models, activeModel, defaultModelId, 'codex')
          expect(target).toBe('model-one')
          renderDropdown({
            availableModels: models,
            activeModel,
            defaultModelId,
            providerLabel: 'codex',
            modelTooltipTarget: callerResolves ? target : undefined,
            onModelChange,
          })
          const trigger = screen.getByTestId('chat-settings-trigger')
          const title = `Active model: model-one.${isDefault ? ' Server default for new sessions.' : ''} Context window: 200,000 tokens.`
          expect(trigger.textContent).toBe(label)
          expect(trigger).toHaveAttribute('title', title)
          expect(trigger).toHaveAttribute('aria-label', title)
          expect(onModelChange).not.toHaveBeenCalled()
          expect(setPreference).not.toHaveBeenCalled()
          expect(removePreference).not.toHaveBeenCalled()
          expect(clearPreferences).not.toHaveBeenCalled()

          fireEvent.click(trigger)
          const chosen = screen.getByTestId('model-picker-item-chosen')
          const second = screen.getByTestId('model-picker-item-model-one')
          expect(chosen).toHaveAttribute('aria-selected', 'true')
          // #9580: the default is a badge and a tooltip sentence, not "(default)" in the label.
          const defaultNote = ' — Server default for new sessions.'
          expect(chosen).toHaveAttribute('title', `model-one${isDefault ? defaultNote : ''}`)
          expect(second).toHaveAttribute('aria-selected', 'false')
          expect(second).toHaveAttribute('title', `model-two${isDefault ? '' : defaultNote}`)
          expect((isDefault ? chosen : second).textContent).toMatch(/Default/)
          expect((isDefault ? second : chosen).textContent).not.toMatch(/Default/)
          expect(onModelChange).not.toHaveBeenCalled()
          fireEvent.click(chosen)
          expect(onModelChange.mock.calls).toEqual([['chosen']])
          expect(screen.queryByTestId('model-picker')).toBeNull()
          expect(setPreference).not.toHaveBeenCalled()
          expect(removePreference).not.toHaveBeenCalled()
          expect(clearPreferences).not.toHaveBeenCalled()
        } finally {
          setPreference.mockRestore()
          removePreference.mockRestore()
          clearPreferences.mockRestore()
        }
      })

      // Duplicate provider targets are valid. Keep the exact target-ID row's
      // metadata precedence instead of borrowing an earlier alias's window.
      it.each([1000000, undefined])('retains duplicate-target metadata when an earlier alias has window %s', contextWindow => {
        const duplicates = [
          { id: 'alias', fullId: 'target', label: 'Shared', contextWindow },
          { id: 'target', fullId: 'target', label: 'Shared', contextWindow: 200000 },
        ]
        const target = modelDisplayTarget(duplicates, 'target', null, 'codex')
        expect(target).toBe('target')
        renderDropdown({
          availableModels: duplicates,
          activeModel: 'target',
          modelTooltipTarget: callerResolves ? target : undefined,
        })
        const trigger = screen.getByTestId('chat-settings-trigger')
        expect(trigger.textContent).toBe('Shared')
        expect(trigger).toHaveAttribute('title', 'Active model: target. Context window: 200,000 tokens.')
        expect(trigger).toHaveAttribute('aria-label', trigger.title)
      })

      it('still resolves an exact selection ID before presenting its target', () => {
        const target = modelDisplayTarget(models, 'model-one', null, 'codex')
        expect(target).toBe('model-two')
        renderDropdown({
          availableModels: models,
          activeModel: 'model-one',
          modelTooltipTarget: callerResolves ? target : undefined,
        })
        const trigger = screen.getByTestId('chat-settings-trigger')
        expect(trigger.textContent).toBe('Second')
        expect(trigger).toHaveAttribute('title', 'Active model: model-two. Context window: 1,000,000 tokens.')
        fireEvent.click(trigger)
        expect(screen.getByTestId('model-picker-item-model-one')).toHaveAttribute('aria-selected', 'true')
        expect(screen.getByTestId('model-picker-item-chosen')).toHaveAttribute('aria-selected', 'false')
      })
    })

    it('exposes model id and context-window via title attribute', () => {
      renderDropdown({ activeModel: 'opus' })
      const trigger = screen.getByTestId('chat-settings-trigger')
      const title = trigger.getAttribute('title') || ''
      expect(title).toContain('claude-opus-4-7')
      expect(title).toContain('200,000 tokens')
    })

    it('exposes the same prose via aria-label for screen readers', () => {
      renderDropdown({ activeModel: 'opus' })
      const trigger = screen.getByTestId('chat-settings-trigger')
      expect(trigger.getAttribute('aria-label')).toBe(trigger.getAttribute('title'))
    })

    it('omits the context-window sentence when contextWindow is missing', () => {
      renderDropdown({ activeModel: 'haiku' })
      const trigger = screen.getByTestId('chat-settings-trigger')
      const title = trigger.getAttribute('title') || ''
      expect(title).toContain('claude-haiku')
      expect(title).not.toMatch(/context window/i)
    })

    it('falls back to a generic line when no model is active', () => {
      renderDropdown({ availableModels: [{ id: 'x', label: 'X', fullId: 'x' }], activeModel: null })
      const trigger = screen.getByTestId('chat-settings-trigger')
      const title = trigger.getAttribute('title') || ''
      expect(title.toLowerCase()).toContain('active model')
    })

    it('matches activeModel against fullId as well as id', () => {
      renderDropdown({ activeModel: 'claude-opus-4-7' })
      const trigger = screen.getByTestId('chat-settings-trigger')
      const title = trigger.getAttribute('title') || ''
      expect(title).toContain('claude-opus-4-7')
      expect(title).toContain('200,000 tokens')
    })
  })

  // #4464 — TUI provider declares `modelSwitch: false`; the dashboard hides the
  // picker (availableModels=[]) and shows a non-interactive read-only badge.
  describe('read-only model badge (#4464)', () => {
    it('renders a non-interactive badge when availableModels is empty and readOnlyModel is set', () => {
      renderDropdown({ availableModels: [], readOnlyModel: 'opus' })
      expect(screen.queryByTestId('chat-settings-trigger')).toBeNull()
      const badge = screen.getByTestId('active-model-badge')
      expect(badge).toBeInTheDocument()
      expect(badge.tagName.toLowerCase()).not.toBe('select')
    })

    it('badge text surfaces the active model id', () => {
      renderDropdown({ availableModels: [], readOnlyModel: 'opus' })
      expect(screen.getByTestId('active-model-badge').textContent).toContain('opus')
    })

    it('badge falls back to "Provider default" when readOnlyModel is an empty string', () => {
      renderDropdown({ availableModels: [], readOnlyModel: '' })
      expect(screen.getByTestId('active-model-badge').textContent).toBe('Provider default')
    })

    it('does NOT render the badge when the picker is shown (availableModels non-empty)', () => {
      renderDropdown({ availableModels: MODELS, activeModel: 'opus', readOnlyModel: 'opus' })
      expect(screen.queryByTestId('active-model-badge')).toBeNull()
      expect(screen.getByTestId('chat-settings-trigger')).toBeInTheDocument()
    })

    it('does NOT render the badge when readOnlyModel is null', () => {
      renderDropdown({ availableModels: [], readOnlyModel: null })
      expect(screen.queryByTestId('active-model-badge')).toBeNull()
    })

    it('badge surfaces buildActiveModelTooltip output via title and aria-label', () => {
      renderDropdown({ availableModels: [], activeModel: 'opus', readOnlyModel: 'opus' })
      const badge = screen.getByTestId('active-model-badge')
      expect(badge.getAttribute('title')).toMatch(/active model/i)
      expect(badge.getAttribute('title')).toContain('opus')
      expect(badge.getAttribute('aria-label')).toBe(badge.getAttribute('title'))
    })
  })

  // #4019 / #4211 — permission-mode description flows onto the permission
  // <select>'s title (and each <option>'s title).
  describe('#4019 permission-mode description tooltip', () => {
    const MODES_WITH_DESC = [
      { id: 'approve', label: 'Approve', description: 'Default. Each tool call gates on your approval.' },
      { id: 'auto', label: 'Auto (skip all prompts)', description: 'Auto-approve every tool call. Equivalent to claude --dangerously-skip-permissions.' },
      { id: 'plan', label: 'Plan', description: 'Plan mode — Claude plans before acting; each tool call still gates on approval.' },
    ]

    it('select title reflects the description of the currently-selected mode', () => {
      const { container } = renderDropdown({
        availablePermissionModes: MODES_WITH_DESC,
        permissionMode: 'auto',
      })
      const permSelect = container.querySelector('select[data-kind="permission"]')
      expect(permSelect).toBeTruthy()
      const title = permSelect!.getAttribute('title') || ''
      expect(title).toContain('Auto-approve every tool call')
      expect(title).toContain('claude --dangerously-skip-permissions')
    })

    it('select title updates when permissionMode prop changes', () => {
      const { container, rerender } = renderDropdown({
        availablePermissionModes: MODES_WITH_DESC,
        permissionMode: 'approve',
      })
      const sel = () => container.querySelector('select[data-kind="permission"]')
      expect(sel()!.getAttribute('title')).toContain('Default')
      rerender(<ChatSettingsDropdown
        availableModels={MODELS}
        activeModel="sonnet"
        defaultModelId={null}
        onModelChange={vi.fn()}
        availablePermissionModes={MODES_WITH_DESC}
        permissionMode="plan"
        onPermissionModeChange={vi.fn()}
        showThinkingLevel={false}
        thinkingLevel={null}
        onThinkingLevelChange={vi.fn()}
      />)
      expect(sel()!.getAttribute('title')).toMatch(/Plan mode/i)
    })

    // #9580: the select always says what it is; an old server's missing
    // description just leaves the mode's own sentence off.
    it('falls back gracefully when the selected mode has no description (old server)', () => {
      const { container } = renderDropdown({
        availablePermissionModes: [
          { id: 'approve', label: 'Approve' },
          { id: 'auto', label: 'Auto' },
        ],
        permissionMode: 'auto',
      })
      const permSelect = container.querySelector('select[data-kind="permission"]')
      expect(permSelect!.getAttribute('title')).toBe('Permission mode: what the agent may do without asking. Now: Auto.')
    })

    it('each <option> carries its mode description as title (and omits it when missing)', () => {
      const MIXED = [
        { id: 'approve', label: 'Approve', description: 'Default. Each tool call gates on your approval.' },
        { id: 'auto', label: 'Auto', description: 'Auto-approve every tool call.' },
        { id: 'legacy', label: 'Legacy' },
      ]
      const { container } = renderDropdown({
        availablePermissionModes: MIXED,
        permissionMode: 'approve',
      })
      const permSelect = container.querySelector('select[data-kind="permission"]')
      expect(permSelect).toBeTruthy()
      const options = Array.from(permSelect!.querySelectorAll('option')) as HTMLOptionElement[]
      expect(options).toHaveLength(MIXED.length)

      const byValue = (v: string) => {
        const opt = options.find(o => o.value === v)
        expect(opt, `option[value="${v}"] missing`).toBeTruthy()
        return opt!
      }
      expect(byValue('approve').getAttribute('title')).toBe(
        'Default. Each tool call gates on your approval.',
      )
      expect(byValue('auto').getAttribute('title')).toBe('Auto-approve every tool call.')
      const legacyTitle = byValue('legacy').getAttribute('title')
      expect(legacyTitle === null || legacyTitle === '').toBe(true)
    })
  })

  // #6901 — read-only Codex sandbox badge. session_list carries `codexSandbox`
  // only for codex sessions; the badge is display-only (a change needs a new
  // session — Codex applies the sandbox at thread start).
  describe('#6901 codex sandbox read-only badge', () => {
    it('renders a read-only badge with the mode label when codexSandbox is set', () => {
      renderDropdown({ codexSandbox: 'read-only' })
      const badge = screen.getByTestId('codex-sandbox-badge')
      expect(badge).toBeInTheDocument()
      expect(badge.tagName.toLowerCase()).not.toBe('select')
      // Label single-sourced from CODEX_SANDBOX_MODE_META ('Read-only').
      expect(badge.textContent).toContain('Read-only')
    })

    it('surfaces the mid-session constraint in the badge tooltip', () => {
      renderDropdown({ codexSandbox: 'workspace-write' })
      const badge = screen.getByTestId('codex-sandbox-badge')
      const title = badge.getAttribute('title') || ''
      expect(title).toContain('Workspace write')
      expect(title).toMatch(/new session/i)
      expect(badge.getAttribute('aria-label')).toBe(title)
    })

    it('does NOT render the badge for a non-codex session (codexSandbox null)', () => {
      renderDropdown({ codexSandbox: null })
      expect(screen.queryByTestId('codex-sandbox-badge')).toBeNull()
    })

    it('does NOT render the badge when codexSandbox is omitted entirely', () => {
      renderDropdown()
      expect(screen.queryByTestId('codex-sandbox-badge')).toBeNull()
    })
  })

  // #8700 — the picker says what the operator ASKED for; for a provider that
  // reports what it applied, a read-only readout beside it says what Claude
  // Code did. It is never a control, and never shown where the provider makes
  // no such report.
  describe('effective thinking level readout (#8700)', () => {
    const LEVELS = [
      { id: 'default', label: 'Auto' },
      { id: 'low', label: 'Low' },
      { id: 'medium', label: 'Medium' },
      { id: 'high', label: 'High' },
    ]
    const readout = () => screen.getByTestId('effective-thinking-level')
    const renderWithReport = (overrides: Partial<ChatSettingsDropdownProps> = {}) =>
      renderDropdown({
        showThinkingLevel: true,
        thinkingLevels: LEVELS,
        thinkingLevelEffective: true,
        ...overrides,
      })

    it('shows the level the provider reports it applied', () => {
      renderWithReport({ thinkingLevel: 'medium', effectiveThinkingLevel: 'medium' })
      expect(readout().textContent).toBe('Effective: Medium')
      expect(readout().getAttribute('data-mismatch')).toBe('false')
    })

    it('is not a mismatch when the operator left the picker on Auto', () => {
      renderWithReport({ thinkingLevel: 'default', effectiveThinkingLevel: 'high' })
      expect(readout().textContent).toBe('Effective: High')
      expect(readout().getAttribute('data-mismatch')).toBe('false')
    })

    it.each([[null], [undefined]])('says unknown, with when it resolves, while the report is %s', (effective) => {
      renderWithReport({ thinkingLevel: 'high', effectiveThinkingLevel: effective })
      expect(readout().textContent).toBe('Effective: unknown')
      expect(readout().getAttribute('title')).toMatch(/once a turn starts/)
      // Unknown is not a disagreement: there is nothing to disagree with yet.
      expect(readout().getAttribute('data-mismatch')).toBe('false')
    })

    it('flags a mismatch between an explicit request and the applied level, in words as well as colour', () => {
      renderWithReport({ thinkingLevel: 'high', effectiveThinkingLevel: 'medium' })
      expect(readout().textContent).toBe('Effective: Medium')
      expect(readout().getAttribute('data-mismatch')).toBe('true')
      expect(readout().className).toContain('chat-settings-effective--mismatch')
      expect(readout().getAttribute('title')).toBe('Requested High; Claude Code applied Medium.')
      expect(readout().getAttribute('aria-label')).toContain('Requested High; Claude Code applied Medium.')
    })

    it('renders no readout when the provider does not declare the capability', () => {
      renderWithReport({ thinkingLevel: 'high', effectiveThinkingLevel: 'medium', thinkingLevelEffective: false })
      expect(screen.queryByTestId('effective-thinking-level')).toBeNull()
    })

    it('renders no readout when the capability is absent (an older daemon)', () => {
      renderDropdown({ showThinkingLevel: true, thinkingLevel: 'high', effectiveThinkingLevel: 'medium' })
      expect(screen.queryByTestId('effective-thinking-level')).toBeNull()
    })

    it('renders no readout when the picker itself is hidden', () => {
      renderWithReport({ showThinkingLevel: false, thinkingLevel: 'high', effectiveThinkingLevel: 'medium' })
      expect(screen.queryByTestId('effective-thinking-level')).toBeNull()
    })

    it('leaves the picker exactly as it was, and the readout is not interactive', () => {
      const onThinkingLevelChange = vi.fn()
      renderWithReport({ thinkingLevel: 'high', effectiveThinkingLevel: 'medium', onThinkingLevelChange })
      const select = screen.getByLabelText('Thinking level') as HTMLSelectElement
      expect(select.value).toBe('high')
      expect(Array.from(select.options).map(o => o.textContent)).toEqual(['Auto', 'Low', 'Medium', 'High'])
      fireEvent.click(readout())
      expect(onThinkingLevelChange).not.toHaveBeenCalled()
      expect(readout().tagName.toLowerCase()).not.toMatch(/^(select|button|a|input)$/)
    })
  })
})

describe('model presentation (#8260)', () => {
  it('shows Provider default for an unresolved SDK sentinel', () => {
    renderDropdown({ availableModels: [{ id: 'default', fullId: 'default', label: 'Default' }], activeModel: 'default', defaultModelId: 'default' })
    expect(screen.getByTestId('chat-settings-trigger').textContent).toBe('Provider default')
  })
  it('shows a dated running model using a display-only family label', () => {
    renderDropdown({ availableModels: [{ id: 'haiku-4-5', fullId: 'claude-haiku-4-5', label: 'Haiku 4.5' }], activeModel: 'claude-haiku-4-5-20251101', providerLabel: 'claude-sdk' })
    // #9580: the date is pin data (a Snapshot badge + tooltip), not label text.
    expect(screen.getByTestId('chat-settings-trigger').textContent).toBe('Haiku 4.5')
    expect(screen.getByTestId('chat-settings-trigger').title).toContain('claude-haiku-4-5-20251101')
    expect(screen.getByTestId('model-pin-badge').textContent).toBe('Snapshot')
    expect(screen.getByTestId('model-pin-badge').title).toContain('2025-11-01 snapshot')
  })
})

it('shows neutral unknown Claude label and tooltip, then exact observed model', () => {
  const props = { activeModel: null, modelTooltipTarget: null, defaultModelId: 'sonnet', providerLabel: 'claude-sdk' }
  const view = renderDropdown(props)
  const trigger = screen.getByTestId('chat-settings-trigger')
  expect(trigger.textContent).toBe('Provider default')
  expect(trigger.title).not.toContain('claude-sonnet')
  expect(trigger.title).not.toContain('Context window')
  fireEvent.click(trigger)
  expect(screen.getAllByRole('option').filter(row => row.getAttribute('aria-selected') === 'true')).toHaveLength(0)
  view.unmount()
  renderDropdown({ ...props, activeModel: 'claude-opus-4-7', modelTooltipTarget: 'claude-opus-4-7' })
  expect(screen.getByTestId('chat-settings-trigger').textContent).toBe('Opus')
  expect(screen.getByTestId('chat-settings-trigger').title).toContain('claude-opus-4-7')
})
it('keeps a named non-Claude producer default label and target', () => {
  renderDropdown({ activeModel: null, defaultModelId: 'sonnet', providerLabel: 'codex' })
  expect(screen.getByTestId('chat-settings-trigger').textContent).toBe('Sonnet')
  expect(screen.getByTestId('chat-settings-trigger').title).toContain('claude-sonnet-4')
  expect(screen.getByTestId('chat-settings-trigger').title).toContain('Server default for new sessions.')
})

// #8629: the header measures its column and moves the controls that do not fit
// into the overflow menu. Two instances share one set of props: the inline one
// keeps every control mounted (hiding the collapsed ones in place so their width
// stays measurable), the menu one renders only the collapsed ones.
describe('ChatSettingsDropdown collapse placement (#8629)', () => {
  const sharedProps = {
    codexSandbox: 'workspace-write' as const,
    showThinkingLevel: true,
    thinkingLevel: 'high',
    thinkingLevelEffective: true,
    effectiveThinkingLevel: null,
  }

  it('inline: nothing collapsed renders every control live', () => {
    const { container } = renderDropdown(sharedProps)
    expect(container.querySelectorAll('[data-collapsed]')).toHaveLength(0)
    const kinds = Array.from(container.querySelectorAll('[data-kind]')).map(el => el.getAttribute('data-kind'))
    expect(kinds).toEqual(expect.arrayContaining(['model', 'permission', 'codex-sandbox', 'thinking', 'thinking-effective']))
  })

  it('inline: a collapsed control stays mounted (its width is still measurable) but hidden and inert', () => {
    const { container } = renderDropdown({ ...sharedProps, collapsedKinds: new Set(['thinking', 'thinking-effective', 'codex-sandbox']) })
    for (const kind of ['thinking', 'thinking-effective', 'codex-sandbox']) {
      const el = container.querySelector(`[data-kind="${kind}"]`) as HTMLElement
      expect(el, kind).not.toBeNull()
      expect(el.getAttribute('data-collapsed'), kind).toBe('true')
      expect(el.hasAttribute('inert'), kind).toBe(true)
    }
    for (const kind of ['model', 'permission']) {
      const el = container.querySelector(`[data-kind="${kind}"]`) as HTMLElement
      expect(el.hasAttribute('data-collapsed'), kind).toBe(false)
      expect(el.hasAttribute('inert'), kind).toBe(false)
    }
  })

  it('menu: renders only the collapsed controls, as real controls with their accessible names and a caption', () => {
    renderDropdown({ ...sharedProps, placement: 'menu', collapsedKinds: new Set(['permission', 'thinking']) })
    const permission = screen.getByRole('combobox', { name: 'Permission mode' }) as HTMLSelectElement
    const thinking = screen.getByRole('combobox', { name: 'Thinking level' }) as HTMLSelectElement
    expect(permission.value).toBe('approve')
    expect(thinking.value).toBe('high')
    expect(screen.getByText('Permission mode')).toBeInTheDocument()
    expect(screen.queryByTestId('chat-settings-trigger')).not.toBeInTheDocument()
    expect(screen.queryByTestId('codex-sandbox-badge')).not.toBeInTheDocument()
    expect(screen.queryByTestId('effective-thinking-level')).not.toBeInTheDocument()
  })

  it('menu: a collapsed select still reports its change', () => {
    const onThinkingLevelChange = vi.fn()
    renderDropdown({ ...sharedProps, placement: 'menu', collapsedKinds: new Set(['thinking']), onThinkingLevelChange, thinkingLevels: [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High' }] })
    fireEvent.change(screen.getByRole('combobox', { name: 'Thinking level' }), { target: { value: 'low' } })
    expect(onThinkingLevelChange).toHaveBeenCalledWith('low')
  })

  it('menu: the model button asks the owner to open the picker, and mounts no modal of its own', () => {
    const onPickerOpenChange = vi.fn()
    renderDropdown({ placement: 'menu', collapsedKinds: new Set(['model']), pickerOpen: false, onPickerOpenChange })
    fireEvent.click(screen.getByTestId('chat-settings-trigger'))
    expect(onPickerOpenChange).toHaveBeenCalledWith(true)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('inline: the picker modal is owned here and opens from the controlled state even when its button is collapsed', () => {
    renderDropdown({ collapsedKinds: new Set(['model']), pickerOpen: true, onPickerOpenChange: vi.fn() })
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  // The single source of truth: whatever the header can collapse, the menu can render.
  describe('every collapsible kind', () => {
    const full = { ...sharedProps, thinkingLevels: [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High' }] }
    const withModelSwitch = { ...full, readOnlyModel: null }
    const readOnly = { ...full, availableModels: [], readOnlyModel: 'Provider default' }
    // #9580: the pin badge renders only for a pinned target the roster can unpin.
    const pinned = {
      ...withModelSwitch,
      availableModels: [
        { id: 'sonnet', fullId: 'sonnet', label: 'Sonnet 5.5' },
        { id: 'sonnet-5-5', fullId: 'claude-sonnet-5-5', label: 'Sonnet 5.5' },
      ],
      activeModel: 'sonnet-5-5',
      providerLabel: 'claude-sdk',
    }

    it('is the whole set of root controls the inline row renders', () => {
      const rootKinds = (props: Partial<ChatSettingsDropdownProps>) => {
        const { container, unmount } = renderDropdown(props)
        const kinds = Array.from(container.children).map(el => el.getAttribute('data-kind')).filter(Boolean)
        unmount()
        return kinds
      }
      const seen = new Set([...rootKinds(withModelSwitch), ...rootKinds(readOnly), ...rootKinds(pinned)])
      expect([...seen].sort()).toEqual([...COLLAPSIBLE_HEADER_KINDS].sort())
    })

    it.each([...COLLAPSIBLE_HEADER_KINDS])('%s renders in the menu when collapsed, and not inline-live', kind => {
      const props = kind === 'model-readonly' ? readOnly : kind === 'model-pin' ? pinned : withModelSwitch
      const menu = renderDropdown({ ...props, placement: 'menu', collapsedKinds: new Set([kind]) })
      const rows = menu.container.querySelectorAll('[data-control]')
      expect(Array.from(rows).map(r => r.getAttribute('data-control')), kind).toEqual([kind])
      expect(rows[0]!.textContent!.length, `${kind} has something to read in the menu`).toBeGreaterThan(0)
      menu.unmount()
      // The same set inline hides exactly that control and leaves the others live.
      const inline = renderDropdown({ ...props, collapsedKinds: new Set([kind]) })
      const hiddenKinds = Array.from(inline.container.querySelectorAll('[data-collapsed]')).map(el => el.getAttribute('data-kind'))
      expect(hiddenKinds, kind).toEqual([kind])
    })
  })
})

// #9580: the header names the model once, makes pinning explicit (badge +
// explanation; unpin from the picker), and captions the two selects.
describe('model header clarity (#9580)', () => {
  const ROSTER = [
    { id: 'sonnet', fullId: 'sonnet', label: 'Sonnet 5.5' },
    { id: 'sonnet-5-5', fullId: 'claude-sonnet-5-5', label: 'Sonnet 5.5' },
    { id: 'fable-5-2', fullId: 'claude-fable-5-2', label: 'Fable 5.2' },
  ]

  it('labels the button with the model name only, for the pinned server default', () => {
    renderDropdown({ availableModels: ROSTER, activeModel: 'sonnet-5-5', defaultModelId: 'sonnet-5-5', providerLabel: 'claude-sdk' })
    const trigger = screen.getByTestId('chat-settings-trigger')
    expect(trigger.textContent).toBe('Sonnet 5.5')
    expect(trigger.getAttribute('title')).toMatch(/^Active model: claude-sonnet-5-5\. Server default for new sessions\. Pinned to claude-sonnet-5-5/)
  })

  // The badge is a static marker (a 28px header row cannot hold a 44px
  // target, and a pill that switches models on click would surprise); the
  // labelled unpin action lives at the top of the picker.
  it('shows a static Pinned badge that explains the pin, and the picker offers the unpin', () => {
    const onModelChange = vi.fn()
    renderDropdown({ availableModels: ROSTER, activeModel: 'sonnet-5-5', defaultModelId: null, providerLabel: 'claude-sdk', onModelChange })
    const badge = screen.getByTestId('model-pin-badge')
    expect(badge.textContent).toBe('Pinned')
    expect(badge.tagName).toBe('SPAN')
    expect(badge.getAttribute('title')).toMatch(/stays on Sonnet 5\.5 when the sonnet alias moves.*open the model picker and choose "Follow the latest"/)
    fireEvent.click(badge)
    expect(onModelChange).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId('chat-settings-trigger'))
    const unpin = screen.getByTestId('model-picker-unpin')
    expect(unpin.textContent).toBe('Follow the latest Sonnet')
    fireEvent.click(unpin)
    expect(onModelChange).toHaveBeenCalledWith('sonnet')
  })

  it('offers no unpin in the picker when the active model already follows the alias', () => {
    renderDropdown({ availableModels: ROSTER, activeModel: 'sonnet', defaultModelId: null, providerLabel: 'claude-sdk' })
    fireEvent.click(screen.getByTestId('chat-settings-trigger'))
    expect(screen.queryByTestId('model-picker-unpin')).toBeNull()
  })

  it('names the permission select by its visible caption in the header', () => {
    renderDropdown({ availableModels: ROSTER, activeModel: 'sonnet', defaultModelId: null, providerLabel: 'claude-sdk' })
    expect(screen.getByRole('combobox', { name: 'Permissions' })).toBeInTheDocument()
  })

  it('renders a static, explained badge for a dated snapshot with no alias to unpin to', () => {
    renderDropdown({ availableModels: [{ id: 'h', fullId: 'claude-haiku-4-5-20251001', label: 'Haiku 4.5' }], activeModel: 'h', defaultModelId: null, providerLabel: 'claude-sdk' })
    const badge = screen.getByTestId('model-pin-badge')
    expect(badge.tagName).toBe('SPAN')
    expect(badge.textContent).toBe('Snapshot')
    expect(badge.getAttribute('title')).toMatch(/2025-10-01 snapshot.*choose a "Latest" model in the picker/)
  })

  it('shows no badge for a version pin with nothing to unpin to; the tooltip still says it', () => {
    renderDropdown({ availableModels: ROSTER, activeModel: 'fable-5-2', defaultModelId: null, providerLabel: 'claude-sdk' })
    expect(screen.queryByTestId('model-pin-badge')).toBeNull()
    expect(screen.getByTestId('chat-settings-trigger').getAttribute('title')).toMatch(/Pinned to claude-fable-5-2/)
  })

  it('shows no pin badge for an alias or a provider without pins', () => {
    renderDropdown({ availableModels: ROSTER, activeModel: 'sonnet', defaultModelId: null, providerLabel: 'claude-sdk' })
    expect(screen.queryByTestId('model-pin-badge')).toBeNull()
    cleanup()
    renderDropdown({ availableModels: [{ id: 'gpt-5.5', fullId: 'gpt-5.5', label: 'GPT-5.5' }], activeModel: 'gpt-5.5', defaultModelId: null, providerLabel: 'codex' })
    expect(screen.queryByTestId('model-pin-badge')).toBeNull()
  })

  it('captions the permission and thinking selects and explains them on hover', () => {
    const { container } = renderDropdown({
      showThinkingLevel: true,
      thinkingLevel: 'default',
      thinkingLevels: [{ id: 'default', label: 'Auto' }, { id: 'high', label: 'High' }],
    })
    const captions = Array.from(container.querySelectorAll('.header-control-caption')).map(el => el.textContent)
    expect(captions).toEqual(['Permissions', 'Thinking'])
    expect(container.querySelector('select[data-kind="permission"]')!.getAttribute('title')).toMatch(/^Permission mode: what the agent may do without asking\. Now: /)
    expect(container.querySelector('select[data-kind="thinking"]')!.getAttribute('title')).toMatch(/^Thinking level: .*Now: Auto\. Auto lets the model decide\./)
  })

  it('lists model-pin as a collapsible kind right after model', () => {
    expect(COLLAPSIBLE_HEADER_KINDS.slice(0, 3)).toEqual(['permission', 'model', 'model-pin'])
  })
})

// #9076: the permission-mode and thinking-level selectors are named on screen by
// a real <label> tied to the select, so `Approve` reads as the selected mode and
// not as a button. The caption and its select are one unit.
describe('permission and thinking captions (#9076)', () => {
  const shown = { showThinkingLevel: true, thinkingLevel: 'default' }
  const labelsFor = (container: HTMLElement) => Array.from(container.querySelectorAll('label'))
  const captionOf = (container: HTMLElement, text: string) =>
    labelsFor(container).find(l => l.textContent === text) as HTMLLabelElement | undefined

  it('header: each select has a real label with its caption, tied by htmlFor and id', () => {
    const { container } = renderDropdown(shown)
    const permissionCaption = captionOf(container, 'Permissions')!
    const thinkingCaption = captionOf(container, 'Thinking')!
    const permission = container.querySelector('select[data-kind="permission"]') as HTMLSelectElement
    const thinking = container.querySelector('select[data-kind="thinking"]') as HTMLSelectElement
    expect(permissionCaption).toBeDefined()
    expect(thinkingCaption).toBeDefined()
    expect(permission.id).not.toBe('')
    expect(thinking.id).not.toBe('')
    expect(permission.id).not.toBe(thinking.id)
    expect(permissionCaption.htmlFor).toBe(permission.id)
    expect(thinkingCaption.htmlFor).toBe(thinking.id)
    expect(permissionCaption.control).toBe(permission)
    expect(thinkingCaption.control).toBe(thinking)
    // One unit: the caption sits in the same wrapper as its select.
    expect(permissionCaption.closest('.header-select-fit')).not.toBeNull()
    expect(permissionCaption.closest('.header-select-fit')).toBe(permission.closest('.header-select-fit'))
    expect(thinkingCaption.closest('.header-select-fit')).not.toBeNull()
    expect(thinkingCaption.closest('.header-select-fit')).toBe(thinking.closest('.header-select-fit'))
  })

  it('header: the captions are visible text, not hidden from the accessibility tree', () => {
    const { container } = renderDropdown(shown)
    for (const text of ['Permissions', 'Thinking']) {
      const caption = captionOf(container, text)!
      expect(caption.getAttribute('aria-hidden'), text).toBeNull()
      expect(caption.closest('[aria-hidden="true"]'), text).toBeNull()
    }
  })

  it('header: accessible names are unchanged', () => {
    renderDropdown(shown)
    expect(screen.getByRole('combobox', { name: 'Permissions' })).toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: 'Thinking level' })).toBeInTheDocument()
  })

  it('header: a click on a caption activates its select', () => {
    const { container } = renderDropdown(shown)
    const permission = container.querySelector('select[data-kind="permission"]') as HTMLSelectElement
    const onClick = vi.fn()
    permission.addEventListener('click', onClick)
    fireEvent.click(captionOf(container, 'Permissions')!)
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('menu: the full-word captions are real labels for the live selects, with the same accessible names', () => {
    const { container } = renderDropdown({ ...shown, placement: 'menu', collapsedKinds: new Set(['permission', 'thinking']) })
    const permissionCaption = captionOf(container, 'Permission mode')!
    const thinkingCaption = captionOf(container, 'Thinking level')!
    expect(permissionCaption.control).toBe(screen.getByRole('combobox', { name: 'Permission mode' }))
    expect(thinkingCaption.control).toBe(screen.getByRole('combobox', { name: 'Thinking level' }))
    expect(permissionCaption.control!.id).not.toBe('')
    expect(permissionCaption.closest('[data-control="permission"]')).not.toBeNull()
    expect(permissionCaption.closest('[data-control="permission"]')).toBe(permissionCaption.control!.closest('[data-control="permission"]'))
  })

  it('header and menu instances never share an id', () => {
    const header = renderDropdown({ ...shown, collapsedKinds: new Set(['permission', 'thinking']) })
    const menu = renderDropdown({ ...shown, placement: 'menu', collapsedKinds: new Set(['permission', 'thinking']) })
    const ids = Array.from(document.querySelectorAll('select[data-kind]')).map(s => s.id)
    expect(ids).toHaveLength(4)
    expect(new Set(ids).size).toBe(4)
    header.unmount()
    menu.unmount()
  })

  it('a collapsed header pair keeps its captions inside the hidden, inert wrapper (the menu has the live copy)', () => {
    const { container } = renderDropdown({ ...shown, collapsedKinds: new Set(['permission', 'thinking']) })
    for (const [kind, text] of [['permission', 'Permissions'], ['thinking', 'Thinking']] as const) {
      const wrapper = container.querySelector(`[data-kind="${kind}"][data-collapsed="true"]`) as HTMLElement
      expect(wrapper.hasAttribute('inert'), kind).toBe(true)
      expect(wrapper.contains(captionOf(container, text)!), kind).toBe(true)
    }
  })

  describe('a select that is not rendered has no caption', () => {
    it('thinking: showThinkingLevel is false (a provider without thinking levels)', () => {
      const { container } = renderDropdown({ showThinkingLevel: false })
      expect(container.querySelector('select[data-kind="thinking"]')).toBeNull()
      expect(captionOf(container, 'Thinking')).toBeUndefined()
      expect(captionOf(container, 'Permissions')).toBeDefined()
    })

    it('permission: the provider hides the permission switch (showPermissionMode false)', () => {
      const { container } = renderDropdown({ ...shown, showPermissionMode: false })
      expect(container.querySelector('select[data-kind="permission"]')).toBeNull()
      expect(captionOf(container, 'Permissions')).toBeUndefined()
      expect(captionOf(container, 'Thinking')).toBeDefined()
    })

    it('permission: no modes on offer', () => {
      const { container } = renderDropdown({ ...shown, availablePermissionModes: [] })
      expect(container.querySelector('select[data-kind="permission"]')).toBeNull()
      expect(captionOf(container, 'Permissions')).toBeUndefined()
    })

    it('neither: a read-only session with no selects renders no label at all', () => {
      const { container } = renderDropdown({ availableModels: [], readOnlyModel: 'Provider default', showPermissionMode: false, showThinkingLevel: false })
      expect(container.querySelector('select')).toBeNull()
      expect(labelsFor(container)).toHaveLength(0)
    })

    it('menu: only the collapsed control is rendered, with only its own caption', () => {
      const { container } = renderDropdown({ ...shown, placement: 'menu', collapsedKinds: new Set(['thinking']) })
      expect(container.querySelector('select[data-kind="permission"]')).toBeNull()
      expect(captionOf(container, 'Permission mode')).toBeUndefined()
      expect(captionOf(container, 'Thinking level')).toBeDefined()
      expect(labelsFor(container).filter(l => l.control === null)).toHaveLength(0)
    })

    it('menu: nothing collapsed renders no caption', () => {
      const { container } = renderDropdown({ ...shown, placement: 'menu' })
      expect(labelsFor(container)).toHaveLength(0)
    })
  })
})

// #9076: when the row cannot hold a caption without moving a control into the
// menu, the caption is shed: the root says so, the stylesheet takes it out of the
// flow, and the label stays in the DOM, tied to its select.
describe('shed captions (#9076)', () => {
  const shown = { showThinkingLevel: true, thinkingLevel: 'default' }
  const root = (container: HTMLElement, kind: string) => container.querySelector(`.header-select-fit[data-kind="${kind}"]`) as HTMLElement

  it('marks the root of a shed caption and keeps the label in the document, tied to its select', () => {
    const { container } = renderDropdown({ ...shown, shedCaptionKinds: new Set(['thinking']) })
    const thinking = root(container, 'thinking')
    expect(thinking.getAttribute('data-caption-shed')).toBe('true')
    const label = thinking.querySelector('label') as HTMLLabelElement
    expect(label.textContent).toBe('Thinking')
    expect(label.control).toBe(thinking.querySelector('select'))
    expect(screen.getByRole('combobox', { name: 'Thinking level' })).toBeInTheDocument()
  })

  it('leaves the other control alone', () => {
    const { container } = renderDropdown({ ...shown, shedCaptionKinds: new Set(['thinking']) })
    expect(root(container, 'permission').hasAttribute('data-caption-shed')).toBe(false)
    expect(root(container, 'permission').querySelector('label')).not.toBeNull()
  })

  it('marks nothing when no caption is shed', () => {
    const { container } = renderDropdown(shown)
    expect(container.querySelectorAll('[data-caption-shed]')).toHaveLength(0)
  })

  it('does not mark a collapsed control, a kind with no caption, or the menu copy', () => {
    const collapsed = renderDropdown({ ...shown, collapsedKinds: new Set(['thinking']), shedCaptionKinds: new Set(['thinking', 'model']) })
    expect(root(collapsed.container, 'thinking').hasAttribute('data-caption-shed')).toBe(false)
    expect(collapsed.container.querySelector('[data-kind="model"]')!.hasAttribute('data-caption-shed')).toBe(false)
    collapsed.unmount()
    const menu = renderDropdown({ ...shown, placement: 'menu', collapsedKinds: new Set(['thinking']), shedCaptionKinds: new Set(['thinking']) })
    expect(menu.container.querySelectorAll('[data-caption-shed]')).toHaveLength(0)
    expect(menu.container.querySelector('label')!.textContent).toBe('Thinking level')
  })

  it('a select that is not rendered has no caption, shed or not', () => {
    const { container } = renderDropdown({ showThinkingLevel: false, shedCaptionKinds: new Set(['thinking', 'permission']) })
    expect(container.querySelector('[data-kind="thinking"]')).toBeNull()
    expect(root(container, 'permission').getAttribute('data-caption-shed')).toBe('true')
  })
})
