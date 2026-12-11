/**
 * DisabledReason — the visible "why is this control greyed out" line (#8222).
 *
 * A `title` on a disabled control shows in few browsers and never on touch, so
 * the reason is text in the page, tied to the control with `aria-describedby`
 * (the #8213 worktree-hint pattern). It renders NOTHING when there is no reason,
 * so a control never points at an element that is not there: pair it with
 * `describedBy(id, reason)`, which yields the id only while the reason renders.
 *
 * The wording comes from `@chroxy/store-core` (shared with the mobile app);
 * this component only renders it, as plain text.
 */

export type DisabledReasonTone = 'muted' | 'warn'
export type DisabledReasonRole = 'note' | 'status'

interface DisabledReasonProps {
  /** The id the control's `aria-describedby` points at. */
  id: string
  /** The reason, or null/empty when the control is enabled. */
  reason: string | null | undefined
  /** `muted` (default) is helper-text colour; `warn` is the disconnect orange. */
  tone?: DisabledReasonTone
  /** `note` (default) for static text; `status` for text that changes live. */
  role?: DisabledReasonRole
  testId?: string
}

export function DisabledReason({ id, reason, tone = 'muted', role = 'note', testId }: DisabledReasonProps) {
  if (!reason) return null
  return (
    <div
      id={id}
      className={`disabled-reason disabled-reason--${tone}`}
      role={role}
      data-testid={testId}
    >
      {reason}
    </div>
  )
}

/** The id for `aria-describedby`, only while the reason is actually rendered. */
export function describedBy(id: string, reason: string | null | undefined): string | undefined {
  return reason ? id : undefined
}

/**
 * Join several `aria-describedby` ids, dropping the absent ones. Use it to keep
 * a control's existing description while adding a reason.
 */
export function joinDescribedBy(...ids: Array<string | null | undefined | false>): string | undefined {
  const present = ids.filter((id): id is string => typeof id === 'string' && id.length > 0)
  return present.length > 0 ? present.join(' ') : undefined
}
