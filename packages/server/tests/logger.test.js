import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, existsSync, chmodSync, statSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { createLogger, initFileLogging, closeFileLogging, setLogListener, redactSensitive, redactSensitivePreservingEscapes } from '../src/logger.js'

describe('createLogger backward compatibility', () => {
  it('returns object with info, warn, error methods', () => {
    const log = createLogger('test-component')
    assert.equal(typeof log.info, 'function')
    assert.equal(typeof log.warn, 'function')
    assert.equal(typeof log.error, 'function')
  })

  it('returns object with debug and log methods', () => {
    const log = createLogger('test-component')
    assert.equal(typeof log.debug, 'function')
    assert.equal(typeof log.log, 'function')
  })

  it('can call all methods without error', () => {
    const log = createLogger('test-component')
    assert.doesNotThrow(() => log.info('info message'))
    assert.doesNotThrow(() => log.warn('warn message'))
    assert.doesNotThrow(() => log.error('error message'))
    assert.doesNotThrow(() => log.debug('debug message'))
    assert.doesNotThrow(() => log.log('log message'))
  })
})

describe('initFileLogging', () => {
  let logDir

  beforeEach(() => {
    logDir = mkdtempSync(join(tmpdir(), 'chroxy-log-'))
  })

  afterEach(() => {
    closeFileLogging()
    rmSync(logDir, { recursive: true, force: true })
  })

  it('writes log messages to chroxy.log in logDir', () => {
    initFileLogging({ logDir })
    const log = createLogger('mycomp')
    log.info('hello file')
    closeFileLogging()

    const logPath = join(logDir, 'chroxy.log')
    assert.ok(existsSync(logPath), 'chroxy.log should exist')
    const content = readFileSync(logPath, 'utf8')
    assert.ok(content.includes('hello file'), 'log file should contain the message')
  })

  it('forces logDir mode to 0700 (Copilot review on PR #3734)', () => {
    // Logs may contain sensitive content (tool inputs, tokens that slip
    // past the redactor). Group/world-readable log dirs are a leak risk.
    // The fix passes mode:0o700 to mkdirSync AND chmods existing dirs.
    if (process.platform === 'win32') return // POSIX permission bits only
    // Pre-create the dir at a deliberately loose mode to confirm the
    // chmod-after-mkdir tightening kicks in for existing dirs.
    chmodSync(logDir, 0o755)
    initFileLogging({ logDir })
    const stat = statSync(logDir)
    // Mask off the file-type bits and compare just permission bits.
    assert.equal(stat.mode & 0o777, 0o700,
      `logDir mode should be 0700, got 0${(stat.mode & 0o777).toString(8)}`)
  })

  it('log file contains timestamp, level, component, and message', () => {
    initFileLogging({ logDir })
    const log = createLogger('widget')
    log.warn('something bad')
    closeFileLogging()

    const content = readFileSync(join(logDir, 'chroxy.log'), 'utf8')
    // Format: 2026-02-22T12:34:56.789Z [WARN] [widget] something bad
    // #7401 — left as assert.match deliberately: the subject is a file this test just wrote (a log file of a few lines).
    assert.match(content, /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/)
    assert.ok(content.includes('[WARN]'), 'should contain level')
    assert.ok(content.includes('[widget]'), 'should contain component')
    assert.ok(content.includes('something bad'), 'should contain message')
  })

  it('closeFileLogging stops file writing', () => {
    initFileLogging({ logDir })
    const log = createLogger('comp')
    log.info('before close')
    closeFileLogging()
    log.info('after close')

    const content = readFileSync(join(logDir, 'chroxy.log'), 'utf8')
    assert.ok(content.includes('before close'))
    assert.ok(!content.includes('after close'), 'should not contain messages after close')
  })
})

describe('log levels', () => {
  let logDir

  beforeEach(() => {
    logDir = mkdtempSync(join(tmpdir(), 'chroxy-log-'))
  })

  afterEach(() => {
    closeFileLogging()
    rmSync(logDir, { recursive: true, force: true })
  })

  it('at level info, debug messages are NOT written to file', () => {
    initFileLogging({ logDir, level: 'info' })
    const log = createLogger('comp')
    log.debug('debug-msg')
    log.info('info-msg')
    closeFileLogging()

    const content = readFileSync(join(logDir, 'chroxy.log'), 'utf8')
    assert.ok(!content.includes('debug-msg'), 'debug should be filtered at info level')
    assert.ok(content.includes('info-msg'), 'info should pass at info level')
  })

  it('at level info, info/warn/error ARE written', () => {
    initFileLogging({ logDir, level: 'info' })
    const log = createLogger('comp')
    log.info('info-msg')
    log.warn('warn-msg')
    log.error('error-msg')
    closeFileLogging()

    const content = readFileSync(join(logDir, 'chroxy.log'), 'utf8')
    assert.ok(content.includes('info-msg'))
    assert.ok(content.includes('warn-msg'))
    assert.ok(content.includes('error-msg'))
  })

  it('at level error, only error messages are written', () => {
    initFileLogging({ logDir, level: 'error' })
    const log = createLogger('comp')
    log.debug('debug-msg')
    log.info('info-msg')
    log.warn('warn-msg')
    log.error('error-msg')
    closeFileLogging()

    const content = readFileSync(join(logDir, 'chroxy.log'), 'utf8')
    assert.ok(!content.includes('debug-msg'))
    assert.ok(!content.includes('info-msg'))
    assert.ok(!content.includes('warn-msg'))
    assert.ok(content.includes('error-msg'))
  })

  it('at level debug, all messages are written', () => {
    initFileLogging({ logDir, level: 'debug' })
    const log = createLogger('comp')
    log.debug('debug-msg')
    log.info('info-msg')
    log.warn('warn-msg')
    log.error('error-msg')
    closeFileLogging()

    const content = readFileSync(join(logDir, 'chroxy.log'), 'utf8')
    assert.ok(content.includes('debug-msg'))
    assert.ok(content.includes('info-msg'))
    assert.ok(content.includes('warn-msg'))
    assert.ok(content.includes('error-msg'))
  })

  // #6001 — audit() bypasses the level gate so a security trail survives a
  // quiet LOG_LEVEL. At the strictest non-silent level (error), an audit line
  // is still written and tagged [AUDIT], while a plain info line is suppressed.
  it('at level error, audit() is still written (always-on) but info is not', () => {
    initFileLogging({ logDir, level: 'error' })
    const log = createLogger('shell-audit')
    log.info('info-suppressed')
    log.audit('audit-kept')
    closeFileLogging()

    const content = readFileSync(join(logDir, 'chroxy.log'), 'utf8')
    assert.ok(!content.includes('info-suppressed'), 'info is suppressed at error level')
    assert.ok(content.includes('audit-kept'), 'audit survives the level gate')
    assert.ok(content.includes('[AUDIT]'), 'audit line is tagged [AUDIT]')
    assert.ok(content.includes('[shell-audit]'), 'component tag preserved')
  })
})

describe('log rotation', () => {
  let logDir
  let origLog
  let origWarn
  let origError

  beforeEach(() => {
    logDir = mkdtempSync(join(tmpdir(), 'chroxy-log-'))
    // Suppress console output during rotation tests (very noisy)
    origLog = console.log
    origWarn = console.warn
    origError = console.error
    console.log = () => {}
    console.warn = () => {}
    console.error = () => {}
  })

  afterEach(() => {
    console.log = origLog
    console.warn = origWarn
    console.error = origError
    closeFileLogging()
    rmSync(logDir, { recursive: true, force: true })
  })

  it('rotates when file exceeds 5MB', () => {
    initFileLogging({ logDir, level: 'debug' })
    const log = createLogger('test')

    // Write ~6MB of data (each line ~1060 bytes with overhead)
    const bigMessage = 'x'.repeat(1000)
    for (let i = 0; i < 6000; i++) {
      log.info(bigMessage)
    }

    closeFileLogging()

    assert.ok(existsSync(join(logDir, 'chroxy.log')), 'chroxy.log should exist')
    assert.ok(existsSync(join(logDir, 'chroxy.1.log')), 'chroxy.1.log should exist after rotation')
  })

  it('keeps only 3 rotated files', () => {
    initFileLogging({ logDir, level: 'debug' })
    const log = createLogger('test')

    // Write ~25MB to trigger multiple rotations
    const bigMessage = 'x'.repeat(1000)
    for (let i = 0; i < 25000; i++) {
      log.info(bigMessage)
    }

    closeFileLogging()

    assert.ok(existsSync(join(logDir, 'chroxy.log')), 'chroxy.log should exist')
    assert.ok(existsSync(join(logDir, 'chroxy.1.log')), 'chroxy.1.log should exist')
    assert.ok(existsSync(join(logDir, 'chroxy.2.log')), 'chroxy.2.log should exist')
    assert.ok(existsSync(join(logDir, 'chroxy.3.log')), 'chroxy.3.log should exist')
    assert.ok(!existsSync(join(logDir, 'chroxy.4.log')), 'chroxy.4.log should NOT exist')
  })

  it('after rotation, new chroxy.log is created and writable', () => {
    initFileLogging({ logDir, level: 'debug' })
    const log = createLogger('test')

    // Write ~6MB to trigger rotation
    const bigMessage = 'x'.repeat(1000)
    for (let i = 0; i < 6000; i++) {
      log.info(bigMessage)
    }

    // Write a marker after rotation
    log.info('AFTER_ROTATION_MARKER')
    closeFileLogging()

    const content = readFileSync(join(logDir, 'chroxy.log'), 'utf8')
    assert.ok(content.includes('AFTER_ROTATION_MARKER'), 'new log file should contain post-rotation message')
  })
})

describe('console output', () => {
  let logDir

  beforeEach(() => {
    logDir = mkdtempSync(join(tmpdir(), 'chroxy-log-'))
  })

  afterEach(() => {
    closeFileLogging()
    rmSync(logDir, { recursive: true, force: true })
  })

  it('in foreground mode (no initFileLogging), console methods are still called', () => {
    const calls = []
    const origLog = console.log
    const origWarn = console.warn
    const origError = console.error
    console.log = (...args) => calls.push(['log', ...args])
    console.warn = (...args) => calls.push(['warn', ...args])
    console.error = (...args) => calls.push(['error', ...args])

    try {
      const log = createLogger('fg')
      log.info('info-msg')
      log.warn('warn-msg')
      log.error('error-msg')

      assert.ok(calls.some(c => c[0] === 'log' && c[1].includes('info-msg')))
      assert.ok(calls.some(c => c[0] === 'warn' && c[1].includes('warn-msg')))
      assert.ok(calls.some(c => c[0] === 'error' && c[1].includes('error-msg')))
    } finally {
      console.log = origLog
      console.warn = origWarn
      console.error = origError
    }
  })

  it('after initFileLogging, console methods are also called (dual output)', () => {
    const calls = []
    const origLog = console.log
    const origWarn = console.warn
    console.log = (...args) => calls.push(['log', ...args])
    console.warn = (...args) => calls.push(['warn', ...args])

    try {
      initFileLogging({ logDir })
      const log = createLogger('dual')
      log.info('dual-info')
      log.warn('dual-warn')

      // Console was called
      assert.ok(calls.some(c => c[0] === 'log' && c[1].includes('dual-info')))
      assert.ok(calls.some(c => c[0] === 'warn' && c[1].includes('dual-warn')))

      closeFileLogging()

      // File was also written
      const content = readFileSync(join(logDir, 'chroxy.log'), 'utf8')
      assert.ok(content.includes('dual-info'))
      assert.ok(content.includes('dual-warn'))
    } finally {
      console.log = origLog
      console.warn = origWarn
    }
  })
})

describe('setLogLevel (#747)', () => {
  let logDir

  beforeEach(() => {
    logDir = mkdtempSync(join(tmpdir(), 'chroxy-log-'))
  })

  afterEach(() => {
    closeFileLogging()
    rmSync(logDir, { recursive: true, force: true })
  })

  it('is exported as a function', async () => {
    const { setLogLevel } = await import('../src/logger.js')
    assert.equal(typeof setLogLevel, 'function')
  })

  it('changes the minimum log level at runtime', async () => {
    const { setLogLevel } = await import('../src/logger.js')
    initFileLogging({ logDir, level: 'info' })
    const log = createLogger('test')

    // At info level, debug messages should not appear
    log.debug('debug-before')

    // Change to debug level
    setLogLevel('debug')
    log.debug('debug-after')

    closeFileLogging()
    const content = readFileSync(join(logDir, 'chroxy.log'), 'utf8')
    assert.ok(!content.includes('debug-before'), 'debug should be filtered before setLogLevel')
    assert.ok(content.includes('debug-after'), 'debug should pass after setLogLevel to debug')
  })

  it('can raise the level to suppress lower-priority messages', async () => {
    const { setLogLevel } = await import('../src/logger.js')
    initFileLogging({ logDir, level: 'debug' })
    const log = createLogger('test')

    log.info('info-before')

    // Raise to error-only
    setLogLevel('error')
    log.info('info-after')
    log.error('error-after')

    closeFileLogging()
    const content = readFileSync(join(logDir, 'chroxy.log'), 'utf8')
    assert.ok(content.includes('info-before'))
    assert.ok(!content.includes('info-after'), 'info should be filtered at error level')
    assert.ok(content.includes('error-after'))
  })

  it('also affects console output filtering', async () => {
    const { setLogLevel } = await import('../src/logger.js')
    // Don't init file logging — test console-only mode
    closeFileLogging() // reset state

    const calls = []
    const origLog = console.log
    console.log = (...args) => calls.push(args.join(' '))

    try {
      // Default level is info (after closeFileLogging resets)
      const log = createLogger('fg')
      log.debug('should-not-appear')
      assert.ok(!calls.some(c => c.includes('should-not-appear')))

      setLogLevel('debug')
      log.debug('should-appear')
      assert.ok(calls.some(c => c.includes('should-appear')))
    } finally {
      console.log = origLog
      closeFileLogging() // reset
    }
  })
})

describe('getLogLevel (#2889)', () => {
  afterEach(() => {
    // Reset to a known level after each test — use the module's
    // closeFileLogging() which also normalizes _logLevel to 'info'.
    closeFileLogging()
  })

  it('is exported as a function', async () => {
    const { getLogLevel } = await import('../src/logger.js')
    assert.equal(typeof getLogLevel, 'function')
  })

  it('round-trips every supported level through setLogLevel', async () => {
    const { getLogLevel, setLogLevel } = await import('../src/logger.js')
    for (const level of ['debug', 'info', 'warn', 'error']) {
      setLogLevel(level)
      assert.equal(getLogLevel(), level, `expected getLogLevel()==='${level}' after setLogLevel('${level}')`)
    }
  })

  it('lets tests restore a prior non-info level instead of clobbering it (#2889)', async () => {
    const { getLogLevel, setLogLevel } = await import('../src/logger.js')
    // Simulate a suite started with LOG_LEVEL=debug in the environment.
    setLogLevel('debug')
    const prior = getLogLevel()
    assert.equal(prior, 'debug')

    // Inside a test, a nested suite bumps the level (old pattern would have
    // then restored 'info' and silently lost the debug setting).
    setLogLevel('error')
    // New pattern: round-trip the captured prior level.
    setLogLevel(prior)
    assert.equal(getLogLevel(), 'debug',
      'prior level must be restored, not hard-coded to info')
  })
})

describe('logger file write error handling (#746)', () => {
  let logDir

  beforeEach(() => {
    logDir = mkdtempSync(join(tmpdir(), 'chroxy-log-'))
  })

  afterEach(() => {
    closeFileLogging()
    rmSync(logDir, { recursive: true, force: true })
  })

  it('does not throw when file write fails', () => {
    initFileLogging({ logDir })
    const log = createLogger('test')

    // Remove the log directory to cause write failure
    rmSync(logDir, { recursive: true, force: true })

    // This should NOT throw, even though the file cannot be written
    assert.doesNotThrow(() => {
      log.info('this write should fail silently')
    })
  })

  it('still writes to console when file write fails', () => {
    initFileLogging({ logDir })
    const log = createLogger('test')

    // Remove the log directory to cause write failure
    rmSync(logDir, { recursive: true, force: true })

    const calls = []
    const origLog = console.log
    console.log = (...args) => calls.push(args.join(' '))

    try {
      log.info('console-still-works')
      assert.ok(calls.some(c => c.includes('console-still-works')),
        'console output should still work when file write fails')
    } finally {
      console.log = origLog
    }
  })
})

describe('setLogListener (#1820)', () => {
  afterEach(() => {
    closeFileLogging()
    setLogListener(null)
  })

  it('calls listener with structured log entry', () => {
    const entries = []
    setLogListener((entry) => entries.push(entry))

    const log = createLogger('test-comp')
    log.info('hello listener')

    assert.equal(entries.length, 1)
    assert.equal(entries[0].component, 'test-comp')
    assert.equal(entries[0].level, 'info')
    assert.equal(entries[0].message, 'hello listener')
    assert.equal(typeof entries[0].timestamp, 'number')
  })

  it('calls listener for all log levels', () => {
    const entries = []
    setLogListener((entry) => entries.push(entry))

    const log = createLogger('multi')
    log.info('info msg')
    log.warn('warn msg')
    log.error('error msg')

    assert.equal(entries.length, 3)
    assert.equal(entries[0].level, 'info')
    assert.equal(entries[1].level, 'warn')
    assert.equal(entries[2].level, 'error')
  })

  it('does not call listener for filtered levels', () => {
    const entries = []
    setLogListener((entry) => entries.push(entry))

    // Default log level is info, debug should be filtered
    const log = createLogger('filtered')
    log.debug('should not appear')
    log.info('should appear')

    assert.equal(entries.length, 1)
    assert.equal(entries[0].message, 'should appear')
  })

  it('clears listener on closeFileLogging', () => {
    const entries = []
    setLogListener((entry) => entries.push(entry))

    const log = createLogger('comp')
    log.info('before')
    closeFileLogging()
    log.info('after')

    assert.equal(entries.length, 1)
    assert.equal(entries[0].message, 'before')
  })

  it('listener errors do not break logging', () => {
    setLogListener(() => { throw new Error('listener crash') })

    const log = createLogger('resilient')
    // Should not throw
    assert.doesNotThrow(() => log.info('should not crash'))
  })
})

describe('redactSensitive (#1849)', () => {
  it('redacts Bearer tokens', () => {
    const result = redactSensitive('Authorization: Bearer abc123defghijklmnop')
    assert.ok(!result.includes('abc123defghijklmnop'))
    assert.ok(result.includes('Bearer [REDACTED]'))
  })

  it('redacts token values after key names', () => {
    const result = redactSensitive('Connected with token: sk-abc123defghijk')
    assert.ok(!result.includes('sk-abc123defghijk'))
    assert.ok(result.includes('[REDACTED]'))
  })

  it('redacts password values', () => {
    const result = redactSensitive('password=mysecretpassword123')
    assert.ok(!result.includes('mysecretpassword123'))
    assert.ok(result.includes('[REDACTED]'))
  })

  it('redacts apiKey values', () => {
    const result = redactSensitive('apiKey: "key_abcdef1234567890"')
    assert.ok(!result.includes('key_abcdef1234567890'))
    assert.ok(result.includes('[REDACTED]'))
  })

  // #6630 / #8416: quoted keys and quoted values (a JSON property), including JSON
  // that sits inside a string with its quotes backslash-escaped.
  it('redacts quoted keys and quoted values', () => {
    const rows = [
      ['{"token":"abcdefgh12345678"}', 'abcdefgh12345678'],
      ['{"password":"Abcdefgh!Secret"}', 'Abcdefgh!Secret'],
      [String.raw`body={\"password\":\"x!y z-secret\"}`, 'x!y z-secret'],
      ["{'secret': 'p@ss w0rd!'}", 'p@ss w0rd!'],
    ]
    for (const [text, secret] of rows) {
      const result = redactSensitive(text)
      assert.ok(!result.includes(secret), `leaked: ${result}`)
      assert.ok(result.includes('[REDACTED]'))
    }
  })

  it('passes through normal messages unchanged', () => {
    const msg = 'Session s1 ready: model claude-sonnet'
    assert.equal(redactSensitive(msg), msg)
  })

  it('redaction is applied in logger output', () => {
    const entries = []
    setLogListener((entry) => entries.push(entry))

    const log = createLogger('redact-test')
    log.info('token: supersecrettoken123456')

    assert.equal(entries.length, 1)
    assert.ok(!entries[0].message.includes('supersecrettoken123456'))
    assert.ok(entries[0].message.includes('[REDACTED]'))
    setLogListener(null)
  })
})

describe('redactSensitive API key patterns (#2961)', () => {
  it('redacts OpenAI sk- keys (legacy format, 48+ chars after prefix)', () => {
    const key = 'sk-' + 'a'.repeat(48)
    const result = redactSensitive(`stderr: invalid key ${key} rejected`)
    assert.ok(!result.includes(key), 'raw OpenAI key must not appear in output')
    assert.ok(result.includes('[REDACTED]'))
  })

  it('redacts OpenAI sk-proj- scoped keys', () => {
    const key = 'sk-proj-' + 'A1b2C3d4_E5f6-G7h8I9j0K1l2M3n4O5p6Q7r8S9t0U1v2W3x4Y5z6'
    const result = redactSensitive(`Error: Invalid API key ${key}`)
    assert.ok(!result.includes(key), 'raw OpenAI project key must not appear in output')
    assert.ok(result.includes('[REDACTED]'))
  })

  it('redacts Anthropic sk-ant-api03- keys', () => {
    const key = 'sk-ant-api03-' + 'A1b2C3d4_E5f6-G7h8I9j0K1l2M3n4O5p6Q7r8S9t0U1v2'
    const result = redactSensitive(`authentication_error: invalid x-api-key ${key}`)
    assert.ok(!result.includes(key), 'raw Anthropic key must not appear in output')
    assert.ok(result.includes('[REDACTED]'))
  })

  it('redacts Google AIza API keys (exactly 35 chars after prefix)', () => {
    const key = 'AIza' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r' // 35 chars after AIza
    const result = redactSensitive(`GeminiAPI: invalid key ${key}`)
    assert.ok(!result.includes(key), 'raw Google key must not appear in output')
    assert.ok(result.includes('[REDACTED]'))
  })

  it('redacts API keys embedded in JSON-like stderr output', () => {
    const key = 'sk-ant-api03-' + 'Z1y2X3w4V5u6T7s8R9q0P1o2N3m4L5k6J7i8H9g0F1e2'
    const stderr = `{"error":"invalid key","key":"${key}","hint":"use --api-key flag"}`
    const result = redactSensitive(stderr)
    assert.ok(!result.includes(key))
    assert.ok(result.includes('[REDACTED]'))
  })

  it('does NOT redact unrelated strings starting with "sk-" but too short', () => {
    // sk-short is a typo/filler, not a real key — should pass through
    const msg = 'fallback-sku-code and sk-demo are examples'
    const result = redactSensitive(msg)
    assert.equal(result, msg, 'short sk- strings should not be false-positively redacted')
  })

  it('keeps short Google-prefixed names and masks the fixed shape in a long run', () => {
    // AIza-style prefix with fewer than 35 trailing chars should not match
    const msg = 'AIza123 is too short to be a key'
    const result = redactSensitive(msg)
    assert.equal(result, msg, 'short AIza strings should not be false-positively redacted')
    assert.equal(redactSensitive('AIzawa'), 'AIzawa')
    assert.equal(redactSensitive('AIza' + 'a'.repeat(200)), '[REDACTED]' + 'a'.repeat(165))
  })

  it('does NOT redact unrelated SKU identifiers', () => {
    const msg = 'product SKU: ABC-1234 stock level OK'
    const result = redactSensitive(msg)
    assert.equal(result, msg)
  })

  it('redacts multiple API keys in the same message', () => {
    const openai = 'sk-' + 'a'.repeat(48)
    const google = 'AIza' + 'B'.repeat(35)
    const msg = `keys found: ${openai} and ${google}`
    const result = redactSensitive(msg)
    assert.ok(!result.includes(openai))
    assert.ok(!result.includes(google))
  })

  it('redacts API keys passed through createLogger output', () => {
    const entries = []
    setLogListener((entry) => entries.push(entry))

    const log = createLogger('provider-test')
    const key = 'sk-ant-api03-' + 'L1e2a3k4_test_key-12345678901234567890123456789012'
    log.error(`stderr: ${key}`)

    assert.equal(entries.length, 1)
    assert.ok(!entries[0].message.includes(key), 'key must be redacted in logger output')
    assert.ok(entries[0].message.includes('[REDACTED]'))
    setLogListener(null)
  })
})

describe('withSession', () => {
  afterEach(() => {
    setLogListener(null)
  })

  it('creates a child logger that tags entries with sessionId', () => {
    const entries = []
    setLogListener((entry) => entries.push(entry))

    const log = createLogger('test').withSession('sess-123')
    log.info('Session event')

    assert.equal(entries.length, 1)
    assert.equal(entries[0].sessionId, 'sess-123')
    assert.equal(entries[0].component, 'test')
    assert.equal(entries[0].message, 'Session event')
  })

  it('parent logger entries have no sessionId', () => {
    const entries = []
    setLogListener((entry) => entries.push(entry))

    const log = createLogger('test')
    log.info('Global event')

    assert.equal(entries.length, 1)
    assert.equal(entries[0].sessionId, undefined)
  })
})

describe('loggerForSession (#4792)', () => {
  afterEach(() => {
    setLogListener(null)
  })

  it('is exported as a function', async () => {
    const { loggerForSession } = await import('../src/logger.js')
    assert.equal(typeof loggerForSession, 'function')
  })

  it('returns a logger pre-bound to a session id', async () => {
    const { loggerForSession } = await import('../src/logger.js')
    const entries = []
    setLogListener((entry) => entries.push(entry))

    const log = loggerForSession('claude-tui-session', 'sess-abc')
    log.info('hello')
    log.warn('careful')
    log.error('boom')

    assert.equal(entries.length, 3)
    for (const e of entries) {
      assert.equal(e.sessionId, 'sess-abc', 'every entry must carry the bound session id')
      assert.equal(e.component, 'claude-tui-session')
    }
  })

  it('exposes the standard logger surface (debug/info/warn/error/log/withSession)', async () => {
    const { loggerForSession } = await import('../src/logger.js')
    const log = loggerForSession('ws', 'sess-1')
    assert.equal(typeof log.debug, 'function')
    assert.equal(typeof log.info, 'function')
    assert.equal(typeof log.warn, 'function')
    assert.equal(typeof log.error, 'function')
    assert.equal(typeof log.log, 'function')
    assert.equal(typeof log.withSession, 'function')
  })

  it('is equivalent to createLogger(component).withSession(sessionId)', async () => {
    const { loggerForSession } = await import('../src/logger.js')
    const direct = []
    const factory = []

    setLogListener((entry) => direct.push(entry))
    createLogger('eq').withSession('sess-eq').info('direct line')

    setLogListener(null)
    setLogListener((entry) => factory.push(entry))
    loggerForSession('eq', 'sess-eq').info('factory line')

    assert.equal(direct[0].component, factory[0].component)
    assert.equal(direct[0].sessionId, factory[0].sessionId)
    assert.equal(direct[0].level, factory[0].level)
  })

  it('further .withSession(...) rebinds the session id', async () => {
    const { loggerForSession } = await import('../src/logger.js')
    const entries = []
    setLogListener((entry) => entries.push(entry))

    const log = loggerForSession('ws', 'sess-a').withSession('sess-b')
    log.info('rebound')

    assert.equal(entries.length, 1)
    assert.equal(entries[0].sessionId, 'sess-b',
      'an explicit follow-up withSession should override the factory-bound id')
  })

  it('throws if sessionId is missing — the factory exists to prevent unscoped session logs', async () => {
    const { loggerForSession } = await import('../src/logger.js')
    assert.throws(
      () => loggerForSession('component-name'),
      /sessionId/,
      'calling loggerForSession without a sessionId defeats the point — must throw',
    )
    assert.throws(
      () => loggerForSession('component-name', ''),
      /sessionId/,
      'empty string sessionId must also throw',
    )
    assert.throws(
      () => loggerForSession('component-name', null),
      /sessionId/,
      'null sessionId must also throw',
    )
  })

  it('throws if component is missing', async () => {
    const { loggerForSession } = await import('../src/logger.js')
    assert.throws(
      () => loggerForSession(undefined, 'sess-1'),
      /component/,
      'calling loggerForSession without a component must throw',
    )
    assert.throws(
      () => loggerForSession('', 'sess-1'),
      /component/,
      'empty string component must also throw',
    )
  })
})

describe('redactSensitive — JWT (#5358)', () => {
  it('redacts a bare JWT printed without a Bearer/key marker', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dQw4w9WgXcQabcdefghij'
    const out = redactSensitive(`token expired: ${jwt} please re-login`)
    assert.ok(!out.includes(jwt), 'JWT must be redacted')
    assert.ok(out.includes('[REDACTED]'))
  })

  it('does NOT redact an ordinary dotted version/identifier', () => {
    const s = 'upgraded to v1.2.3 and module a.b.c loaded'
    assert.equal(redactSensitive(s), s, 'short dotted strings are not JWTs')
  })
})

describe('redactSensitivePreservingEscapes — ANSI-split tokens (#5358)', () => {
  it('redacts a token split mid-run by an escape sequence, preserving the escape bytes', () => {
    // sk-ant-api03-<50 A's>, but with a CSI escape injected mid-token.
    const head = 'sk-ant-api03-' + 'A'.repeat(20)
    const tail = 'A'.repeat(30)
    const input = `key ${head}\x1b[1m${tail} done`
    const out = redactSensitivePreservingEscapes(input)
    // The contiguous token never appears (it was split, but detection strips the escape)
    assert.ok(!out.includes(head + tail), 'reassembled token must not survive')
    assert.ok(!out.includes('sk-ant-api03-AAAA'), 'token head redacted')
    assert.ok(out.includes('\x1b[1m'), 'the escape sequence is preserved for diagnostics')
  })

  it('is a no-op on text with no sensitive tokens (escapes untouched)', () => {
    const s = 'plain output \x1b[0m with \x1b[31m colors and a uuid 550e8400-e29b-41d4-a716-446655440000'
    assert.equal(redactSensitivePreservingEscapes(s), s, 'no token → unchanged, including the UUID')
  })

  it('also catches a contiguous token (so it is safe to use alone)', () => {
    const token = 'sk-ant-api03-' + 'B'.repeat(50)
    const out = redactSensitivePreservingEscapes(`oops ${token} leaked`)
    assert.ok(!out.includes(token), 'contiguous token redacted too')
  })

  it('redacts an ANSI-split JWT', () => {
    const jwt1 = 'eyJhbGciOiJIUzI1NiJ9'
    const jwt2 = 'eyJzdWIiOiJhYmMifQ'
    const jwt3 = 'sig0123456789abcd'
    const out = redactSensitivePreservingEscapes(`${jwt1}.${jwt2}\x1b[0m.${jwt3}`)
    assert.ok(!out.includes(`${jwt1}.${jwt2}`), 'split JWT redacted')
    assert.ok(out.includes('\x1b[0m'), 'escape preserved')
  })
})

describe('redactSensitivePreservingEscapes — marker-prefixed split tokens (#5358 Copilot)', () => {
  it('does NOT leak the tail of a `key=<split sk-ant>` token', () => {
    const head = 'sk-ant-api03-' + 'A'.repeat(20)
    const tail = 'B'.repeat(30)
    const out = redactSensitivePreservingEscapes(`token=${head}\x1b[1m${tail} end`)
    assert.ok(!out.includes('BBBB'), 'the tail after the escape must not leak')
    assert.ok(!out.includes('sk-ant-api03-AAAA'), 'the head is redacted')
    assert.ok(out.includes('\x1b[1m'), 'escape preserved')
  })

  it('does NOT leak the tail of a `Bearer <split jwt>`', () => {
    const out = redactSensitivePreservingEscapes('Bearer eyJhbGciOiJIUzI1NiJ9\x1b[0meyJzdWIiOiJhYmMifQ.sigABCDEFGH end')
    assert.ok(!out.includes('eyJzdWIiOiJhYmMifQ'), 'the jwt tail after the escape must not leak')
    assert.ok(out.includes('\x1b[0m'), 'escape preserved')
  })
})
