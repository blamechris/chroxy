/** #8268 — "is this the daemon that served this page?" (jsdom's page is http://localhost:3000). */
import { describe, it, expect, afterEach, vi } from 'vitest'
import { isOwnDaemonUrl, isLocalDaemonUrl, isServingDaemonEndpoint } from './daemon-origin'

afterEach(() => {
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__
  vi.unstubAllGlobals()
})

describe('isOwnDaemonUrl', () => {
  it('matches the page origin over ws and wss', () => {
    expect(isOwnDaemonUrl('ws://localhost:3000/ws')).toBe(true)
    expect(isOwnDaemonUrl('wss://localhost:3000/ws')).toBe(true)
  })

  it('treats the loopback spellings as one host', () => {
    expect(isOwnDaemonUrl('ws://127.0.0.1:3000/ws')).toBe(true)
    expect(isOwnDaemonUrl('ws://[::1]:3000/ws')).toBe(true)
  })

  it.each([
    ['127.0.0.1', '[::1]'],
    ['[::1]', '127.0.0.1'],
  ])('distinguishes page host %s from loopback listener %s', (pageHost, otherHost) => {
    vi.stubGlobal('window', new Proxy(window, {
      get: (target, key) => key === 'location'
        ? new URL(`http://${pageHost}:3000/dashboard`)
        : Reflect.get(target, key),
    }))
    expect(isOwnDaemonUrl(`ws://${otherHost}:3000/ws`)).toBe(false)
    expect(isOwnDaemonUrl(`ws://${pageHost}:3000/ws`)).toBe(true)
    // Keep localhost's existing alias behavior in the absence of DNS information.
    expect(isOwnDaemonUrl('ws://localhost:3000/ws')).toBe(true)
    expect(isLocalDaemonUrl(`ws://${otherHost}:3000/ws`)).toBe(false)
    ;(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {}
    expect(isLocalDaemonUrl(`ws://${otherHost}:3000/ws`)).toBe(true)
  })

  it('rejects another port or another host', () => {
    expect(isOwnDaemonUrl('ws://localhost:8765/ws')).toBe(false)
    expect(isOwnDaemonUrl('wss://other-host.example.com/ws')).toBe(false)
    expect(isOwnDaemonUrl('ws://192.168.1.20:3000/ws')).toBe(false)
  })

  it('does not take a host named "loopback" for the local machine', () => {
    expect(isOwnDaemonUrl('ws://loopback:3000/ws')).toBe(false)
  })

  it('rejects garbage', () => {
    expect(isOwnDaemonUrl('')).toBe(false)
    expect(isOwnDaemonUrl('not a url')).toBe(false)
  })
})

describe('isLocalDaemonUrl', () => {
  it('outside the desktop app it is exactly "same origin"', () => {
    expect(isLocalDaemonUrl('ws://localhost:3000/ws')).toBe(true)
    expect(isLocalDaemonUrl('ws://localhost:8765/ws')).toBe(false)
    expect(isLocalDaemonUrl('wss://other-host.example.com/ws')).toBe(false)
  })

  it('inside the desktop app any loopback daemon is the local one, a remote host still is not', () => {
    ;(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {}
    expect(isLocalDaemonUrl('ws://127.0.0.1:8765/ws')).toBe(true)
    expect(isLocalDaemonUrl('ws://localhost:8765/ws')).toBe(true)
    expect(isLocalDaemonUrl('wss://other-host.example.com/ws')).toBe(false)
    expect(isLocalDaemonUrl('ws://192.168.1.20:8765/ws')).toBe(false)
  })
})

describe('isServingDaemonEndpoint', () => {
  it('matches the page endpoint with the paired scheme', () => {
    expect(isServingDaemonEndpoint('ws://localhost:3000/ws')).toBe(true)
    expect(isServingDaemonEndpoint('ws://127.0.0.1:3000/ws')).toBe(true)
    expect(isServingDaemonEndpoint('wss://localhost:3000/ws')).toBe(false)
  })

  it('fills in default ports on both sides', () => {
    expect(isServingDaemonEndpoint('wss://host.example/ws', 'https://host.example:443/dashboard')).toBe(true)
    expect(isServingDaemonEndpoint('wss://host.example:443/ws', 'https://host.example/dashboard')).toBe(true)
    expect(isServingDaemonEndpoint('ws://host.example/ws', 'http://host.example:80/dashboard')).toBe(true)
    expect(isServingDaemonEndpoint('ws://host.example:443/ws', 'https://host.example/dashboard')).toBe(false)
    expect(isServingDaemonEndpoint('wss://host.example/ws', 'http://host.example:443/dashboard')).toBe(false)
  })

  it('localhost matches either loopback literal, in both directions', () => {
    expect(isServingDaemonEndpoint('ws://127.0.0.1:3000/ws')).toBe(true)
    expect(isServingDaemonEndpoint('ws://[::1]:3000/ws')).toBe(true)
    expect(isServingDaemonEndpoint('ws://localhost:3000/ws', 'http://127.0.0.1:3000/dashboard')).toBe(true)
    expect(isServingDaemonEndpoint('ws://localhost:3000/ws', 'http://[::1]:3000/dashboard')).toBe(true)
  })

  it('127.0.0.1 and [::1] on the same port are different endpoints', () => {
    expect(isServingDaemonEndpoint('ws://[::1]:3000/ws', 'http://127.0.0.1:3000/dashboard')).toBe(false)
    expect(isServingDaemonEndpoint('ws://127.0.0.1:3000/ws', 'http://[::1]:3000/dashboard')).toBe(false)
  })

  it('a host named "loopback" is not the local machine', () => {
    expect(isServingDaemonEndpoint('ws://loopback:3000/ws')).toBe(false)
    expect(isServingDaemonEndpoint('ws://localhost:3000/ws', 'http://loopback:3000/dashboard')).toBe(false)
  })

  it('rejects another port, another host, a non-http page and garbage', () => {
    expect(isServingDaemonEndpoint('ws://localhost:8765/ws')).toBe(false)
    expect(isServingDaemonEndpoint('wss://other.example/ws', 'https://host.example/')).toBe(false)
    expect(isServingDaemonEndpoint('ws://localhost/ws', 'tauri://localhost/')).toBe(false)
    expect(isServingDaemonEndpoint('not a url')).toBe(false)
  })
})
