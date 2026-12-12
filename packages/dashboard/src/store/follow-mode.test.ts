/** #7314 — follow-mode state: off by default, remembered, pause and resume. */
import { describe, it, expect, beforeEach } from 'vitest'
import { useFollowModeStore } from './follow-mode'
import { loadPersistedIdeFollow, persistIdeFollow } from './persistence'

describe('follow-mode store', () => {
  beforeEach(() => {
    localStorage.clear()
    useFollowModeStore.setState({ enabled: false, paused: false })
  })

  it('is off by default in persistence', () => {
    expect(loadPersistedIdeFollow()).toBe(false)
  })

  it('remembers the toggle', () => {
    useFollowModeStore.getState().setEnabled(true)
    expect(loadPersistedIdeFollow()).toBe(true)
    useFollowModeStore.getState().setEnabled(false)
    expect(loadPersistedIdeFollow()).toBe(false)
  })

  it('reads only an explicit true as on', () => {
    persistIdeFollow(true)
    expect(loadPersistedIdeFollow()).toBe(true)
    localStorage.setItem('chroxy_persist_ide_follow', 'yes')
    expect(loadPersistedIdeFollow()).toBe(false)
  })

  it('pause does nothing while off', () => {
    useFollowModeStore.getState().pause()
    expect(useFollowModeStore.getState().paused).toBe(false)
  })

  it('pauses while following, resumes, and a toggle clears a pause', () => {
    const s = useFollowModeStore.getState()
    s.setEnabled(true)
    s.pause()
    expect(useFollowModeStore.getState().paused).toBe(true)
    useFollowModeStore.getState().resume()
    expect(useFollowModeStore.getState().paused).toBe(false)
    useFollowModeStore.getState().pause()
    useFollowModeStore.getState().setEnabled(false)
    expect(useFollowModeStore.getState().paused).toBe(false)
  })
})
