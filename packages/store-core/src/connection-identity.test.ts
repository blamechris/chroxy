import { describe, it, expect, vi } from 'vitest'
import { captureConnectionIdentity, reconnectConnectionIdentity, effectiveConnectionIdentity, connectionMatchesEndpoint, isSameDaemonEndpoint, canonicalDaemonEndpoint } from './connection-identity'

const saved = { url: 'wss://own.example.test/ws', token: 'fixture-original', pinnedIdentityKey: 'fixture-pin', lanUrl: 'ws://192.168.1.50/ws', tunnelUrl: 'wss://own.example.test/ws' }

describe('socket identity targets', () => {
  it('captures the pin independently of later credential and saved-record changes', () => {
    const record = { ...saved }
    const target = captureConnectionIdentity(record.url, record, null)
    record.token = 'fixture-updated'
    record.pinnedIdentityKey = 'fixture-other'
    expect(target.pinnedIdentityKey).toBe('fixture-pin')
    expect(target.savedConnection?.token).toBe('fixture-original')
  })

  it('recognizes known alias endpoints and does not borrow an unrelated record', () => {
    expect(captureConnectionIdentity(saved.lanUrl, saved, null).pinnedIdentityKey).toBe('fixture-pin')
    expect(captureConnectionIdentity('wss://other.example.test/ws', saved, null).pinnedIdentityKey).toBeNull()
  })

  it('captures an explicit trusted pairing target', () => {
    const target = captureConnectionIdentity(saved.url, saved, 'fixture-pairing-pin')
    expect(target.pinnedIdentityKey).toBeNull()
    expect(target.pairingIdentityKey).toBe('fixture-pairing-pin')
  })

  it('retains the verified certificate-effective identity on reconnect', () => {
    const target = captureConnectionIdentity(saved.url, saved, null)
    const pin = effectiveConnectionIdentity(target, { action: 'rotate-pin', reason: 'identity-rotated', identityKey: 'fixture-current-pin' })
    const next = reconnectConnectionIdentity(target, pin)
    expect(next.pinnedIdentityKey).toBe('fixture-current-pin')
    expect(next.pairingIdentityKey).toBeNull()
  })
})

describe('daemon endpoint canonicalisation (#9486)', () => {
  it('treats equivalent spellings as the same daemon', () => {
    expect(isSameDaemonEndpoint('wss://host', 'wss://host/')).toBe(true)
    expect(isSameDaemonEndpoint('wss://Host.Example.TEST/ws', 'wss://host.example.test/ws')).toBe(true)
    expect(isSameDaemonEndpoint('WSS://host', 'wss://host')).toBe(true)
    expect(isSameDaemonEndpoint('wss://host:443/ws', 'wss://host/ws')).toBe(true)
    expect(isSameDaemonEndpoint('ws://host:80', 'ws://host/')).toBe(true)
    expect(isSameDaemonEndpoint('wss://host/ws/', 'wss://host/ws')).toBe(true)
  })
  it('keeps genuinely different endpoints distinct', () => {
    expect(isSameDaemonEndpoint('wss://a.test', 'wss://b.test')).toBe(false)
    expect(isSameDaemonEndpoint('wss://host:8443', 'wss://host')).toBe(false)
    expect(isSameDaemonEndpoint('ws://host', 'wss://host')).toBe(false)
    expect(isSameDaemonEndpoint('wss://host/a', 'wss://host/b')).toBe(false)
    expect(isSameDaemonEndpoint('wss://host/ws?token=a', 'wss://host/ws?token=b')).toBe(false)
    expect(isSameDaemonEndpoint('wss://host/ws?token=a', 'wss://host/ws')).toBe(false)
  })
  it('falls back to raw comparison when unparseable', () => {
    expect(isSameDaemonEndpoint('not a url', 'not a url')).toBe(true)
    expect(isSameDaemonEndpoint('not a url', 'not a url/')).toBe(false)
    expect(isSameDaemonEndpoint('not a url', 'wss://host')).toBe(false)
  })
  it('never treats URLs with userinfo as equivalent unless identical', () => {
    expect(isSameDaemonEndpoint('wss://a:pw1@host/ws', 'wss://b:pw2@host/ws')).toBe(false)
    expect(isSameDaemonEndpoint('wss://a:pw1@host/ws', 'wss://host/ws')).toBe(false)
    expect(isSameDaemonEndpoint('wss://a:pw1@host/ws', 'wss://a:pw1@host/ws')).toBe(true)
    expect(isSameDaemonEndpoint('wss://a:pw1@host/ws', 'wss://a:pw1@host/ws/')).toBe(false)
  })
  it('canonical form keeps path, query and fragment; null when unparseable or with userinfo', () => {
    expect(canonicalDaemonEndpoint('WSS://Host.Test:443/ws/?daemon=A#x')).toBe('wss://host.test/ws?daemon=A#x')
    expect(canonicalDaemonEndpoint('not a url')).toBeNull()
    expect(canonicalDaemonEndpoint('wss://a:pw@host/ws')).toBeNull()
  })
  it('lowercases scheme and host itself when the URL implementation does not', () => {
    const Real = URL
    class NonLowercasing extends Real {
      get hostname() { return 'Host.Test' }
      get protocol() { return 'WSS:' }
    }
    vi.stubGlobal('URL', NonLowercasing)
    try {
      expect(canonicalDaemonEndpoint('wss://host.test/ws')).toBe('wss://host.test/ws')
    } finally {
      vi.unstubAllGlobals()
    }
  })
  it('connectionMatchesEndpoint uses the same compare', () => {
    expect(connectionMatchesEndpoint({ url: 'wss://Own.test/ws/', token: 't' }, 'wss://own.test/ws')).toBe(true)
    expect(connectionMatchesEndpoint({ url: 'wss://own.test/ws', token: 't' }, 'wss://other.test/ws')).toBe(false)
  })
})
