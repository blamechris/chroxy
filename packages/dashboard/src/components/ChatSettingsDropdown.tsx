/**
 * ChatSettingsDropdown — Model, Permission Mode, and Thinking Level controls.
 *
 * #6220: the Model control is a BUTTON that opens `ModelPickerModal` (the inline
 * <select> couldn't hold the full per-provider model set). Permission Mode and
 * Thinking Level remain native <select> elements, which render their menus via
 * the OS compositor — avoiding CSS overflow/z-index clipping in Tauri WKWebView.
 * The modal renders above everything via the shared `Modal` overlay, so it's
 * likewise clipping-immune.
 */
import { useEffect, useId, useMemo, useState, type ReactNode } from 'react'
import { modelDisplayTarget, describeActiveModel, describeModelPin, isPinnedModel, derivePermissionModeNote, unsupportedPermissionModeLabel, getProviderLabel, type ActiveModelPresentation } from '@chroxy/store-core'
import type { ModelInfo } from '../store/types'
import type { PermissionMode } from '@chroxy/store-core'
import { isPermissionModeDisabled } from '../lib/permission-mode-cycle'
// #6901: single-source the sandbox label/description from protocol's
// CODEX_SANDBOX_MODE_META so the read-only badge below never re-declares the
// copy (same list the create-time selector uses).
import {
  CODEX_SANDBOX_MODE_META,
  type CodexSandboxMode,
  thinkingLevelOptions,
  formatThinkingLevelLabel,
  LEGACY_DEFAULT_THINKING_LEVEL,
  isThinkingLevelMismatch,
  type ThinkingLevelOption,
} from '@chroxy/protocol'
import { ModelPickerModal } from './ModelPickerModal'
import { modelPickerGrouping } from '../lib/model-picker-grouping'
import type { CollapsibleHeaderKind } from '../utils/header-collapse'

/**
 * Compose the hover tooltip for the active-model select (#3888).
 *
 * Mirrors the prose used by `lib/status-tooltips.modelTooltip()` (#3887) so
 * the header pill and footer chip stay in sync. Inlined here rather than
 * imported because the helper module is not yet on `main` — once #3887
 * lands, this can be refactored to call the shared helper.
 *
 * Receives an already-resolved display target, not a selection ID. Match
 * only the row's target: another row may use this target as its opaque ID
 * (#8594), so resolving it as an ID again would show that other model.
 * Within matching targets, retain exact-ID metadata precedence over aliases.
 */
function buildActiveModelTooltip(
  availableModels: ModelInfo[],
  display: string | null,
  presentation?: ActiveModelPresentation,
): string {
  const info = availableModels.find(m => m.id === display && (m.fullId || m.id) === display)
    ?? availableModels.find(m => (m.fullId || m.id) === display)
  if (!display) {
    return 'Active model. Click the model picker in the header to switch.'
  }
  const win = typeof info?.contextWindow === 'number' && info.contextWindow > 0
    ? ` Context window: ${info.contextWindow.toLocaleString()} tokens.`
    : ''
  // #9580: the label says the model once; the tooltip carries what used to be
  // folded into it — the exact target, whether it is the server default, and
  // what its pin means.
  const isDefault = presentation?.isDefault ? ' Server default for new sessions.' : ''
  const pin = presentation?.pin ? ` ${describeModelPin(presentation.pin).explanation}` : ''
  return `Active model: ${display}.${isDefault}${pin}${win}`
}

/**
 * #8629: what a collapsed control carries in the header row. `visibility:hidden`
 * (via `[data-collapsed]`) keeps its box so the width stays measurable; `inert`
 * takes it out of the tab order, the accessibility tree and pointer hit-testing,
 * so the only live copy of the control is the one in the overflow menu.
 */
type HiddenControlProps = { 'data-collapsed': 'true'; inert: true }
const HIDDEN_CONTROL_PROPS: HiddenControlProps = { 'data-collapsed': 'true', inert: true }

/** <option> value of the "Model default" entry (#7786). Never a valid level. */
const THINKING_LEVEL_CLEAR_VALUE = ''

export interface ChatSettingsDropdownProps {
  availableModels: ModelInfo[]
  /** #8909 — model ids the backend refused for this session's client; shown disabled in the picker. */
  rejectedModelIds?: readonly string[]
  activeModel: string | null
  /** Already-resolved display target from modelDisplayTarget; never a selection ID. */
  modelTooltipTarget?: string | null
  defaultModelId: string | null
  onModelChange: (id: string) => void
  // #4464: render a non-interactive pill instead of the model <select>
  // when the active provider doesn't expose a mid-session model switch
  // (today: claude TUI — see claude-tui-session.js capability.modelSwitch=false).
  // Passing a string here causes the badge to render in the picker's slot
  // showing the caller's formatted label (or "Provider default" when empty).
  // The actual target remains in activeModel for its tooltip. Null hides model UI —
  // same as today's "availableModels=[]" behaviour for the transient
  // provider-switch case where we don't want a flash of a stale label.
  readOnlyModel?: string | null
  // #6220: active provider id. Named `providerLabel` for history; the picker
  // renders its display name as the group header and looks up its grouping
  // (lib/model-picker-grouping.ts, #9580) by it.
  providerLabel?: string | null
  // #4019: PermissionMode carries an optional `description` field server-side
  // (PERMISSION_MODES exports it for every mode). Use the typed import from
  // store-core so the title-attribute hint stays in lockstep with the wire shape.
  availablePermissionModes: PermissionMode[]
  permissionMode: string | null
  onPermissionModeChange: (mode: string) => void
  // Hide the permission-mode picker when the active provider doesn't expose
  // a permission-mode switch (e.g. legacy codex exec). Default true keeps Claude behavior
  // unchanged. #3835.
  showPermissionMode?: boolean
  // #8619: the server's `allowAutoPermissionMode` opt-in, from
  // auth_ok.capabilities.autoPermissionMode. `false` disables the Auto option
  // and says why in its label (a switch would be refused with
  // AUTO_MODE_DISABLED_BY_CONFIG); `undefined` (older daemon) leaves the
  // option exactly as the roster describes it.
  autoPermissionModeAllowed?: boolean
  // #6901: the active/resolved Codex sandbox mode for a running codex session
  // (from session_list — only codex sessions carry it). When set, a READ-ONLY
  // badge renders showing the current sandbox. Codex applies the sandbox once at
  // thread start, so this is display-only — changing it needs a new session.
  // `null`/`undefined` (every non-codex session) renders nothing.
  codexSandbox?: CodexSandboxMode | null
  showThinkingLevel: boolean
  thinkingLevel: string | null
  // #7730: the levels THIS session's model offers, in the provider's own order
  // — from the active model's catalog row (`reasoningLevels` /
  // `defaultReasoningLevel`), which for codex is the binary's own
  // `supportedReasoningEfforts`. The three literal <option>s that used to live
  // below were a copy of the Claude vocabulary, so a codex session could only
  // be offered levels codex does not have. Omitted → the Claude triple, which
  // is what `thinkingLevelOptions(null)` resolves to, so a row with no
  // reasoning levels (every Claude provider today) renders exactly as before.
  //
  // #7784: that empty-list fallback is the CLAUDE roster, so an EMPTY array
  // here would put the Claude triple on a provider whose gate refuses all
  // three. `App` therefore never renders this control with an empty list —
  // `showThinkingLevel` requires `activeModelThinkingLevels.length > 0` — and a
  // new call site must do the same rather than relying on the fallback below.
  thinkingLevels?: ThinkingLevelOption[]
  onThinkingLevelChange: (level: string) => void
  // #7786: clear the session's own level (`set_thinking_level` with `level:
  // null`) so the provider/model default applies again. When given, the picker
  // gains a "Model default" entry — but only on a roster that has no `default`
  // level of its own: Claude's `default` ("Auto") already IS that choice, and
  // a second spelling of it would be two options for one state. Omitted =
  // no entry (a client that cannot send the clear must not offer it).
  onThinkingLevelClear?: () => void
  // #8700: the active provider's `thinkingLevelEffective` capability — it
  // REPORTS the level it actually applied (claude-sdk family). Only then does
  // the picker get a read-only "Effective: <level>" readout beside it: the
  // picker says what was asked for, the readout says what Claude Code did with
  // it, because an adaptive model can run at an effort the picker never named.
  // Anything but `true` (older daemon, a provider with no such report) renders
  // no readout — "unknown" is only honest where the provider could have known.
  thinkingLevelEffective?: boolean
  // #8700: the level the provider last reported applying, from the session's
  // `effectiveThinkingLevel`. `null` / `undefined` read as "unknown": not
  // reported yet (before the first turn starts, right after a model change, or
  // the CLI could not answer).
  effectiveThinkingLevel?: string | null
  // #8629: where this instance renders. `inline` (the default) is the header
  // row: every control is mounted there, and one named in `collapsedKinds` stays
  // in the layout (so its natural width remains measurable) but is hidden and
  // inert. `menu` is the overflow menu's section: ONLY the controls in
  // `collapsedKinds`, as the same working controls, each with a visible caption.
  placement?: 'inline' | 'menu'
  // #8629: the `data-kind`s of the controls the header column cannot fit
  // (useCollapsedHeaderControls). Absent = nothing collapsed.
  collapsedKinds?: ReadonlySet<string>
  // #9076: the `data-kind`s whose caption is not shown because the row cannot hold
  // it without moving a control into the menu (useCollapsedHeaderControls). The
  // label stays in the DOM, tied to its select; the root carries
  // `data-caption-shed` and the stylesheet takes the caption out of the flow.
  shedCaptionKinds?: ReadonlySet<string>
  // #8629: the model picker's open state, controlled by the caller when the
  // model button may render in a SECOND instance (the overflow menu): the modal
  // lives only in the inline instance, because the menu unmounts when it is
  // dismissed, taking a modal it owned with it.
  pickerOpen?: boolean
  onPickerOpenChange?: (open: boolean) => void
  // promptEvaluator was originally rendered here as a per-session
  // checkbox alongside the model + permission selects. Moved to the
  // SettingsPanel ("Active session" section) — the inline toggle was
  // crowding the header and the "Auto-evaluate" label kept wrapping.
  // Settings panel gives it room with a hint line.
}

export function ChatSettingsDropdown({
  availableModels,
  rejectedModelIds,
  activeModel,
  modelTooltipTarget,
  defaultModelId,
  onModelChange,
  availablePermissionModes,
  permissionMode,
  onPermissionModeChange,
  showPermissionMode = true,
  autoPermissionModeAllowed,
  codexSandbox = null,
  showThinkingLevel,
  thinkingLevel,
  thinkingLevels,
  onThinkingLevelChange,
  onThinkingLevelClear,
  thinkingLevelEffective = false,
  effectiveThinkingLevel,
  readOnlyModel = null,
  providerLabel = null,
  placement = 'inline',
  collapsedKinds,
  shedCaptionKinds,
  pickerOpen: pickerOpenProp,
  onPickerOpenChange,
}: ChatSettingsDropdownProps) {
  // #6220: the model picker is now a button that opens a modal (was a native
  // <select>). The select couldn't comfortably hold the full per-provider model
  // set; the modal gives room for grouping, the default marker, and search.
  const [pickerOpenState, setPickerOpenState] = useState(false)
  const pickerOpen = pickerOpenProp ?? pickerOpenState
  const setPickerOpen = (open: boolean) => {
    setPickerOpenState(open)
    onPickerOpenChange?.(open)
  }
  // #6237 review: close the picker if the model list empties (a known transient
  // during a provider switch — see readOnlyModel prop docs). The button/modal
  // subtree is gated on `availableModels.length > 0`, so without this the modal
  // unmounts while `pickerOpen` stays true and would silently reopen when models
  // repopulate.
  useEffect(() => {
    if (availableModels.length === 0) {
      setPickerOpenState(false)
      onPickerOpenChange?.(false)
    }
  }, [availableModels.length]) // eslint-disable-line react-hooks/exhaustive-deps -- the callback's identity is not a reason to close the picker

  // #7730: the thinking-level <option> list, and which one is selected.
  //
  // Two things this has to get right, both learned from the model <select> two
  // blocks down (#5628): a native <select> whose `value` matches no <option>
  // silently renders the FIRST one, so a session running codex's `xhigh` would
  // have shown "Low" — a control lying about the state it is in. If the current
  // level is not in the offered list (a stale value mid-model-switch, or a
  // Claude `default` on a codex row), it is APPENDED rather than dropped, so
  // the control keeps naming what the session is actually at.
  //
  // The appended option is labelled through `formatThinkingLevelLabel`, the same
  // formatter `thinkingLevelOptions` uses, rather than by echoing the raw id.
  // This is the COMMON codex path, not an edge: a fresh codex session has
  // `get thinkingLevel === null`, so ws-history replays `level: thinkingLevel ||
  // 'default'` and the append branch runs with `default` — which would otherwise
  // render lowercase and raw here while the identical id renders as 'Auto' on
  // every Claude session.
  const thinkingLevelChoices = useMemo(() => {
    const options = thinkingLevels && thinkingLevels.length > 0 ? thinkingLevels : thinkingLevelOptions(null)
    const current = thinkingLevel && thinkingLevel.length > 0 ? thinkingLevel : options[0]!.id
    return options.some(o => o.id === current)
      ? { options, selected: current }
      : { options: [...options, { id: current, label: formatThinkingLevelLabel(current) }], selected: current }
  }, [thinkingLevels, thinkingLevel])

  // #7786: the "Model default" entry exists only where `default` is not already
  // a level of the roster (see `onThinkingLevelClear`).
  // Asked of the OFFERED roster, not of `thinkingLevelChoices`: that list also
  // carries an appended current level, and a fresh codex session's current level
  // is the placeholder `default` — which would hide the entry on exactly the
  // sessions that need it.
  const offersThinkingLevelClear = !!onThinkingLevelClear
    && !(thinkingLevels && thinkingLevels.length > 0 ? thinkingLevels : thinkingLevelOptions(null))
      .some(o => o.id === LEGACY_DEFAULT_THINKING_LEVEL)

  // #3888: hover tooltip on the active-model pill so users can see the full
  // model id and its context window without expanding the dropdown.
  // #9580: one structured description drives the label, the tooltip and the
  // pin badge, so they cannot disagree.
  const presentation = useMemo(
    () => describeActiveModel(availableModels, activeModel, defaultModelId, providerLabel),
    [availableModels, activeModel, defaultModelId, providerLabel],
  )
  const modelTitle = useMemo(
    () => buildActiveModelTooltip(availableModels, modelTooltipTarget ?? modelDisplayTarget(availableModels, activeModel, defaultModelId, providerLabel), presentation),
    [availableModels, modelTooltipTarget, activeModel, defaultModelId, providerLabel, presentation],
  )

  const activeLabel = presentation.label
  // A version pin earns a header badge only when there is something to do
  // about it (the roster has the family alias to unpin to); a dated snapshot
  // always does. Otherwise the tooltip alone says it.
  const unpinTo = presentation.unpinTo
  const pinned = isPinnedModel(presentation.pin) && (unpinTo || presentation.pin.kind === 'snapshot') ? presentation.pin : null
  const pinInfo = pinned ? describeModelPin(pinned) : null
  // The badge is a static marker, not a button: the header row is 28px tall,
  // so a control here could not present a 44px target, and a pill that
  // silently switches the model on click would surprise. Unpinning is a
  // labelled action at the top of the model picker instead.
  const pinTitle = pinInfo
    ? unpinTo
      ? `${pinInfo.explanation} To unpin, open the model picker and choose "Follow the latest".`
      : `${pinInfo.explanation} To follow the latest instead, choose a "Latest" model in the picker.`
    : ''

  // #8619 + #8618: the permission <option>s as rendered — label, title and
  // disabled state — computed once, so the roster sizers (SelectFit) measure
  // exactly the labels the control can DISPLAY: every selectable option, plus
  // the selected one even when it is disabled (App.tsx keeps `plan` while it is
  // unavailable). A disabled label the value can never show — "Auto (disabled
  // on this server)", "Plan (unavailable)" — must not widen the control; the
  // sizers govern the cell precisely so the select's own intrinsic width,
  // which counts disabled options, cannot. The config gate is a separate reason
  // from adapter support: only an otherwise-supported Auto gets the "disabled
  // on this server" suffix, so the two never read the same.
  //
  // #8222: an unsupported mode names the provider it is missing from ("Plan
  // (not available for Codex)"), worded by the same store-core function the
  // New Session modal uses; with no provider known the daemon's "(unavailable)"
  // stands. The full reason, for both causes, is `permissionNote` below.
  const providerName = providerLabel ? getProviderLabel(providerLabel) : null
  const permissionOptions = useMemo(() => availablePermissionModes.map(m => {
    const gated = m.id === 'auto' && m.supported !== false && autoPermissionModeAllowed === false
    return {
      id: m.id,
      label: m.supported === false
        ? unsupportedPermissionModeLabel(m.label, providerName)
        : gated ? `${m.label} (disabled on this server)` : m.label,
      title: gated
        ? 'Auto is disabled on this server: set allowAutoPermissionMode: true in the server config file on the dev machine, then restart the daemon.'
        : m.description,
      disabled: isPermissionModeDisabled(m, autoPermissionModeAllowed),
    }
  }), [availablePermissionModes, autoPermissionModeAllowed, providerName])

  // #8222: why a mode in the select cannot be picked, in words, the same
  // sentences the New Session modal shows under its select. Null when every
  // listed mode is available. It reaches the user as a visible note in the
  // overflow menu, and as a description (plus the select's title) inline,
  // where the header has no room for another line.
  const permissionNote = useMemo(() => {
    const auto = availablePermissionModes.find(m => m.id === 'auto')
    return derivePermissionModeNote({
      providerLabel: providerName,
      autoAdapterUnsupported: auto?.supported === false,
      autoGateOff: auto !== undefined && auto.supported !== false && autoPermissionModeAllowed === false,
      otherUnsupportedLabels: availablePermissionModes.filter(m => m.id !== 'auto' && m.supported === false).map(m => m.label),
    })
  }, [availablePermissionModes, autoPermissionModeAllowed, providerName])

  // #8629: inline, every control is rendered and a collapsed one is hidden in
  // place (its box stays, so its natural width stays measurable); in the menu,
  // only the collapsed ones render, each under a visible caption.
  const inMenu = placement === 'menu'
  const isCollapsed = (kind: CollapsibleHeaderKind) => collapsedKinds?.has(kind) ?? false
  const shows = (kind: CollapsibleHeaderKind) => (inMenu ? isCollapsed(kind) : true)
  const hidden = (kind: CollapsibleHeaderKind) => (!inMenu && isCollapsed(kind) ? HIDDEN_CONTROL_PROPS : undefined)
  const captionShed = (kind: CollapsibleHeaderKind) => !inMenu && !isCollapsed(kind) && (shedCaptionKinds?.has(kind) ?? false)
  // #9076: the two selects are named on screen by a real <label>, tied to the
  // select by id, so the caption reads as the control's name (not a button) and
  // a click on it focuses the select. Inline and in the menu are two instances,
  // each with its own ids.
  const permissionId = useId()
  const permissionNoteId = useId()
  const thinkingId = useId()
  const row = (kind: CollapsibleHeaderKind, caption: string | null, node: ReactNode, labelFor?: string) => (inMenu ? (
    <div className="header-overflow-control" data-control={kind}>
      {caption && (labelFor
        ? <label className="header-overflow-control-label" htmlFor={labelFor}>{caption}</label>
        : <span className="header-overflow-control-label" aria-hidden="true">{caption}</span>)}
      {node}
    </div>
  ) : node)

  // A legacy Codex driver cannot switch. A missing roster is different:
  // don't offer another provider's modes or claim this session is fixed.
  const currentModeLabel = availablePermissionModes.find(m => m.id === permissionMode)?.label ?? permissionMode
  const showModeStatus = providerLabel === 'codex' && (!showPermissionMode || availablePermissionModes.length === 0)
  const restriction = !showPermissionMode
    ? 'This Codex session does not support permission mode switching.'
    : 'The server has not sent permission modes for Codex.'

  const statusLabel = !showPermissionMode && currentModeLabel ? `${currentModeLabel} (fixed)` : 'Modes unavailable'

  return (
    <>
      {/* #9857: collapse follows DOM order. Keep the permission selector
          ahead of variable-width model labels and pin badges. */}
      {showModeStatus && shows('permission') && row('permission', 'Permission mode', (
        <span
          data-kind="permission"
          className="chat-settings-readonly-badge"
          role="status"
          title={restriction}
          aria-label={currentModeLabel ? `Permission mode: ${currentModeLabel}. ${restriction}` : restriction}
          {...hidden('permission')}
        >
          {inMenu ? restriction : statusLabel}
        </span>
      ))}
      {showPermissionMode && availablePermissionModes.length > 0 && shows('permission') && row('permission', 'Permission mode', (
        <>
        <SelectFit kind="permission" caption="Permissions" selectId={permissionId} fit={!inMenu} rootProps={hidden('permission')} captionShed={captionShed('permission')} labels={permissionOptions.filter(o => !o.disabled || o.id === permissionMode).map(o => o.label)} description={permissionNote ? { id: permissionNoteId, text: permissionNote } : undefined}>
          <select
            id={permissionId}
            data-kind="permission"
            aria-label={inMenu ? 'Permission mode' : 'Permissions'}
            value={permissionMode || ''}
            onChange={e => onPermissionModeChange(e.target.value)}
            aria-describedby={permissionNote ? permissionNoteId : undefined}
            // #4019: server-side PERMISSION_MODES carries a `description` for
            // every mode (including the Auto protected-path exception).
            // Surface the description for the currently-selected option as a
            // title so the user gets the same trade-off explanation mid-session
            // they get at creation time. Each <option> also carries its own
            // title — most browsers don't show option tooltips reliably, but
            // it's harmless and feeds AT-friendly machinery for those that do.
            title={(() => {
              const mode = availablePermissionModes.find(m => m.id === permissionMode)
              // #8222: "Now:" names the mode by the label its option shows, so
              // a selected mode the provider cannot honour reads the same in
              // both. In the menu the note is on screen under the select, so
              // the title does not repeat it there.
              const nowLabel = permissionOptions.find(o => o.id === permissionMode)?.label ?? permissionMode ?? 'unknown'
              return `Permission mode: what the agent may do without asking. Now: ${nowLabel}.${mode?.description ? ` ${mode.description}` : ''}${permissionNote && !inMenu ? ` ${permissionNote}` : ''}`
            })()}
          >
            {permissionOptions.map(o => (
              <option key={o.id} value={o.id} title={o.title} disabled={o.disabled}>{o.label}</option>
            ))}
          </select>
        </SelectFit>
        {/* In the menu there is room: the reason is a visible line under the
            select. Inline it is the description `SelectFit` carries. */}
        {/* The menu is as wide as its content, and a select there fills it. The
            selected label of a mode the provider cannot honour is the longest
            one the select ever shows, so it is sized for here, as the header
            row sizes it (`SelectFit`); no other selection needs this. */}
        {inMenu && permissionOptions.find(o => o.id === permissionMode)?.disabled && (
          <span className="header-overflow-control-sizer" aria-hidden="true">{permissionOptions.find(o => o.id === permissionMode)?.label}</span>
        )}
        {inMenu && permissionNote && (
          <div id={permissionNoteId} className="header-overflow-control-note" role="note" data-testid="permission-mode-note">{permissionNote}</div>
        )}
        </>
      ), permissionId)}

      {/* Model — #6220: a button that opens the modal picker. Reads
          "Default (<label>)" when the active model is the server default, else
          the active model's label. */}
      {availableModels.length > 0 && shows('model') && row('model', 'Model', (
        <button
          type="button"
          data-testid="chat-settings-trigger"
          data-kind="model"
          className="chat-settings-model-btn"
          onClick={() => setPickerOpen(true)}
          title={modelTitle}
          aria-label={modelTitle}
          aria-haspopup="dialog"
          {...hidden('model')}
        >
          {activeLabel}
        </button>
      ))}
      {/* #9580: pinning made explicit. Shown only for a pinned target (an alias
          that follows the latest needs no badge), with what the pin means in
          the tooltip. Unpinning is the picker's "Follow the latest" action. */}
      {availableModels.length > 0 && pinInfo && shows('model-pin') && row('model-pin', null, (
        <span
          data-testid="model-pin-badge"
          data-kind="model-pin"
          data-pin-kind={pinned!.kind}
          className="chat-settings-pin chat-settings-pin--static"
          title={pinTitle}
          aria-label={pinTitle}
          role="note"
          {...hidden('model-pin')}
        >
          {pinInfo.badge}
        </span>
      ))}
      {/* #8629: the modal belongs to the inline instance only (see `pickerOpen`),
          and is mounted whether or not the button that opens it is collapsed. */}
      {availableModels.length > 0 && !inMenu && (
        <ModelPickerModal
          open={pickerOpen}
          onClose={() => setPickerOpen(false)}
          availableModels={availableModels}
          activeModel={activeModel}
          defaultModelId={defaultModelId}
          providerLabel={providerLabel}
          rejectedModelIds={rejectedModelIds}
          grouping={modelPickerGrouping(providerLabel)}
          onSelect={onModelChange}
        />
      )}

      {/* #4464: read-only badge for providers without modelSwitch (claude TUI).
          Renders ONLY when the picker is hidden (availableModels empty) AND a
          read-only label was explicitly passed — never on the transient
          "models not yet broadcast" window where readOnlyModel stays null. */}
      {availableModels.length === 0 && readOnlyModel !== null && shows('model-readonly') && row('model-readonly', null, (
        <span
          data-testid="active-model-badge"
          data-kind="model-readonly"
          className="chat-settings-readonly-badge"
          title={modelTitle}
          aria-label={modelTitle}
          role="status"
          {...hidden('model-readonly')}
        >
          {readOnlyModel || 'Provider default'}
        </span>
      ))}

      {/* #6901: read-only Codex sandbox badge. Codex applies the sandbox once at
          thread start, so it can't be switched mid-session — a change needs a new
          session (docs/design/codex-permission-model.md §5). Present only for
          codex sessions (session_list carries `codexSandbox` for no other
          provider). Label/description single-sourced from CODEX_SANDBOX_MODE_META. */}
      {codexSandbox && shows('codex-sandbox') && (() => {
        const meta = CODEX_SANDBOX_MODE_META.find(m => m.id === codexSandbox)
        const title = `Codex sandbox: ${meta?.label ?? codexSandbox}. ${meta?.description ?? ''} Changing the sandbox requires a new session — Codex applies it at thread start.`
        return row('codex-sandbox', null, (
          <span
            data-testid="codex-sandbox-badge"
            data-kind="codex-sandbox"
            className="chat-settings-readonly-badge"
            title={title.trim()}
            aria-label={title.trim()}
            role="status"
            {...hidden('codex-sandbox')}
          >
            {`Sandbox: ${meta?.label ?? codexSandbox}`}
          </span>
        ))
      })()}

      {/* Thinking Level */}
      {showThinkingLevel && shows('thinking') && row('thinking', 'Thinking level', (
        <SelectFit kind="thinking" caption="Thinking" selectId={thinkingId} fit={!inMenu} rootProps={hidden('thinking')} captionShed={captionShed('thinking')} labels={[...thinkingLevelChoices.options.map(o => o.label), ...(offersThinkingLevelClear ? ['Model default'] : [])]}>
          <select
            id={thinkingId}
            data-kind="thinking"
            aria-label="Thinking level"
            // #9580: say what the control is, not only its value.
            title={`Thinking level: how much reasoning effort the model spends each turn. Now: ${thinkingLevelChoices.options.find(o => o.id === thinkingLevelChoices.selected)?.label ?? thinkingLevelChoices.selected}.${thinkingLevelChoices.selected === LEGACY_DEFAULT_THINKING_LEVEL ? ' Auto lets the model decide.' : ''}`}
            value={thinkingLevelChoices.selected}
            onChange={e => {
              // '' is the clear entry's value; it cannot collide with a level
              // (`isWellFormedThinkingLevel` refuses the empty string). The
              // select stays controlled, so it snaps back to the real current
              // level until the server's thinking_level_changed lands.
              if (e.target.value === THINKING_LEVEL_CLEAR_VALUE) onThinkingLevelClear?.()
              else onThinkingLevelChange(e.target.value)
            }}
          >
            {thinkingLevelChoices.options.map(({ id, label }) => (
              <option key={id} value={id}>{label}</option>
            ))}
            {offersThinkingLevelClear && (
              <option value={THINKING_LEVEL_CLEAR_VALUE}>Model default</option>
            )}
          </select>
        </SelectFit>
      ), thinkingId)}

      {/* #8700: what the provider REPORTS it applied, beside what was asked for.
          Gated on the capability as well as the picker, so a provider that
          makes no such report never shows an "unknown" it could not resolve. */}
      {showThinkingLevel && thinkingLevelEffective === true && shows('thinking-effective') && row('thinking-effective', null, (
        <EffectiveThinkingLevel requested={thinkingLevel} effective={effectiveThinkingLevel} rootProps={hidden('thinking-effective')} />
      ))}
    </>
  )
}

/**
 * #8700: read-only readout of the thinking level the provider applied.
 *
 * Three states, none of them silent:
 *   - known and matching (or the operator left it on Auto) → "Effective: Medium"
 *   - not reported (`null` / `undefined`) → "Effective: unknown", with a title
 *     saying when the report arrives
 *   - known but different from an EXPLICIT request → the same text in the
 *     warning colour (`data-mismatch`), with a title naming both sides
 *
 * `default` (Auto) asks for no particular level, so any applied level satisfies
 * it and is not a mismatch. Colour alone is not the signal: the title and
 * aria-label carry the same words, and `data-mismatch` is the test hook.
 */
function EffectiveThinkingLevel({ requested, effective, rootProps }: { requested: string | null; effective: string | null | undefined; rootProps?: HiddenControlProps }) {
  const known = typeof effective === 'string' && effective.length > 0
  const asked = requested && requested.length > 0 ? requested : LEGACY_DEFAULT_THINKING_LEVEL
  const mismatch = isThinkingLevelMismatch(requested, effective)
  const text = known ? `Effective: ${formatThinkingLevelLabel(effective)}` : 'Effective: unknown'
  const title = !known
    ? 'Effective level unknown: Claude Code reports the applied effort once a turn starts.'
    : mismatch
      ? `Requested ${formatThinkingLevelLabel(asked)}; Claude Code applied ${formatThinkingLevelLabel(effective)}.`
      : `Claude Code applied ${formatThinkingLevelLabel(effective)}.`
  return (
    <span
      data-testid="effective-thinking-level"
      data-kind="thinking-effective"
      data-mismatch={mismatch ? 'true' : 'false'}
      className={`chat-settings-effective${mismatch ? ' chat-settings-effective--mismatch' : ''}`}
      title={title}
      aria-label={`${text}. ${title}`}
      role="status"
      {...rootProps}
    >
      {text}
    </span>
  )
}

/**
 * #8618: size a native header <select> to the widest label it can show.
 *
 * A native <select> with `width: auto` does not grow to its label in WebKit
 * (#5197): it collapses to its `min-width` and cuts the text mid-glyph, which
 * is how `xhigh` rendered as "Xhi" on a codex session once five controls
 * squeezed the center column. Every earlier fix (#3705, #3720, #5181, #5197,
 * #4464) tuned a fixed per-kind floor, and each floor was right only for the
 * roster that existed when it was written — #7730 made the thinking roster the
 * binary's own, and a hardcoded width beside a growing roster is the class
 * docs/false-safety-guards.md records.
 *
 * So the width comes from the roster instead: every label the control can
 * display is rendered once as an invisible sizer in the same grid cell as the
 * <select>, with the select's chrome (padding, border, room for the native
 * arrow), and the select — `width: 0; min-width: 100%`, so its own intrinsic
 * width contributes nothing — is stretched to the cell. The cell is as wide as
 * the widest of those labels actually renders in the select's font — no
 * character count, no per-kind constant — and the wrapper does not shrink,
 * because a select narrower than its label is the bug. The sizers are
 * `aria-hidden`, `visibility: hidden` and zero-height, so they are neither
 * read, clickable, nor a change to the row's height.
 *
 * The sizers govern, rather than the select's intrinsic width, for two
 * reasons. A native select's intrinsic width spans its widest option, disabled
 * ones included, and the default configuration (no `allowAutoPermissionMode`)
 * renders "Auto (disabled on this server)" and "Plan (unavailable)" — labels
 * the value never shows — which would hold the control near 220px and
 * non-shrinking. And it makes the mechanism provable in Chromium, the engine
 * `scripts/header-layout.test.mjs` runs: without the sizers the select
 * collapses and the test reports the clipped label, instead of the sizers
 * mattering only on WebKit (the Tauri shell, where #5197 observed a
 * `width: auto` select collapsing to its floor).
 */
function SelectFit({ kind, caption, selectId, labels, children, fit = true, rootProps, captionShed = false, description }: { kind: 'permission' | 'thinking'; caption?: string; selectId: string; labels: string[]; children: ReactNode; fit?: boolean; rootProps?: HiddenControlProps; captionShed?: boolean; description?: { id: string; text: string } }) {
  // #8629: in the overflow menu the select fills its row; there is no column
  // to size a cell against, so it renders bare (the menu row has its own caption).
  if (!fit) return <>{children}</>
  // #9580: a visible caption ("Permissions", "Thinking") so the header does not
  // show two bare values. It sits beside the sized cell, inside the measured
  // root, so the collapse logic counts its width; the select keeps its
  // aria-label, which names the control; the caption is the real <label> for it
  // (#9076), so a click on it focuses the select. The caption and the select are
  // one unit: both render here or neither does.
  return (
    <span className="header-select-fit" data-kind={kind} data-testid={`header-select-fit-${kind}`} data-caption-shed={captionShed ? 'true' : undefined} {...rootProps}>
      {caption && <label className="header-control-caption" htmlFor={selectId}>{caption}</label>}
      <span className="header-select-fit-cell">
        {labels.map((label, i) => (
          <span key={`${i}:${label}`} className="header-select-fit-sizer" aria-hidden="true">{label}</span>
        ))}
        {children}
      </span>
      {/* #8222: the select's description, for a screen reader. Out of the flow
          (`sr-only`), so the header gains no width and no row. */}
      {description && <span id={description.id} className="sr-only">{description.text}</span>}
    </span>
  )
}
