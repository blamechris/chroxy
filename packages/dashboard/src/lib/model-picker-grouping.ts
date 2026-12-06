/**
 * #9580 — per-provider picker grouping: the ONE place a provider says how its
 * model catalog is grouped and what goes under "More".
 *
 * The algorithm lives in store-core (`groupModelsForPicker`). By default every
 * row lands in one group named for the session's provider, recommended rows
 * first and older / pinned / retained rows folded under "More". A provider whose
 * catalog is large enough to need sub-groups registers an entry here. For
 * example, OpenRouter (#9579) can group its `vendor/model` ids by vendor:
 *
 *   'openrouter': { groupOf: groupByIdPrefix }
 *
 * A row the `groupOf` leaves unplaced (returns null) stays in the provider's
 * own group, so a mixed catalog never loses a row.
 */
import { groupByIdPrefix } from '@chroxy/store-core'
import type { GroupModelsOptions, ModelChoice } from '@chroxy/store-core'

export type ModelPickerGrouping = Pick<GroupModelsOptions<ModelChoice>, 'groupOf' | 'isSecondary'>

const NONE: ModelPickerGrouping = Object.freeze({})

const GROUPINGS: Readonly<Record<string, ModelPickerGrouping>> = Object.freeze({
  // #9579: OpenRouter ids are `vendor/model`, hundreds of them; group by vendor.
  'openrouter': Object.freeze({ groupOf: groupByIdPrefix }),
})

/** Grouping for a provider id; the default (one group, default "More" rule) when unregistered. */
export function modelPickerGrouping(provider: string | null | undefined): ModelPickerGrouping {
  if (!provider) return NONE
  return Object.prototype.hasOwnProperty.call(GROUPINGS, provider) ? GROUPINGS[provider]! : NONE
}
