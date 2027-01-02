/** The server latches input loss on the session, including across reconnects. */
export interface StdinDisabledBannerProps {
  visible: boolean
  sessionId: string | null
  onRestart: (sessionId: string) => void
  worktree?: boolean
  docker?: boolean
  unavailable?: string
  pending?: boolean
  feedback?: string
}

export function StdinDisabledBanner({
  visible,
  sessionId,
  onRestart,
  worktree,
  docker,
  unavailable,
  pending,
  feedback,
}: StdinDisabledBannerProps) {
  if (!visible || !sessionId) return null

  return (
    // role="status" pairs with aria-live="polite" per the dashboard's
    // ARIA convention (see Toast.tsx — `role="alert"` is paired with
    // `aria-live="assertive"`). The disabled state is a recovery hint,
    // not an emergency interruption, so polite is the correct urgency.
    <div
      className="stdin-disabled-banner"
      data-testid="stdin-disabled-banner"
      role="status"
      aria-live="polite"
      aria-atomic="false"
    >
      <span className="stdin-disabled-banner-icon" aria-hidden="true">
        !
      </span>
      <span className="stdin-disabled-banner-message">
        This session can no longer receive messages. It stays open.{' '}
        {worktree && 'Unsaved changes stay in this working folder. '}
        {unavailable || (worktree
          ? 'The new session will use a fresh working folder.'
          : 'Both sessions will share a folder. The original may still be changing the same files.')}
        {!unavailable && (docker
          ? ' This requests a new Docker container with default settings. Use New Session to choose an environment.'
          : ' Environment settings are not copied.')}
        {feedback && <strong> {feedback}</strong>}
      </span>
      <button
        className="btn-retry"
        data-testid="stdin-disabled-restart-button"
        onClick={() => { if (!pending) onRestart(sessionId) }}
        disabled={!!unavailable}
        aria-disabled={pending || undefined}
        type="button"
      >
        Start new session
      </button>
    </div>
  )
}
