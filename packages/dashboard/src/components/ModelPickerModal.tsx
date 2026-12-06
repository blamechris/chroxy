/**
 * ModelPickerModal (#6220) — modal model picker that replaces the cramped inline
 * model <select>. Keyboard-navigable (Esc/Tab via the shared Modal; Arrow keys to
 * move between options, Enter/click to select).
 *
 * #9580: rows are grouped (`groupModelsForPicker` in store-core). Each group lists
 * the default, then the active model, then the rest; older, snapshot-pinned and
 * no-longer-offered rows fold under "More". Pinning and the default are badges
 * with explanations rather than parentheses in the label. A search spans every
 * group and opens "More", so a large catalog (OpenRouter, #9579) stays usable.
 * How a provider groups its catalog is registered in lib/model-picker-grouping.ts.
 *
 * Disallowed models (via `DISALLOWED_MODEL_IDS`) are excluded upstream in the
 * server registry so they never reach `availableModels`; as a defensive
 * forward-compat hook this also renders any entry flagged `disabled` as a
 * non-selectable row.
 */
import { useMemo, useState, useRef, useEffect, useCallback } from 'react'
import {
  findModelEntry,
  resolveCurrentModel,
  presentModelChoices,
  groupModelsForPicker,
  modelMatchesQuery,
  describeModelPin,
  describeActiveModel,
  isPinnedModel,
  isRetainedModel,
  showsPinBadge,
  getProviderInfo,
  type ModelChoice,
} from '@chroxy/store-core'
import { Modal } from './Modal'
import type { ModelInfo } from '../store/types'
import { isImeComposing } from '../utils/ime'
import type { ModelPickerGrouping } from '../lib/model-picker-grouping'

export interface ModelPickerModalProps {
  open: boolean
  onClose: () => void
  availableModels: ModelInfo[]
  activeModel: string | null
  defaultModelId: string | null
  /** Active provider id; its display name heads the default group (e.g. "Claude Code (SDK)"). */
  providerLabel?: string | null
  /**
   * #8909 — model ids the backend refused for the client this session launched.
   * Matching rows render disabled and marked; the active one keeps its checkmark.
   */
  rejectedModelIds?: readonly string[]
  /** #9580 — how this provider groups its catalog (lib/model-picker-grouping.ts). */
  grouping?: ModelPickerGrouping
  onSelect: (id: string) => void
}

/** An entry that may carry a forward-compat `disabled` flag (not yet on ModelInfo). */
type PickerModel = ModelChoice & { disabled?: boolean }

export function ModelPickerModal({
  open,
  onClose,
  availableModels,
  activeModel,
  defaultModelId,
  providerLabel,
  rejectedModelIds,
  grouping,
  onSelect,
}: ModelPickerModalProps) {
  const [query, setQuery] = useState('')
  const listRef = useRef<HTMLDivElement>(null)

  // Reset the search each time the modal opens so a stale filter doesn't hide
  // the current model on reopen.
  useEffect(() => {
    if (open) setQuery('')
  }, [open])

  const choices = useMemo(() => presentModelChoices(availableModels), [availableModels])
  const activeEntry = findModelEntry(availableModels, resolveCurrentModel(activeModel, defaultModelId, providerLabel))
  const defaultEntry = findModelEntry(availableModels, defaultModelId)
  const activeTarget = activeEntry ? activeEntry.fullId || activeEntry.id : null
  const defaultTarget = defaultEntry ? defaultEntry.fullId || defaultEntry.id : null
  // #9580: when the active model is a pin and the roster has the family's
  // alias, offer an explicit, labelled unpin at the top of the picker.
  const unpin = useMemo(() => {
    const p = describeActiveModel(availableModels, activeModel, defaultModelId, providerLabel)
    return p.unpinTo && isPinnedModel(p.pin) ? { to: p.unpinTo, pin: p.pin, label: p.label } : null
  }, [availableModels, activeModel, defaultModelId, providerLabel])
  const rejectedSet = useMemo(() => new Set(rejectedModelIds ?? []), [rejectedModelIds])
  const isRejected = useCallback(
    (m: ModelInfo) => rejectedSet.size > 0 && (rejectedSet.has(m.id) || (m.fullId != null && rejectedSet.has(m.fullId))),
    [rejectedSet],
  )
  const groups = useMemo(() => groupModelsForPicker(choices, {
    activeTarget,
    defaultTarget,
    fallbackGroup: providerLabel
      ? { id: providerLabel, label: getProviderInfo(providerLabel).label }
      : { id: 'models', label: 'Models' },
    groupOf: grouping?.groupOf,
    isSecondary: grouping?.isSecondary,
  }), [choices, activeTarget, defaultTarget, providerLabel, grouping])

  // #9580: a search spans every group and shows matching "More" rows inline,
  // so a match is never hidden behind a collapsed toggle.
  const searching = query.trim().length > 0
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set())
  useEffect(() => {
    if (open) setExpanded(new Set())
  }, [open])
  const visibleGroups = useMemo(() => groups.map(g => {
    const match = (m: ModelChoice) => modelMatchesQuery(m, query, g.label)
    return {
      ...g,
      primary: g.primary.filter(match),
      more: g.more.filter(match),
    }
  }).filter(g => g.primary.length + g.more.length > 0), [groups, query])
  // Rows currently rendered, in order (drives type-to-pick).
  const filtered = useMemo(() => visibleGroups.flatMap(g => (
    searching || expanded.has(g.id) ? [...g.primary, ...g.more] : g.primary
  )), [visibleGroups, searching, expanded])

  const handleSelect = useCallback(
    (id: string) => {
      onSelect(id)
      onClose()
    },
    [onSelect, onClose],
  )

  // Arrow-key roving focus over the option rows (Esc + Tab-trap come from Modal).
  const handleListKeyDown = useCallback((e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
    e.preventDefault()
    const items = Array.from(
      listRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]:not([disabled])') ?? [],
    )
    if (items.length === 0) return
    const idx = items.findIndex((el) => el === document.activeElement)
    const nextIdx =
      e.key === 'ArrowDown'
        ? (idx + 1) % items.length
        : (idx - 1 + items.length) % items.length
    items[nextIdx]?.focus()
  }, [])

  // #6238: the search <input> is a sibling of the listbox, so its keydowns don't
  // bubble into `handleListKeyDown`. Wire the search-then-arrow flow directly:
  // ArrowDown jumps focus to the first enabled result; Enter selects when the
  // filter has narrowed to exactly one enabled match (type-to-pick).
  const handleSearchKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => {
      // #8064 — don't let an IME composition's commit key (usually Enter)
      // get read as "select the single matching model". `keyCode === 229`
      // is the Safari fallback for browsers that don't set `isComposing`
      // reliably.
      if (isImeComposing(e)) return
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        listRef.current
          ?.querySelector<HTMLButtonElement>('[role="option"]:not([disabled])')
          ?.focus()
        return
      }
      if (e.key === 'Enter') {
        const enabled = filtered.filter((m) => (m as PickerModel).disabled !== true && !isRejected(m))
        if (enabled.length === 1) {
          e.preventDefault()
          handleSelect(enabled[0]!.id)
        }
      }
    },
    [filtered, handleSelect, isRejected],
  )

  const renderRow = (m: PickerModel) => {
    const isDefault = defaultTarget != null && (m.fullId || m.id) === defaultTarget
    const isActive = activeTarget != null && (m.fullId || m.id) === activeTarget
    const rejected = isRejected(m)
    const disabled = m.disabled === true || rejected
    const pin = m.pin ? describeModelPin(m.pin) : null
    const showPin = pin != null && showsPinBadge(m, choices)
    const target = m.fullId || m.id
    return (
      <button
        key={m.id}
        type="button"
        role="option"
        aria-selected={isActive}
        disabled={disabled}
        className={`model-picker-item${isActive ? ' model-picker-item-active' : ''}`}
        data-testid={`model-picker-item-${m.id}`}
        title={rejected
          ? `The backend rejected ${target} for the client this session launched, so it cannot be used here.`
          : [target, isDefault ? 'Server default for new sessions.' : '', pin ? pin.explanation : ''].filter(Boolean).join(' — ')}
        onClick={() => {
          if (!disabled) handleSelect(m.id)
        }}
      >
        <span className="model-picker-item-label">
          <span>{m.plainLabel || m.id}</span>
          {isDefault ? <span className="model-picker-badge model-picker-badge--default">Default</span> : null}
          {showPin ? <span className="model-picker-badge" data-pin-kind={m.pin!.kind}>{pin!.badge}</span> : null}
          {rejected ? <span className="model-picker-note">refused by this session&apos;s client</span> : null}
          {isRetainedModel(m) ? <span className="model-picker-note">no longer offered</span> : null}
        </span>
        {isActive ? (
          <span className="model-picker-item-check" aria-hidden="true">
            ✓
          </span>
        ) : null}
      </button>
    )
  }

  return (
    <Modal open={open} onClose={onClose} title="Select model" maxWidth="520px" closeOnBackdrop>
      <div className="model-picker" data-testid="model-picker">
        <input
          type="text"
          className="model-picker-search"
          placeholder="Search models…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={handleSearchKeyDown}
          aria-label="Search models"
          data-testid="model-picker-search"
        />
        {unpin ? (
          <div className="model-picker-unpin" data-testid="model-picker-unpin-row">
            <span className="model-picker-unpin-text">{describeModelPin(unpin.pin).explanation}</span>
            <button
              type="button"
              className="model-picker-unpin-btn"
              data-testid="model-picker-unpin"
              onClick={() => handleSelect(unpin.to.id)}
              title={`Switch to ${unpin.to.fullId || unpin.to.id}, which moves to the newest ${unpin.pin.family} when one is released.`}
            >
              Follow the latest {unpin.pin.family.charAt(0).toUpperCase() + unpin.pin.family.slice(1)}
            </button>
          </div>
        ) : null}
        <div
          ref={listRef}
          className="model-picker-list"
          role="listbox"
          aria-label="Models"
          data-testid="model-picker-list"
          onKeyDown={handleListKeyDown}
        >
          {visibleGroups.length === 0 ? (
            <div className="model-picker-empty" data-testid="model-picker-empty">
              No models match “{query}”.
            </div>
          ) : (
            visibleGroups.map((g) => {
              const showMore = searching || expanded.has(g.id)
              return (
                <div key={g.id} role="group" aria-label={g.label} data-testid={`model-picker-section-${g.id}`}>
                  <div className="model-picker-group" data-testid="model-picker-group" aria-hidden="true">
                    {g.label}
                  </div>
                  {g.primary.map(renderRow)}
                  {g.more.length > 0 && !searching && (
                    <button
                      type="button"
                      className="model-picker-more-toggle"
                      data-testid="model-picker-more-toggle"
                      aria-expanded={showMore}
                      onClick={() => setExpanded(prev => {
                        const next = new Set(prev)
                        if (next.has(g.id)) next.delete(g.id)
                        else next.add(g.id)
                        return next
                      })}
                    >
                      {showMore ? `Fewer ${g.label} models` : `More ${g.label} models (${g.more.length}): older, pinned and retired`}
                    </button>
                  )}
                  {showMore && g.more.map(renderRow)}
                </div>
              )
            })
          )}
        </div>
      </div>
    </Modal>
  )
}
