/** Model presentation for one provider's roster. Never changes selection IDs. */
import type { ModelInfo } from './types'
import { isClaudeBackedProvider } from './context-window'

/**
 * True for a row the server keeps only because a live session still uses it,
 * after the provider stopped offering it (#9013). Only the boolean `false`
 * counts; an absent marker means offered.
 */
export function isRetainedModel(model: ModelInfo | null | undefined): boolean {
  return model?.offered === false
}

/**
 * The rows a NEW session may be given: every row except a retained one (#9013).
 * A retained row stays visible and selectable for the session that uses it, but
 * a new session must not be started on a model the provider no longer offers.
 */
export function modelsForNewSession<T extends ModelInfo>(models: readonly T[]): T[] {
  return models.filter(m => !isRetainedModel(m))
}

/** Exact IDs win over full-ID aliases. Display fallback must never select a row. */
export function findModelEntry(models: readonly ModelInfo[], model: string | null | undefined): ModelInfo | undefined {
  if (!model) return undefined
  return models.find(m => m.id === model) ?? models.find(m => m.fullId === model)
}

/** Current model is independent of the Claude new-session recommendation.
 * Named non-Claude providers retain their producer-default fallback.
 */
export function resolveCurrentModel(model: string | null | undefined, defaultModelId?: string | null, provider?: string | null): string | null {
  return model || (isClaudeBackedProvider(provider) ? null : defaultModelId) || null
}

/** Effective target for labels/tooltips only; never writes a model selection. */
export function modelDisplayTarget(models: readonly ModelInfo[], model: string | null | undefined, defaultModelId?: string | null, provider?: string | null): string | null {
  const selected = resolveCurrentModel(model, defaultModelId, provider)
  if (!selected) return null
  const entry = findModelEntry(models, selected)
  return entry?.fullId || entry?.id || selected
}

function baseLabel(model: ModelInfo): string {
  const unresolved = (model.fullId || model.id) === 'default'
    && (!model.label || /^(?:default(?:\s*\(default\))?|recommended)$/i.test(model.label))
  return unresolved ? 'Provider default' : model.label || model.id
}

/** Collapse identical provider targets, retaining the first accepted selection ID.
 * Aliases such as haiku, claude-haiku-4-5 and dated pins are distinct targets.
 */
export function modelChoices(models: readonly ModelInfo[]): ModelInfo[] {
  const targets = new Set<string>()
  const unique = models.filter(m => {
    const target = m.fullId || m.id
    if (targets.has(target)) return false
    targets.add(target)
    return true
  })
  const choices = unique.map(m => {
    const label = baseLabel(m)
    if (unique.filter(other => baseLabel(other) === label).length < 2) return { ...m, label }
    const target = m.fullId || m.id
    const date = target.match(/-(\d{8})(\[1m\])?$/)?.[1]
    const version = target.match(/^(?:claude-)?[a-z]+-(\d+)-(\d+)(?:-\d{8})?(?:\[1m\])?$/)
    const descriptor = date ? `pinned ${date}${target.endsWith('[1m]') ? ', 1M' : ''}`
      : version ? `pinned ${version[1]}.${version[2]}${target.endsWith('[1m]') ? ', 1M' : ''}`
        : /^(?:claude-)?(?:haiku|sonnet|opus|fable)(?:\[1m\])?$/.test(target)
          ? `provider alias${target.endsWith('[1m]') ? ', 1M' : ''}` : target
    const candidate = `${label} (${descriptor})`
    // Different provider aliases/custom targets may still share a descriptor.
    const ambiguous = unique.some(other => other !== m && baseLabel(other) === label
      && (other.fullId || other.id).replace(/^claude-/, '') === target.replace(/^claude-/, ''))
    return { ...m, label: ambiguous ? `${label} (${target})` : candidate }
  })
  // Replace the short descriptor using the original row, not its augmented label.
  const disambiguated = choices.map((m, index) => choices.filter(other => other.label === m.label).length > 1
    ? { ...m, label: `${baseLabel(unique[index]!)} (${m.fullId || m.id})` } : m)
  // An authored label can match a newly simplified label. Reserve each result
  // so further fallbacks cannot silently introduce another collision.
  const labels = new Set<string>()
  return disambiguated.map((m, index) => {
    const targetLabel = `${baseLabel(unique[index]!)} (${m.fullId || m.id})`
    let label = labels.has(m.label) ? targetLabel : m.label
    let suffix = 2
    while (labels.has(label)) label = `${targetLabel} (${suffix++})`
    labels.add(label)
    return label === m.label ? m : { ...m, label }
  })
}

// ---------------------------------------------------------------------------
// #9580 — structured presentation: one plain label, with pinning as data.
//
// The header used to read `Default (Sonnet 5.5 (pinned 5.5))`: three ideas
// (server default, model, pin) folded into one string with nested parentheses,
// repeated on three surfaces. The label is now just the model's name; whether
// it is the default and whether it is pinned are separate fields a surface
// renders as a marker or badge with an explanation.
// ---------------------------------------------------------------------------

/**
 * How a Claude target tracks releases.
 *   - `alias`    — `sonnet`, `claude-opus`: follows the newest release of the family.
 *   - `version`  — `claude-sonnet-5-5`: stays on that version when the alias moves.
 *   - `snapshot` — `claude-haiku-4-5-20251001`: one dated build; never changes.
 */
export type ModelPinKind = 'alias' | 'version' | 'snapshot'

export interface ModelPin {
  kind: ModelPinKind
  /** The provider target the row resolves to, e.g. `claude-sonnet-5-5`. */
  target: string
  /** Lower-case family name, e.g. `sonnet`. */
  family: string
  /** `5.5` for a version or snapshot target that names one. */
  version?: string
  /** `20251001` for a snapshot target. */
  date?: string
  /** The `[1m]` long-context variant. */
  oneM: boolean
}

const CLAUDE_TARGET = /^(?:claude-)?(haiku|sonnet|opus|fable)(?:-(\d+)(?:-(\d{1,2}))?)?(?:-(\d{8}))?(\[1m\])?$/

/**
 * Pin semantics of a target, from the Claude naming grammar only. Anything that
 * is not a Claude family target (codex, Ollama, an OpenRouter `vendor/model`
 * id) has no pin concept and returns null, so no other provider ever shows a
 * pin badge it cannot honour.
 */
export function modelPin(target: string | null | undefined): ModelPin | null {
  if (!target) return null
  const m = target.match(CLAUDE_TARGET)
  if (!m) return null
  const [, family, major, minor, date, oneM] = m
  const version = major ? (minor ? `${major}.${minor}` : major) : undefined
  const kind: ModelPinKind = date ? 'snapshot' : version ? 'version' : 'alias'
  const pin: ModelPin = { kind, target, family: family!, oneM: !!oneM }
  if (version) pin.version = version
  if (date) pin.date = date
  return pin
}

function familyName(family: string): string {
  return family[0]!.toUpperCase() + family.slice(1)
}

function formatPinDate(date: string): string {
  return `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}`
}

/** True for a target that will NOT move when the family alias moves. */
export function isPinnedModel(pin: ModelPin | null | undefined): pin is ModelPin {
  return pin != null && pin.kind !== 'alias'
}

/**
 * Short badge text and a sentence that says what the pin means. Shared by the
 * dashboard header, the picker and the mobile app so the explanation is
 * written once.
 */
export function describeModelPin(pin: ModelPin): { badge: string; explanation: string } {
  const Family = familyName(pin.family)
  switch (pin.kind) {
    case 'alias':
      return {
        badge: 'Latest',
        explanation: `Follows the ${pin.family} alias: moves to the newest ${Family} when a new one is released.`,
      }
    case 'version':
      return {
        badge: 'Pinned',
        explanation: `Pinned to ${pin.target}: stays on ${Family} ${pin.version} when the ${pin.family} alias moves to a newer release.`,
      }
    case 'snapshot':
      return {
        badge: 'Snapshot',
        explanation: `Pinned to the ${formatPinDate(pin.date!)} snapshot ${pin.target}: this exact build never changes.`,
      }
  }
}

/**
 * Whether a row's pin badge is worth showing (#9580). A dated snapshot always
 * is. A version pin or an alias is only where it is the DIFFERENCE between two
 * rows of the same name (`Sonnet 5.5 · Latest` beside `Sonnet 5.5 · Pinned`);
 * alone, "Pinned" on every versioned row is noise the user should not have to
 * think about.
 */
export function showsPinBadge(choice: ModelChoice, all: readonly ModelChoice[]): boolean {
  if (!choice.pin) return false
  if (choice.pin.kind === 'snapshot') return true
  return all.some(o => o !== choice && o.plainLabel === choice.plainLabel)
}

/** A picker row: the selectable model plus its presentation. */
export type ModelChoice = ModelInfo & {
  /**
   * The label without a pin parenthetical (`Sonnet 5.5`, not
   * `Sonnet 5.5 (pinned 5.5)`). Rows that share it are told apart by `pin`.
   * A label disambiguated by its full target (#8595) keeps that target here.
   */
  plainLabel: string
  pin: ModelPin | null
}

/**
 * `modelChoices` with presentation fields. `label` keeps the fully
 * disambiguated text (for text-only lists); `plainLabel` + `pin` are for
 * surfaces that render the pin as a badge.
 */
export function presentModelChoices(models: readonly ModelInfo[]): ModelChoice[] {
  const originals = new Map<string, ModelInfo>()
  for (const m of models) if (!originals.has(m.fullId || m.id)) originals.set(m.fullId || m.id, m)
  return modelChoices(models).map(m => {
    const pin = modelPin(m.fullId || m.id)
    // modelChoices keeps the FIRST row per target; its authored label is the base.
    const base = baseLabel(originals.get(m.fullId || m.id) ?? m)
    // Strip only a descriptor this module added: `<base> (pinned …)` or
    // `<base> (provider alias…)`. Authored text and #8595 target fallbacks stay.
    const added = m.label.startsWith(`${base} (`)
      && /^\((?:pinned [^)]+|provider alias(?:, 1M)?)\)$/.test(m.label.slice(base.length + 1))
    const plain = added ? base : m.label
    const plainLabel = added && pin?.oneM && !/1M/i.test(plain) ? `${plain} (1M)` : plain
    return { ...m, plainLabel, pin }
  })
}

export interface ActiveModelPresentation {
  /** The model's name once, e.g. `Sonnet 5.5`. `Provider default` when unknown. */
  label: string
  /** The provider target, for tooltips. Never a selection ID to write back. */
  target: string | null
  /** The active model is the server's default for new sessions. */
  isDefault: boolean
  pin: ModelPin | null
  /**
   * For a pinned target: the roster row that follows the same family's alias
   * (same 1M variant), i.e. what "unpin" switches to. Null when the roster has
   * no such row, so a surface never offers an unpin it cannot perform.
   */
  unpinTo: ModelInfo | null
}

/** The alias row a pinned target can be switched to, or null. */
export function unpinnedAlternative(models: readonly ModelInfo[], pin: ModelPin | null): ModelInfo | null {
  if (!isPinnedModel(pin)) return null
  return models.find(m => {
    const other = modelPin(m.fullId || m.id)
    return other?.kind === 'alias' && other.family === pin.family && other.oneM === pin.oneM
      && !isRetainedModel(m)
  }) ?? null
}

function titleCaseFamily(id: string): string {
  return id.slice(7).split('-').map((part, i) => i === 0 ? part[0]!.toUpperCase() + part.slice(1) : part).join(' ').replace(/(\d+) (\d+)$/, '$1.$2')
}

/**
 * Everything a header needs to say what a session runs (#9580). The family
 * fallback for an absent dated ID is display-only, Claude-only and date-only:
 * it cannot confuse a pinned version, a 1M target or a provider.
 */
export function describeActiveModel(
  models: readonly ModelInfo[],
  model: string | null | undefined,
  defaultModelId?: string | null,
  provider?: string | null,
): ActiveModelPresentation {
  const neutral: ActiveModelPresentation = { label: 'Provider default', target: null, isDefault: false, pin: null, unpinTo: null }
  const selected = resolveCurrentModel(model, defaultModelId, provider)
  if (!selected) return neutral
  const entry = findModelEntry(models, selected)
  if (entry) {
    const target = entry.fullId || entry.id
    const choice = presentModelChoices(models).find(m => (m.fullId || m.id) === target)
    const label = choice?.plainLabel ?? baseLabel(entry)
    const defaultEntry = findModelEntry(models, defaultModelId)
    const isDefault = defaultEntry != null && (defaultEntry.fullId || defaultEntry.id) === target
      && label !== 'Provider default'
    const pin = modelPin(target)
    return { label, target, isDefault, pin, unpinTo: unpinnedAlternative(models, pin) }
  }
  if (selected === 'default') return { ...neutral, target: 'default' }
  if (isClaudeBackedProvider(provider)) {
    const dated = selected.match(/^(claude-(?:haiku|sonnet|opus|fable)-\d+(?:-\d+)?)-(\d{8})(\[1m\])?$/)
    if (dated) {
      const familyId = `${dated[1]}${dated[3] ?? ''}`
      const family = models.find(m => m.fullId === familyId)
      const label = family ? baseLabel(family) : titleCaseFamily(dated[1]!)
      const pin = modelPin(selected)
      return {
        label: dated[3] && !/1M/i.test(label) ? `${label} (1M)` : label,
        target: selected,
        isDefault: false,
        pin,
        unpinTo: unpinnedAlternative(models, pin),
      }
    }
  }
  return { ...neutral, label: selected, target: selected }
}

/**
 * Shared header/status label: the model's name, once (#9580). Default and pin
 * state are NOT folded in; read them from `describeActiveModel`.
 */
export function formatActiveModelLabel(
  models: readonly ModelInfo[],
  model: string | null | undefined,
  defaultModelId?: string | null,
  provider?: string | null,
): string {
  return describeActiveModel(models, model, defaultModelId, provider).label
}

// ---------------------------------------------------------------------------
// #9580 — picker grouping. Generic on purpose: the default is one group for
// the session's provider, and a provider with a large catalog (OpenRouter,
// #9579) supplies its own `groupOf` / `isSecondary` without touching this.
// ---------------------------------------------------------------------------

export interface ModelGroupKey {
  id: string
  label: string
}

export interface ModelPickerGroup<T extends ModelChoice = ModelChoice> {
  id: string
  label: string
  /** Recommended first: the default, then the active model, then roster order. */
  primary: T[]
  /** Older, snapshot-pinned, redundant-pinned and retained rows ("More"). */
  more: T[]
}

export interface GroupModelsOptions<T extends ModelChoice = ModelChoice> {
  /** Target of the active model; never demoted to "More". */
  activeTarget?: string | null
  /** Target of the server default; listed first and never demoted. */
  defaultTarget?: string | null
  /** Group for rows `groupOf` does not place (and for every row by default). */
  fallbackGroup?: ModelGroupKey
  /** Which group a row belongs to. Groups render in first-seen order. */
  groupOf?: (model: T) => ModelGroupKey | null | undefined
  /** Whether a row belongs under "More". Defaults to `isSecondaryModelChoice`. */
  isSecondary?: (model: T, all: readonly T[]) => boolean
}

function versionNumber(v: string | undefined): number[] {
  return (v ?? '').split('.').map(n => Number(n) || 0)
}

function newerVersion(a: string | undefined, b: string | undefined): boolean {
  const x = versionNumber(a)
  const y = versionNumber(b)
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0)
  }
  return false
}

/**
 * Default "More" rule. A row is secondary when it is:
 *   - retained (#9013: the provider no longer offers it);
 *   - a dated snapshot;
 *   - a version pin whose family also has an alias row (the alias is the
 *     recommended way to run that family);
 *   - an older version of a family with a newer version in the roster.
 * Rows outside the Claude grammar have no pin, so for every other provider
 * only retained rows move: nothing is hidden on a guess.
 */
export function isSecondaryModelChoice(model: ModelChoice, all: readonly ModelChoice[]): boolean {
  if (isRetainedModel(model)) return true
  const pin = model.pin
  if (!pin || pin.kind === 'alias') return false
  if (pin.kind === 'snapshot') return true
  return all.some(other => {
    const o = other.pin
    if (!o || o === pin || o.family !== pin.family || o.oneM !== pin.oneM || isRetainedModel(other)) return false
    return o.kind === 'alias' || (o.kind === 'version' && newerVersion(o.version, pin.version))
  })
}

/** Group by the text before the first `/` (`anthropic/claude-…` → `anthropic`). */
export function groupByIdPrefix(model: ModelInfo): ModelGroupKey | null {
  const id = model.fullId || model.id
  const slash = id.indexOf('/')
  if (slash <= 0) return null
  const prefix = id.slice(0, slash)
  return { id: prefix, label: prefix }
}

export function groupModelsForPicker<T extends ModelChoice>(
  choices: readonly T[],
  options: GroupModelsOptions<T> = {},
): ModelPickerGroup<T>[] {
  const fallback = options.fallbackGroup ?? { id: 'models', label: 'Models' }
  const isSecondary = options.isSecondary ?? isSecondaryModelChoice
  const target = (m: T) => m.fullId || m.id
  const groups = new Map<string, ModelPickerGroup<T>>()
  for (const m of choices) {
    const key = options.groupOf?.(m) ?? fallback
    let group = groups.get(key.id)
    if (!group) {
      group = { id: key.id, label: key.label, primary: [], more: [] }
      groups.set(key.id, group)
    }
    const promoted = target(m) === options.activeTarget || target(m) === options.defaultTarget
    if (!promoted && isSecondary(m, choices)) group.more.push(m)
    else group.primary.push(m)
  }
  const rank = (m: T) => target(m) === options.defaultTarget ? 0 : target(m) === options.activeTarget ? 1 : 2
  for (const group of groups.values()) {
    // Array.prototype.sort is stable, so equal ranks keep roster order.
    group.primary.sort((a, b) => rank(a) - rank(b))
  }
  return [...groups.values()]
}

/** Case-insensitive match on label, id, full target and group label. */
export function modelMatchesQuery(model: ModelChoice, query: string, groupLabel?: string): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  return [model.label, model.plainLabel, model.id, model.fullId, groupLabel]
    .some(s => typeof s === 'string' && s.toLowerCase().includes(q))
}
