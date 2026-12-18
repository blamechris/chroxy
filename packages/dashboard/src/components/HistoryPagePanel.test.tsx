/**
 * #9795 — the read-only saved-transcript viewer says in words that a follow-up a Stop
 * discarded was never sent.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { render, cleanup } from '@testing-library/react'
import { HistoryPagePanel } from './HistoryPagePanel'
import type { HistoryPageView } from '../store/types'

afterEach(cleanup)

const view = (entries: Array<Record<string, unknown>>): HistoryPageView =>
  ({ entries, total: entries.length, loading: false, error: null } as unknown as HistoryPageView)

const renderPanel = (entries: Array<Record<string, unknown>>) =>
  render(
    <HistoryPagePanel
      view={view(entries)} connected onRequest={() => {}} panelId="p" testIdPrefix="t" idKey="k"
      refusedText="refused" notFoundText="missing" notFoundCode="not_found"
    />,
  )

describe('HistoryPagePanel (#9795)', () => {
  it('labels a user entry the daemon marked not sent as "You (not sent)"; an ordinary one stays "You"', () => {
    const { container } = renderPanel([
      { type: 'message', messageType: 'user_input', content: 'sent one' },
      { type: 'message', messageType: 'user_input', content: 'discarded one', notSentReason: 'interrupted' },
      { type: 'message', messageType: 'user_input', content: 'odd one', notSentReason: 'unknown' },
    ])
    const roles = Array.from(container.querySelectorAll('.fr-hist-role')).map((n) => n.textContent)
    expect(roles).toEqual(['You', 'You (not sent)', 'You (not sent)'])
  })
})
