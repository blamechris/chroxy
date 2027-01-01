import { mock } from 'node:test'
import { EventEmitter } from 'node:events'

// Run the real server-cli, display and child entry; stub host/application resources.
const sessions = await import('../../src/session-manager.js')
class StubSessionManager extends EventEmitter {
  constructor(opts) {
    super()
    this.defaultCwd = opts.defaultCwd
  }
  restoreState() { return null }
  createSession() { return 'fixture-session' }
  listSessions() { return [] }
  serializeState() {}
  destroyAll() {}
  setActiveViewersFn() {}
  startSessionTimeouts() {}
  startContainerLiveness() {}
  verifyOneShotExecutable() { throw new Error('No provider processes in discovery tests') }
}
mock.module('../../src/session-manager.js', { namedExports: { ...sessions, SessionManager: StubSessionManager } })

class StubWsServer {
  constructor(opts) {
    this.opts = opts
    process.on('message', (msg) => {
      if (msg.type === 'test_refresh') opts.pairingManager.refresh()
      if (msg.type === 'test_rotate') opts.tokenManager.rotate()
    })
  }
  start() {}
  setBillingCanaryProvider() {}
  broadcastShutdown() {}
  close() {
    this.opts.tokenManager.destroy()
    this.opts.pairingManager.destroy()
    this.opts.daemonUpdate.stop()
  }
}
const ws = await import('../../src/ws-server.js')
mock.module('../../src/ws-server.js', { namedExports: { ...ws, WsServer: StubWsServer } })
const keychain = await import('../../src/keychain.js')
mock.module('../../src/keychain.js', { namedExports: {
  ...keychain, isKeychainAvailable: () => false, getToken: () => null,
  setToken: () => false, migrateToken: () => ({ migrated: false }),
} })
{
  const real = await import('../../src/credential-store.js')
  mock.module('../../src/credential-store.js', { namedExports: { ...real, maybeEncryptCredentialsAtRest() {} } })
}
{
  const real = await import('../../src/chroxy-host-metadata.js')
  mock.module('../../src/chroxy-host-metadata.js', { namedExports: { ...real, getChroxyHostEnv: () => ({}) } })
}
{
  const real = await import('../../src/utils/node-pty-probe.js')
  mock.module('../../src/utils/node-pty-probe.js', { namedExports: { ...real, probeNodePtyAvailable: async () => false } })
}
{
  const real = await import('../../src/byok-compose-state-shared.js')
  mock.module('../../src/byok-compose-state-shared.js', { namedExports: { ...real, getSharedComposeStateStore: () => ({ list: () => [] }) } })
}
{
  const real = await import('../../src/sweep-stale-provider-dirs.js')
  mock.module('../../src/sweep-stale-provider-dirs.js', { namedExports: { ...real, sweepStaleProviderDirs() {} } })
}
const models = await import('../../src/models.js')
mock.module('../../src/models.js', { namedExports: { ...models, watchModelsOverlay: () => ({ close() {} }) } })
process.env.CHROXY_NO_FILE_LOGGING = '1'
mock.module('../../src/daemon-update-status.js', { namedExports: { DaemonUpdateStatus: class { start() {} stop() {} } } })
