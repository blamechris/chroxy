import { mock } from 'node:test'
import { StartupDisplay } from '../../src/server-cli/startup-display.js'
import { PairingManager } from '../../src/pairing.js'
import { TokenManager } from '../../src/token-manager.js'

// Stub application resources; run the real child entry point, display and IPC.
mock.module('../../src/server-cli.js', {
  namedExports: {
    async startCliServer(config) {
      const pairingManager = new PairingManager()
      const tokenManager = new TokenManager({ token: config.apiToken })
      const display = new StartupDisplay({
        pairingManager, tokenManager, apiToken: config.apiToken,
        port: config.port, supervised: true, isTerminal: () => false,
        logger: { info() {} },
      })
      display.currentWsUrl = `ws://localhost:${config.port}`
      display.currentTunnelMode = 'none'
      await display.displayQr(display.currentWsUrl, `http://localhost:${config.port}`, 'none')
      display.wireReRenderListeners()
      process.on('message', (msg) => {
        if (msg.type === 'test_refresh') pairingManager.refresh()
        if (msg.type === 'test_rotate') tokenManager.rotate()
        if (msg.type === 'shutdown') {
          pairingManager.destroy()
          tokenManager.destroy()
        }
      })
      return { startupDisplay: display }
    },
  },
})
