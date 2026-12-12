/**
 * #7314 — a quick-open after the connection readings were reset still pauses
 * follow. The store numbers pending opens from the previous one and a reset sets
 * the reading back to null, so the second open gets the same nonce as the first;
 * the panel must tell them apart by object, not by number. Real store, no mock.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { render, screen, act, cleanup } from '@testing-library/react'
import { FileBrowserPanel, _resetActedPendingOpen } from './FileBrowserPanel'
import { useConnectionStore } from '../store/connection'
import { useFollowModeStore } from '../store/follow-mode'
import { createEmptyConnectionReadings, createEmptySessionState } from '../store/utils'

const state = () => screen.getByTestId('follow-toggle').getAttribute('data-follow-state')

describe('FileBrowserPanel pause on a quick-open after a connection reset (#7314)', () => {
  beforeEach(() => {
    _resetActedPendingOpen()
    useConnectionStore.setState({
      ...createEmptyConnectionReadings(),
      activeSessionId: 's1',
      sessionStates: { s1: createEmptySessionState() },
      serverCapabilities: { ...useConnectionStore.getState().serverCapabilities, ide: true },
    })
    useFollowModeStore.setState({ enabled: true, paused: false })
  })
  afterEach(() => cleanup())

  it('the second quick-open gets the same nonce as the first and still pauses', () => {
    act(() => { useConnectionStore.getState().openFileInBrowser('/w/a.ts') })
    const first = useConnectionStore.getState().fileBrowserPendingOpen!
    const view = render(<FileBrowserPanel />)
    expect(state()).toBe('paused')
    view.unmount()

    // The store resets the way disconnect / forgetSession do it, and the person turns Follow on again.
    act(() => { useConnectionStore.setState(createEmptyConnectionReadings()) })
    expect(useConnectionStore.getState().fileBrowserPendingOpen).toBeNull()
    useFollowModeStore.setState({ enabled: true, paused: false })

    act(() => { useConnectionStore.getState().openFileInBrowser('/w/b.ts') })
    const second = useConnectionStore.getState().fileBrowserPendingOpen!
    expect(second.nonce, 'numbering restarted').toBe(first.nonce)
    expect(second).not.toBe(first)
    render(<FileBrowserPanel />)
    expect(state()).toBe('paused')
  })
})
