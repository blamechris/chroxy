/**
 * FollowToggle (#7314) — the IDE navigator's Follow control.
 *
 * Three states, each told apart by its TEXT (never by colour alone):
 *   off      "Follow"                  press to start following the agent
 *   on       "Following"               press to stop
 *   paused   "Follow paused — Resume"  manual navigation paused it; press to
 *                                      follow again from the next tool call
 */
export type FollowToggleState = 'off' | 'on' | 'paused'

interface FollowToggleProps {
  state: FollowToggleState
  onToggle: () => void
}

const LABEL: Record<FollowToggleState, string> = {
  off: 'Follow',
  on: 'Following',
  paused: 'Follow paused — Resume',
}

const HINT: Record<FollowToggleState, string> = {
  off: 'Follow the agent: open each file it touches in the viewer',
  on: 'Following the agent. Press to stop.',
  paused: 'You navigated yourself, so Follow is paused. Press to follow again from the next tool call.',
}

export function FollowToggle({ state, onToggle }: FollowToggleProps) {
  return (
    <button
      type="button"
      className={`follow-toggle follow-toggle--${state}`}
      data-testid="follow-toggle"
      data-follow-state={state}
      aria-pressed={state === 'on' ? true : state === 'paused' ? 'mixed' : false}
      title={HINT[state]}
      onClick={onToggle}
    >
      <span className="follow-toggle-icon" aria-hidden="true">{state === 'paused' ? '⏸' : '◎'}</span>
      <span className="follow-toggle-label">{LABEL[state]}</span>
    </button>
  )
}
