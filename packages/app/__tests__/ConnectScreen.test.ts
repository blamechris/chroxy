import fs from 'fs'
import path from 'path'

const src = fs.readFileSync(
  path.resolve(__dirname, '../src/screens/ConnectScreen.tsx'),
  'utf-8',
)

describe('ConnectScreen component structure', () => {
  test('renders title "Connect to Chroxy"', () => {
    expect(src).toMatch(/Connect to Chroxy/)
  })

  test('renders QR code scan button', () => {
    expect(src).toMatch(/Scan QR Code/)
    expect(src).toMatch(/onPress=\{handleScanQR\}/)
  })

  test('renders LAN scan button', () => {
    expect(src).toMatch(/Scan Local Network/)
    expect(src).toMatch(/onPress=\{handleScanLAN\}/)
  })

  test('renders manual entry toggle', () => {
    expect(src).toMatch(/Enter manually/)
    expect(src).toMatch(/setShowManual/)
  })

  test('manual form has Server URL and API Token inputs', () => {
    expect(src).toMatch(/Server URL/)
    expect(src).toMatch(/API Token/)
  })

  test('manual form has Connect button', () => {
    expect(src).toMatch(/onPress=\{handleConnect\}/)
    expect(src).toMatch(/Connect<\/Text>/)
  })

  test('shows reconnect button when savedConnection exists', () => {
    expect(src).toMatch(/savedConnection\s*&&/)
    expect(src).toMatch(/Reconnect/)
    expect(src).toMatch(/onPress=\{handleReconnect\}/)
  })

  test('shows forget button for saved connection', () => {
    expect(src).toMatch(/forgetWithFailureAlert\(clearSavedConnection\)/)
    expect(src).toMatch(/Forget/)
  })

  test('parses chroxy:// URL scheme', () => {
    expect(src).toMatch(/chroxy:\/\//)
    expect(src).toMatch(/parseChroxyUrl/)
  })

  test('handleConnect handles chroxy:// URL pasted into manual entry', () => {
    expect(src).toMatch(/rawUrl\.startsWith\(['"]chroxy:\/\/['"]\)/)
    expect(src).toMatch(/parseChroxyUrl\(rawUrl\)/)
  })

  test('handleConnect shows helpful error when chroxy:// URL missing token', () => {
    expect(src).toMatch(/missing_token/)
    expect(src).toMatch(/Include your token in the URL/)
  })

  test('handleConnect shows improved error when token missing for remote URL', () => {
    expect(src).toMatch(/You can find your token in the QR code URL/)
  })

  test('shows auto-connect spinner with cancel option', () => {
    expect(src).toMatch(/autoConnecting/)
    expect(src).toMatch(/Cancel connection attempt/)
    expect(src).toMatch(/ActivityIndicator/)
  })

  test('shows connection error banner when disconnected', () => {
    expect(src).toMatch(/connectionError\s*&&\s*connectionPhase\s*===\s*['"]disconnected['"]/)
  })

  test('shows port input for LAN scan', () => {
    expect(src).toMatch(/scanPort/)
    expect(src).toMatch(/keyboardType="number-pad"/)
  })

  test('shows discovered servers after LAN scan', () => {
    expect(src).toMatch(/discoveredServers\.map/)
    expect(src).toMatch(/discoveredHostname/)
  })

  test('shows actionable empty-state guidance after scan finds nothing', () => {
    expect(src).toMatch(/No servers found on port/)
    // Honest root-cause guidance for a unicast sweep (client/AP isolation),
    // replacing the old false "binds to loopback" claim (#6561).
    expect(src).toMatch(/client\/AP isolation/)
    expect(src).toMatch(/testID="lan-scan-empty-state"/)
    expect(src).toMatch(/testID="lan-scan-empty-title"/)
    expect(src).toMatch(/testID="lan-scan-empty-hint"/)
  })

  test('empty state offers discovery-independent fallbacks (manual entry + troubleshooting)', () => {
    expect(src).toMatch(/testID="lan-scan-manual-cta"/)
    expect(src).toMatch(/testID="lan-scan-troubleshooting-link"/)
    expect(src).toMatch(/lan-discovery\.md/)
  })

  test('does not claim the daemon binds to loopback (false when bound to 0.0.0.0)', () => {
    // Regression guard for #6561: the old copy misdirected users to enable an
    // already-on setting. These strings must stay out of the empty state.
    expect(src).not.toMatch(/loopback by default/)
    expect(src).not.toMatch(/Expose on local network/)
  })

  test('shows a distinct "no local network" empty state (cellular / no usable IPv4)', () => {
    expect(src).toMatch(/scanNoWifi/)
    expect(src).toMatch(/testID="lan-scan-nowifi-title"/)
    expect(src).toMatch(/testID="lan-scan-nowifi-hint"/)
    expect(src).toMatch(/No local network to scan/)
  })

  test('shows error guidance when scan throws', () => {
    expect(src).toMatch(/scanError/)
    expect(src).toMatch(/testID="lan-scan-error-title"/)
    expect(src).toMatch(/testID="lan-scan-error-hint"/)
  })

  test('logs scan error to console and surfaces it via scanError state instead of an alert', () => {
    expect(src).toMatch(/console\.warn.*LAN scan/)
    expect(src).toMatch(/setScanError\(true\)/)
  })

  test('shows scan progress percentage', () => {
    expect(src).toMatch(/scanProgress/)
    expect(src).toMatch(/Scanning\.\.\./)
  })

  test('shows "View Last Session" when cached messages exist', () => {
    expect(src).toMatch(/View Last Session/)
    expect(src).toMatch(/hasCachedMessages/)
    expect(src).toMatch(/viewCachedSession/)
  })

  test('camera scanner view has cancel button', () => {
    expect(src).toMatch(/showScanner/)
    expect(src).toMatch(/CameraView/)
    expect(src).toMatch(/Cancel scan/)
  })

  test('connects to store for connection state', () => {
    expect(src).toMatch(/useConnectionStore/)
    expect(src).toMatch(/connectionPhase/)
    expect(src).toMatch(/connectionError/)
  })
})
