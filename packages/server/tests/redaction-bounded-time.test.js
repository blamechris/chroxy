import { describe, it, mock } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import {
  SENSITIVE_PATTERNS, API_KEY_PATTERNS, JWT_PATTERN, redactValue, redactBounded, redactWhole, sanitizeToolInput,
  scanWindow, describeByNamedField, clipRedacted, MAX_INPUT_CHARS, REDACT_ADMISSION_MAX, REDACT_SCAN_MARGIN,
  resetRedactionFallbackWarningForTest,
} from '../src/redaction.js'
import { SessionMessageHistory } from '../src/session-message-history.js'
import { createLogger, addLogListener, removeLogListener, redactSensitivePreservingEscapes } from '../src/logger.js'
import { redactAndClip, ERROR_TEXT_MAX } from '../src/message-wire.js'

/**
 * Redaction runs in time linear in the length of its input. The callers that take
 * arbitrary text (tool-input redaction, the logger, error messages) redact the WHOLE
 * text first and cut the redacted result afterwards; only text past an admission
 * ceiling loses its tail before redaction.
 *
 * The timing cases run in a child process. A pattern that is not linear does not fail
 * a synchronous assertion, it holds the thread for as long as it runs, and a test
 * timeout cannot fire while the thread is held. The child can be killed, so a
 * regression is a red test that names the case, within a few seconds.
 */

const SIZES = [8 * 1024, 64 * 1024, 256 * 1024]
// CPU time limit. The slowest linear cases take 15 to 50 ms on a fast machine, and one has
// taken 238 ms on a hosted runner with coverage on.
const BUDGET_MS = 1_000
// A case over RETIME_MS is timed RETIMES more times. Its best time at 256 KiB may be at most
// MAX_GROWTH times its best at 64 KiB: about 4 for a linear scan, about 16 for a quadratic one.
const RETIME_MS = 200
const RETIMES = 5
const MAX_GROWTH = 11
// Windows counts CPU time in steps of about 16 ms, so a time that reads 0 may be a whole step.
const CLOCK_STEP_MS = 16
// A wall-clock watchdog on purpose: a case stuck in a non-linear match holds the thread and
// reports nothing, so only elapsed time can tell the parent to kill it. It bounds a held
// thread; it is not a speed check (BUDGET_MS in CPU time is). The gap it times includes node
// boot and two module imports before the first case, so the margin is for a starved host:
// #9376 saw a 330x slowdown (10139 ms against 31 ms). A quadratic scan with a
// start at every character burns about 20 s of CPU at 256 KiB, so this kills that child and names the case.
const CASE_DEADLINE_MS = 15_000

// CPU milliseconds (user + system) spent by this process across fn; see CHILD_SOURCE.
const cpuMs = (fn) => {
  const started = process.cpuUsage()
  const value = fn()
  const cpu = process.cpuUsage(started)
  return { value, ms: (cpu.user + cpu.system) / 1e3 }
}

// Repeated fragments of each pattern's own grammar, built to fail late or to be
// restarted at every position: runs that nearly match, separators that keep a run
// going, and the shapes that let one run be read from many starts.
const dashes = (label) => ['-----', label, '-----'].join('')

const GRAMMAR = [
  [/(?:(?<![A-Za-z0-9+._-])[A-Za-z][A-Za-z0-9+.-]*:|(?<![^\s"'`([{=<]))\/\/[^\s/:?#"<>`\\]*:(?<urlPassword>[^\s/?#"<>`\\]+)(?=@)/dg.source, [
    'a', 'a-', 'a.b+', 'a://', 'a://user', 'a://user:', 'a://user:near-miss',
    'a://user:with:colons:', 'a://user:demo@host ', 'a://user:demo/path ',
    'a://user:demo?query ', 'a://user:demo#fragment ', 'a://user@host:1234 ',
    "a://user:it's-demo@host ", 'a://user:demo@pass@host ', 'a://user:demo@',
    'a://user:demo '.repeat(2), 'a://user:demo:a://user:',
    'a://user@team:demo@pass@host ', 'a://user@team@team',
    '//user@team:demo@pass@host ', '//user:near-miss', '// note: x@y ',
    'a://user' + '@'.repeat(4096) + ':demo@host ', 'a://user:' + '@'.repeat(4096) + 'host ',
    '//user' + '@'.repeat(4096) + ':demo@host ', '//user:' + '@'.repeat(4096) + 'host ',
    '//'.repeat(4096) + 'user:demo@host ', '(//user:near-miss',
  ]],
  [/Bearer\s+[A-Za-z0-9_\-./+=]{8,}/gi.source, ['Bearer ' + ' '.repeat(64), 'Bearer\t', 'Bearer ab', 'Bearer abcdefg ', 'Bearer Bearer ']],
  [SENSITIVE_PATTERNS.find((p) => p.source.startsWith('(?:token|password|')).source, [
    'token' + ' '.repeat(64), 'token=' + ' '.repeat(64), 'secret:\t', 'token= ',
    'token="', "token='", 'token=\\"', 'token="' + 'x'.repeat(1100), "password='" + 'y'.repeat(1030),
    'token=\\"' + 'z'.repeat(1030), 'api_key": "a\\"', 'token=abcdefg', 'token=' + 'a'.repeat(7) + ' ',
    'token=token=token=', 'token\\"token\\"token\\"', "token'='", 'authorization=a.b.c-',
    'AWS_SECRET_ACCESS_KEY' + ' '.repeat(64), 'AWS_SECRET_ACCESS_KEY= ',
    'AWS_SECRET_ACCESS_KEY="', 'AWS_SECRET_ACCESS_KEY="' + 'x'.repeat(1100),
    'AWS_SECRET_ACCESS_KEY=\\"', 'AWS_SECRET_ACCESS_KEY=\\"' + 'z'.repeat(1030),
    "AWS_SECRET_ACCESS_KEY='" + 'y'.repeat(1030), 'AWS_SECRET_ACCESS_KEY=abcdefg ',
    "AWS_SECRET_ACCESS_KEY=$'", "AWS_SECRET_ACCESS_KEY=$'" + 'x'.repeat(1100), "AWS_SECRET_ACCESS_KEY=$'a\\'",
    "AWS_SECRET_ACCESS_KEY=$$$'", 'AWS_SECRET_ACCESS_KEY=AWS_SECRET_ACCESS_KEY=', 'FAKE_AWS_SECRET_ACCESS_KEY=abcdefg ',
    'x-api-key' + ' '.repeat(64), 'x-api-key: ', 'x-api-key="' + 'x'.repeat(1100), "x-api-key='" + 'y'.repeat(1030),
    'x-api-key=\\"' + 'z'.repeat(1030), 'x-api-key=abcdefg ', 'x-api-key-x-api-key-',
    // #9396: the quoted forms have no length bound, so each must stay linear because its body excludes
    // its own delimiter. Unterminated values longer than any old bound, with and without spaces.
    'token="' + 'a b '.repeat(2000), "token='" + 'a b '.repeat(2000), "token=$'" + 'a b '.repeat(2000),
    'token=\\"' + 'a b '.repeat(2000), 'token="' + 'x'.repeat(5000), 'token="' + 'a\\"'.repeat(2000),
    "token='" + "a\\'".repeat(2000), 'token=\\"' + 'a\\\\'.repeat(2000), 'token="' + '\\\\'.repeat(2000),
    // Starts of one form inside the body of another, and runs of starts of one form.
    'token="token=\'token=$\'token=\\"', "token='token=\"token=$'token=\\\"", "token=$'token='token=\"token=\\\"",
    'token=\\"token="token=\'', 'token="token="token="', "token='token='token='", "token=$'token=$'token=$'",
    'token=\\"token=\\"token=\\"', 'token="a\ntoken="a\n', 'token="' + 'a b '.repeat(300) + '\n',
    'token="a\\\ntoken="a\\\n', 'token=\\"a\\\\"token=\\"a\\\\"',
    // The PEM alternative after a key: BEGIN lines with and without a body, END lines, many starts.
    'token=' + dashes('BEGIN PRIVATE KEY'), 'token="' + dashes('BEGIN PRIVATE KEY') + ' ' + '\n' + 'A'.repeat(64) + '\n',
    'token=' + dashes('BEGIN PRIVATE KEY') + ' ' + 'A'.repeat(64) + dashes('END PRIVATE KEY'),
    'token=\\"' + dashes('BEGIN PRIVATE KEY') + ' ' + '\\n' + 'A'.repeat(64), "token='" + dashes('BEGIN ') + ' '.repeat(60),
    'token=-----BEGIN ' + 'A'.repeat(60), 'token=' + dashes('BEGIN PRIVATE KEY') + ' ' + 'a-b-c-',
    'password=-----BEGIN -----BEGIN -----BEGIN ',
    // More escapes in one value than the loop bound (ESC_MAX), so one fragment holds the whole exhausted scan.
    'token="' + 'a\\n'.repeat(70_000) + '\n', "token='" + '\\a'.repeat(70_000) + ' ', "token=$'" + '\\a'.repeat(70_000),
    'token=\\"' + 'a\\\\'.repeat(70_000), 'token="' + '\\'.repeat(140_000),
    'token=' + dashes('BEGIN PRIVATE KEY') + ' ' + 'a-'.repeat(5000), 'token=' + dashes('BEGIN PRIVATE KEY') + ' ' + 'a----- b ' + dashes('END ') + ' ',
    'token=' + dashes('BEGIN PRIVATE KEY') + ' ' + 'a-b--c---d----e', 'token="a\\', "token='a b\\", "token=$'a b\\", 'token="a b \\"a b \\',
  ]],
  [/sk-ant-(?:api\d{2}-)?[A-Za-z0-9_-]{40,}/g.source, ['sk-ant-' + 'a'.repeat(39) + ' ', 'sk-ant-api03-' + 'a'.repeat(39) + ' ', 'sk-ant-', ' sk-ant-' + 'a-'.repeat(19)]],
  [/sk-proj-[A-Za-z0-9_-]{40,}/g.source, ['sk-proj-' + 'a'.repeat(39) + ' ', 'sk-proj-', ' sk-proj-' + 'a-'.repeat(19)]],
  [/sk-(?!ant-|proj-)[A-Za-z0-9]{40,}/g.source, ['sk-' + 'a'.repeat(39) + ' ', 'sk-', 'sk-' + 'a'.repeat(39) + '-', ' sk-' + 'a'.repeat(39) + '_']],
  [/AIza[A-Za-z0-9_-]{35}/g.source, ['AIza' + 'a'.repeat(34) + ' ', 'AIza' + 'a'.repeat(35) + 'a', 'AIza', 'AIza-AIza-']],
  [JWT_PATTERN, [
    'eyJ-', 'eyJaaaaaaaa-', '-eyJaaaaaaaa', 'eyJaaaaaaaa.', 'eyJaaaaaaaa.bbbbbbbb-', 'eyJaaaaaaaa.bbbbbbbb.ccccccc-',
    'eyJaaaaaaaa.bbbbbbbb.', 'eyJaaaaaaa.', 'a.b.c.', '.eyJaaaaaaaa', 'eyJaaaaaaaa.eyJaaaaaaaa-',
  ]],
  [/https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/\d+\/[A-Za-z0-9_-]{20,}/g.source, [
    'https://discord.com/api/webhooks/' + '1'.repeat(30), 'https://discord.com/api/webhooks/1/' + 'a'.repeat(19) + ' ',
    'https://discord.com/api/', 'https://discord.com/api/v1/', 'https://discord.com/api/webhooks/',
    'https://discordapp.com/api/v1/webhooks/12/abc ', 'https://ptb.discord.com/api/webhooks/', 'https://',
  ]],
  [/ghp_[A-Za-z0-9]{36,}/g.source, [
    'ghp_', 'ghp_' + 'a'.repeat(35) + ' ', 'ghp_' + 'a'.repeat(37),
    'ghp_' + 'a'.repeat(36) + '_', 'xghp_' + 'a'.repeat(36),
    'ghp_' + 'a'.repeat(35) + '-', 'ghp_' + 'a'.repeat(36) + ' ',
  ]],
  [/sk-or-(?:v\d+-)?[A-Za-z0-9_-]{32,}/g.source, ['sk-or-v1-' + 'a'.repeat(31) + ' ', 'sk-or-', ' sk-or-v1-' + 'a-'.repeat(15), 'sk-or-v1-v1-v1-v1-', 'sk-or-v' + '9'.repeat(40)]],
  // #9396: the PEM private-key block. Many BEGIN markers and no END, a label run at and past its
  // bound, a body that keeps going with single dashes, the newline-escaped form, a truncated END.
  [API_KEY_PATTERNS.find((p) => p.source?.startsWith('-----BEGIN ')).source, [
    dashes('BEGIN PRIVATE KEY'), dashes('BEGIN PRIVATE KEY') + ' ' + '\n', dashes('BEGIN PRIVATE KEY') + ' ' + 'A'.repeat(64) + '\n',
    dashes('BEGIN PRIVATE KEY') + ' ' + '\\n' + 'A'.repeat(64) + '\\n', dashes('BEGIN PRIVATE KEY') + ' ' + 'a-b-c-', dashes('BEGIN PRIVATE KEY') + ' ' + '-',
    dashes('BEGIN PRIVATE KEY') + ' ' + 'A'.repeat(64) + '\n' + dashes('END PRIVATE KEY') + '\n',
    dashes('BEGIN PRIVATE KEY') + ' ' + 'A'.repeat(64) + '\n' + dashes('END PRIVATE KEY').slice(0, 20),
    dashes('BEGIN PRIVATE KEY') + dashes('END PRIVATE KEY') + dashes('BEGIN PRIVATE KEY'),
    dashes('BEGIN PRIVATE KEY') + ' ' + 'A-', dashes('BEGIN PRIVATE KEY') + ' ' + 'A--', dashes('BEGIN PRIVATE KEY') + ' ' + 'A---',
    dashes('BEGIN PRIVATE KEY') + ' ' + 'A----', dashes('BEGIN PRIVATE KEY') + ' ' + 'A-----', dashes('BEGIN PRIVATE KEY') + ' ' + 'a-b--c---d----e',
    dashes('BEGIN PRIVATE KEY') + ' ' + '----A', '----', '-----', '------',
    dashes('BEGIN PRIVATE KEY') + ' ' + 'a-'.repeat(5000), dashes('BEGIN PRIVATE KEY') + ' ' + 'a----'.repeat(2000),
    dashes('BEGIN PRIVATE KEY') + ' ' + 'a----- b\n', dashes('BEGIN PRIVATE KEY') + ' ' + 'a------END ', dashes('BEGIN PRIVATE KEY') + ' ' + '-----END ',
    dashes('BEGIN PRIVATE KEY') + ' ' + '-----BEGIN ', dashes('BEGIN PRIVATE KEY') + ' ' + '-----ENDX',
    '-----BEGIN ' + 'A1'.repeat(20), '-----BEGIN ' + '1'.repeat(300), '-----BEGIN ' + 'A1 '.repeat(100), '-----BEGIN ' + '1'.repeat(39) + ' PRIVATE KEY',
    "if (k.includes('" + dashes('BEGIN PRIVATE KEY') + "')) { return 1 }\n", '`' + dashes('BEGIN PRIVATE KEY') + '` and ', dashes('BEGIN PRIVATE KEY') + '\\' + 'n' + 'A'.repeat(70),
    '-----BEGIN ', '-----BEGIN ' + 'A'.repeat(40), '-----BEGIN ' + 'A'.repeat(300), '-----BEGIN ' + ' '.repeat(300),
    '-----BEGIN ' + 'A'.repeat(39) + ' PRIVATE KEY', '-----BEGIN ' + 'A'.repeat(41) + ' PRIVATE KEY-----',
    '-----BEGIN -----BEGIN ', '-----BEGIN PRIVATE KEY BLOCK', '-----BEGIN PRIVATE KEY BLOCK-----',
    '-----BEGIN PRIVATE PRIVATE KEY', '-----BEGIN PRIVATE KEY PRIVATE KEY', '------BEGIN PRIVATE KEY----',
  ]],
]

// The child reads its input from stdin, times each case, and reports one JSON line per event.
const CHILD_SOURCE = `
  import { readFileSync } from 'node:fs'
  const { moduleUrl, loggerUrl, cases, sizes, repeats } = JSON.parse(readFileSync(0, 'utf8'))
  const { redactValue } = await import(moduleUrl)
  const { redactSensitivePreservingEscapes } = await import(loggerUrl)
  const say = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
  for (const { label, fragment, fn } of cases) {
    const run = fn === 'escapes' ? redactSensitivePreservingEscapes : redactValue
    for (const size of sizes) {
      const text = fragment.repeat(Math.ceil(size / fragment.length)).slice(0, size)
      say({ begin: label, size })
      // CPU time (user + system), not wall clock: a host that does not schedule the child
      // inflates the wall time of a linear scan 20x (#9376), but not the CPU it burns. The
      // child runs one case at a time, so the delta covers only run(text).
      let ms = Infinity
      for (let i = 0; i < repeats; i++) {
        const started = process.cpuUsage()
        run(text)
        const cpu = process.cpuUsage(started)
        ms = Math.min(ms, (cpu.user + cpu.system) / 1e3)
      }
      say({ label, size, ms })
    }
  }
  say({ done: true })
`

/**
 * Run every case in a child process; a case that outlives its deadline gets the child
 * killed and is reported. A process can be killed in the middle of a long match, which a
 * worker thread cannot reliably be.
 */
function timeCases(cases, { deadlineMs = CASE_DEADLINE_MS, source = CHILD_SOURCE, repeats = 1 } = {}) {
  return new Promise((resolve) => {
    const results = []
    const child = spawn(process.execPath, ['--input-type=module', '-e', source], { stdio: ['pipe', 'pipe', 'inherit'] })
    let timer
    let current = 'startup: no event before the first case began'
    let settled = false
    const finish = (stuck) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.kill('SIGKILL')
      resolve({ results, stuck })
    }
    const arm = () => {
      clearTimeout(timer)
      timer = setTimeout(() => finish(current), deadlineMs)
    }
    arm()
    child.stdin.on('error', () => {}) // a child that never reads its input
    child.stdin.end(JSON.stringify({
      moduleUrl: new URL('../src/redaction.js', import.meta.url).href,
      loggerUrl: new URL('../src/logger.js', import.meta.url).href,
      cases,
      sizes: SIZES,
      repeats,
    }))
    createInterface({ input: child.stdout }).on('line', (line) => {
      const m = JSON.parse(line)
      if (m.done) return finish(null)
      if (m.begin) current = `${m.begin} @ ${m.size}`
      else results.push(m)
      arm()
    })
    child.on('error', (err) => finish(`child error: ${err.message}`))
    child.on('exit', (code) => finish(settled ? null : `child exited with ${code} before finishing`))
  })
}

/** One array of times per case, in SIZES order. Fails when a case stalled or did not report every size. */
function timesByCase(cases, { results, stuck }) {
  assert.equal(stuck, null, `a case did not finish within ${CASE_DEADLINE_MS} ms: ${stuck}`)
  assert.equal(results.length, cases.length * SIZES.length, 'every case reports a time at every size')
  return cases.map((_, i) => results.slice(i * SIZES.length, (i + 1) * SIZES.length).map((r) => r.ms))
}

async function assertLinear(cases, time = timeCases) {
  const check = (subset, times, isSlow) => {
    const slow = subset.flatMap((c, i) => isSlow(times[i]) ? [`${c.label} = ${times[i].map((ms) => ms.toFixed(0)).join(', ')} ms`] : [])
    assert.ok(slow.length === 0, `too slow at ${SIZES.join(', ')} characters: ${slow.join('; ')}`)
  }
  const first = timesByCase(cases, await time(cases))
  check(cases, first, (ms) => Math.max(...ms) > BUDGET_MS)
  const retimed = cases.filter((_, i) => Math.max(...first[i]) > RETIME_MS)
  if (retimed.length === 0) return
  check(retimed, timesByCase(retimed, await time(retimed, { repeats: RETIMES })), ([, at64K, at256K]) => at256K > MAX_GROWTH * Math.max(at64K, CLOCK_STEP_MS))
}

describe('redaction time is linear in the length of the input', () => {
  it('a case is judged by its own growth once it is timed again', async () => {
    const cases = [{ label: 'same' }, { label: 'same' }]
    const timer = (...runs) => async (subset) => {
      const run = runs.shift()
      assert.equal(run.length, subset.length, 'only the slow cases are timed again')
      return { stuck: null, results: run.flat().map((ms) => ({ ms })) }
    }
    await assertLinear(cases, timer([[0, 1, 20], [0, 1, 20]]))
    await assertLinear(cases, timer([[0, 1, 20], [1, 5, 240]], [[6, 50, 200]]))
    await assertLinear(cases, timer([[0, 1, 20], [0, 0, 240]], [[0, 0, 31]]))
    await assert.rejects(assertLinear(cases, timer([[6, 50, 240], [0, 15, 240]], [[6, 50, 200], [0, 14, 190]])), /too slow.*same = 0, 14, 190 ms/)
    await assert.rejects(assertLinear(cases, timer([[6, 50, 200], [40, 300, 1_001]])), /too slow/)
  })

  it('the grammar table covers every pattern, and only patterns that exist', () => {
    const covered = new Set(GRAMMAR.map(([pattern]) => pattern))
    for (const pattern of [...SENSITIVE_PATTERNS, ...API_KEY_PATTERNS]) {
      assert.ok(covered.has(pattern.source ?? pattern), `no adversarial fragments for pattern ${String(pattern.source || pattern)}`)
    }
    const known = new Set([...SENSITIVE_PATTERNS, ...API_KEY_PATTERNS].map((p) => p.source ?? p))
    for (const pattern of covered) assert.ok(known.has(pattern), 'a table entry names a pattern that is not exported')
  })

  it('redactValue finishes every adversarial 8 KiB, 64 KiB and 256 KiB input in bounded time', { timeout: 120_000 }, async () => {
    const cases = []
    for (const [, fragments] of GRAMMAR) {
      for (const fragment of fragments) cases.push({ label: JSON.stringify(fragment.length > 40 ? fragment.slice(0, 37) + '...' : fragment), fragment })
    }
    await assertLinear(cases)
  })

  it('glued shapes and repeated JWT candidates stay bounded', { timeout: 60_000 }, async () => {
    const cases = [
      { label: 'PEM plus API consuming interior END', fragment: dashes('BEGIN PRIVATE KEY') + '\nbody\n' + 'sk-ant-api03-' + 'a'.repeat(44) + dashes('END CERTIFICATE') + '\nsynthetic-tail\n' },
      { label: 'PEM plus API consuming interior BEGIN', fragment: dashes('BEGIN PRIVATE KEY') + '\nbody\n' + 'AIza' + 'a'.repeat(32) + dashes('BEGIN CERTIFICATE') + '\nsynthetic-tail\n' },
      { label: 'dash-joined', fragment: 'eyJ-' },
      { label: 'glued generic keys', fragment: 'sk-' + 'a'.repeat(40) },
      { label: 'glued Google keys', fragment: 'AIza' + 'b'.repeat(35) },
      { label: 'glued JWTs', fragment: 'eyJ' + 'h'.repeat(8) + '.' + 'p'.repeat(8) + '.' + 's'.repeat(8) },
      { label: 'JWT signature candidates', fragment: 'eyJ' + 'h'.repeat(8) + '.' + 'p'.repeat(8) + '.' + 'eyJ'.repeat(2000) },
    ]
    await assertLinear(cases)
  })

  it('the harness fails a child that never starts, and one that reports nothing', async () => {
    const cases = [{ label: 'x', fragment: 'x' }]
    const stalled = await timeCases(cases, { deadlineMs: 400, source: 'setInterval(() => {}, 1000)' })
    assert.ok(typeof stalled.stuck === 'string' && stalled.stuck.startsWith('startup'), `startup stall reported: ${stalled.stuck}`)
    assert.throws(() => timesByCase(cases, stalled))
    const empty = await timeCases(cases, { source: "process.stdout.write('{\"done\":true}\\n')" })
    assert.equal(empty.results.length, 0)
    assert.throws(() => timesByCase(cases, empty), /every case reports a time/)
  })
})

describe('the escape-aware pass is linear too', () => {
  const FRAGMENTS = [
    'a', 'word ', 'a\x1b[1m', '\x1b[', '\x1b]', '\x1b]title\x07', '\x01', 'sk-ant-api03-' + 'A'.repeat(20) + '\x1b[1m',
    'token=abc\x1b[0mdefghij ', 'eyJ-', '\x1b[0;1;' + '1;'.repeat(30),
    'a://user@team:demo\x1b[31m@pass@host ', '//user@team:demo\x1b[31m@pass@host ',
    'a://user:' + '@'.repeat(4096) + 'host ', '//'.repeat(4096) + 'user:demo@host ',
  ]

  it('finishes every 8 KiB, 64 KiB and 256 KiB input in bounded time', { timeout: 120_000 }, async () => {
    const cases = FRAGMENTS.map((fragment) => ({ label: JSON.stringify(fragment.slice(0, 30)), fragment, fn: 'escapes' }))
    await assertLinear(cases)
  })

  // Independent oracle: non-sticky escape stripping and exhaustive overlapping API starts on short inputs.
  const ESCAPE = new RegExp(
    ['\\x1b\\[[0-9;?]*[\\x40-\\x7E]', '\\x1b\\][^\\x07\\x1b]*(?:\\x07|\\x1b\\\\)', '\\x1bO.', '\\x1b[=>cN]', '[\\x00-\\x08\\x0b-\\x1f\\x7f]'].join('|'),
    'g',
  )
  function referencePreservingEscapes(s, fill = 'X') {
    let stripped = ''
    const map = []
    let i = 0
    while (i < s.length) {
      ESCAPE.lastIndex = i
      const m = ESCAPE.exec(s)
      if (m && m.index === i) { i += m[0].length || 1; continue }
      stripped += s[i]
      map.push(i)
      i++
    }
    const chars = s.split('')
    let changed = false
    for (const pattern of [...SENSITIVE_PATTERNS, ...API_KEY_PATTERNS]) {
      pattern.lastIndex = 0
      let match
      while ((match = pattern.exec(stripped)) !== null) {
        for (let k = match.index; k < match.index + match[0].length; k++) chars[map[k]] = fill
        changed = true
        if (API_KEY_PATTERNS.includes(pattern)) pattern.lastIndex = match.index + 1
        else if (match[0].length === 0) pattern.lastIndex++
      }
    }
    return changed ? chars.join('') : s
  }

  it('matches the overlap oracle on random text with escapes inside tokens', () => {
    const atoms = [
      'sk-ant-api03-', 'A'.repeat(20), 'A'.repeat(30), '\x1b[1m', '\x1b[0;31m', '\x1b]0;t\x07', '\x1b]x\x1b\\', '\x1bOA', '\x1b=', '\x01', '\x7f',
      ' ', '\n', '\t', 'token=', 'abcdefghij', 'eyJaaaaaaaa.bbbbbbbb.cccccccc', 'Bearer ', '\x1b', '\x1b[', '\x1b]', 'x', '"',
    ]
    let seed = 8451
    const next = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32
    let changedCount = 0
    for (let i = 0; i < 6000; i++) {
      let text = ''
      for (let j = 1 + Math.floor(next() * 12); j > 0; j--) text += atoms[Math.floor(next() * atoms.length)]
      const expected = referencePreservingEscapes(text)
      if (expected !== text) changedCount++
      assert.ok(redactSensitivePreservingEscapes(text) === expected, `differs for ${JSON.stringify(text)}`)
      assert.ok(redactSensitivePreservingEscapes(text, '\uE000') === referencePreservingEscapes(text, '\uE000'), `differs (fill) for ${JSON.stringify(text)}`)
    }
    assert.ok(changedCount > 500, 'the generator produces redactable text often enough to compare')
  })
})

describe('the JWT matcher reports the spans of the boundary-free regular expression', () => {
  const LEGACY = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g
  const JWT = 'eyJ' + 'h'.repeat(32) + '.' + 'p'.repeat(27) + '.' + 's'.repeat(20)

  it('redacts a token on its own, after a dash, and in the middle of a sentence', () => {
    assert.equal(redactValue(JWT), '[REDACTED]')
    assert.equal(redactValue('abc-eyJaaaaaaaa.bbbbbbbb.cccccccc tail'), 'abc-[REDACTED] tail')
    assert.equal(redactValue(`header ${JWT} trailer`), 'header [REDACTED] trailer')
    assert.equal(redactValue(`${JWT} ${JWT}`), '[REDACTED] [REDACTED]')
  })

  it('leaves alone what has too few segments or characters', () => {
    for (const text of [
      'eyJaaaaaaa.bbbbbbbb.cccccccc', // header segment of 7
      'eyJaaaaaaaa.bbbbbbb.cccccccc', // payload of 7
      'eyJaaaaaaaa.bbbbbbbb.ccccccc', // signature of 7
      'eyJaaaaaaaa.bbbbbbbb', // two segments
      'eyJaaaaaaaa..bbbbbbbb.cccccccc', // empty segment
    ]) {
      assert.equal(redactValue(text), text)
    }
  })

  it('redacts a token whose segments are far longer than any bound', () => {
    const long = `eyJ${'a'.repeat(50_000)}.${'b'.repeat(50_000)}.${'c'.repeat(50_000)}`
    assert.equal(redactValue(`x ${long} y`), 'x [REDACTED] y')
  })

  it('agrees with the regular expression on random text, for replace and for the exec loop', () => {
    const atoms = ['eyJ', 'a', 'aaaaaaaa', 'bbbbbbbbb', '.', '-', '_', ' ', 'x', '!', 'eyJaaaaaaaa.bbbbbbbb.cccccccc', 'Z', '0', '..', 'e', 'y', 'J']
    let seed = 20_261_008
    const next = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32
    let withMatch = 0
    for (let i = 0; i < 20_000; i++) {
      let text = ''
      for (let j = 1 + Math.floor(next() * 14); j > 0; j--) text += atoms[Math.floor(next() * atoms.length)]
      const expected = text.replace(LEGACY, '[R]')
      if (expected !== text) withMatch++
      assert.ok(text.replace(JWT_PATTERN, '[R]') === expected, `replace differs for ${JSON.stringify(text)}`)
      const spans = (re) => {
        re.lastIndex = 0
        const out = []
        for (let m = re.exec(text); m; m = re.exec(text)) out.push(`${m.index}:${m[0]}`)
        return out.join('|')
      }
      assert.ok(spans(JWT_PATTERN) === spans(LEGACY), `exec loop differs for ${JSON.stringify(text)}`)
    }
    assert.ok(withMatch > 1000, 'the generator produces matching text often enough to compare')
  })
})

describe('the cut follows redaction, never precedes it', () => {
  const ANT_KEY = 'sk-ant-api03-' + 'A'.repeat(60)
  const shown = (out) => out.command ?? out.summary

  it('a long value is cut to the broadcast cap and marked, in bounded time', () => {
    const input = { command: 'word '.repeat(1_600_000) }
    const { value: out, ms } = cpuMs(() => sanitizeToolInput(input))
    // The cut value no longer fits the broadcast cap once serialized, so the whole input is summarized.
    assert.equal(out._truncated, true)
    assert.ok(out.summary.endsWith('... [truncated]'), 'marked as cut')
    assert.ok(out.summary.length <= MAX_INPUT_CHARS + 20, 'cut to the cap')
    // DISPOSITION (#9501): CONTRACT. A redaction pass that went super-linear on this input
    // returns the same cut value, only after far more work, so the work is the only observable.
    // `ms` is this process's CPU time (cpuMs), not wall clock, so a starved host does not
    // inflate it.
    assert.ok(ms < BUDGET_MS, `took ${ms.toFixed(0)} ms`)
  })

  it('keys that shrink the text do not let a token at the old scan edge through', () => {
    const prefix = `${ANT_KEY} `.repeat(50)
    const text = `${prefix}${'x'.repeat(12_272 - prefix.length)} eyJaaaaaaaa.bbbbbbbb.cccccccc tail`
    const out = shown(sanitizeToolInput({ command: text }))
    assert.ok(!out.includes('eyJ'), 'no part of the token is shown')
    assert.ok(!out.includes('sk-ant'), 'no part of a key is shown')
    assert.ok(out.includes('[REDACTED] tail'))
  })

  it('a token with a 3 KiB payload that straddles the cap is redacted whole', () => {
    const token = `eyJ${'H'.repeat(33)}.eyJ${'P'.repeat(3000)}.${'S'.repeat(43)}`
    const out = shown(sanitizeToolInput({ command: `${'k'.repeat(MAX_INPUT_CHARS - 31)} ${token} tail` }))
    assert.ok(!out.includes('eyJ'), 'no part of the token is shown')
    assert.ok(!out.includes('PPPP'))
  })

  it('a quoted secret that contains a space and straddles the cap is redacted whole', () => {
    const out = shown(sanitizeToolInput({ command: `${'x'.repeat(MAX_INPUT_CHARS - 25)} password="secret phrase extends past limit" tail` }))
    assert.ok(!out.includes('secret'), 'no part of the value is shown')
  })

  it('a value within the cap is returned exactly as before', () => {
    const value = `${'a'.repeat(100)} ${ANT_KEY} tail`
    assert.equal(sanitizeToolInput({ command: value }).command, `${'a'.repeat(100)} [REDACTED] tail`)
  })

  it('text past the admission ceiling is the one case that loses its tail first, and says so', () => {
    const out = sanitizeToolInput({ command: `sk-ant-api03-${'A'.repeat(REDACT_ADMISSION_MAX + 10)}` })
    assert.equal(out.command, '... [truncated]')
  })
})

describe('no input throws out of redaction, and a huge run is masked (#9396)', () => {
  const BS = '\\'
  // Just under the admission ceiling, so the whole text is scanned (no cut to whitespace first).
  const RUN = REDACT_ADMISSION_MAX - 64
  const noBackslashRun = (out) => !String(out).includes(BS.repeat(16))
  const openers = {
    'double quotes': 'token="',
    'single quotes': "token='",
    'a $-quoted string': "token=$'",
    'escaped quotes': 'token=\\"',
  }
  // Runs fn and fails if the guard, rather than the pattern, produced its result: the guard says so, once, with
  // a process warning. A warning an earlier test caused is delivered on a later tick, so let it go by first.
  const settle = () => new Promise((resolve) => setImmediate(() => setImmediate(resolve)))
  const noFallback = async (fn) => {
    await settle()
    resetRedactionFallbackWarningForTest()
    const seen = []
    const onWarning = (w) => { if (w.code === 'CHROXY_REDACT_FALLBACK') seen.push(w) }
    process.on('warning', onWarning)
    try {
      fn()
      await settle()
    } finally {
      process.off('warning', onWarning)
      resetRedactionFallbackWarningForTest()
    }
    assert.equal(seen.length, 0, 'the guard answered, not the pattern: the iteration bound did not hold')
  }

  for (const [name, open] of Object.entries(openers)) {
    it(`a 4 MiB run of backslashes after ${name} returns, with none of the run left (redactValue, redactBounded, sanitizeToolInput)`, async () => {
      const text = open + BS.repeat(RUN)
      await noFallback(() => {
        // The exact shape of the BOUNDED path: the key and its separator, then the marker. The guard's
        // fallback is a bare `[REDACTED]` with no key, and it also warns, which noFallback checks.
        assert.equal(redactValue(text), 'token= [REDACTED]')
        assert.equal(redactBounded(text), 'token= [REDACTED]')
        const out = sanitizeToolInput({ command: text })
        assert.ok(noBackslashRun(out.command ?? out.summary), 'no run in the broadcast input')
      })
    })
  }

  it('a 4 MiB PEM body with a dash every fifth character returns, redacted whole', async () => {
    const text = `${'-----'}BEGIN PRIVATE KEY${'-----'}\n${'a----'.repeat(Math.floor(RUN / 5))}`
    await noFallback(() => {
      assert.equal(redactValue(text), '[REDACTED]')
      assert.equal(redactBounded(text), '[REDACTED]')
      const out = sanitizeToolInput({ command: text })
      assert.ok(!String(out.command ?? out.summary).includes('a----a----'))
    })
  })

  it('a 4 MiB PEM body of nothing but dashes returns, redacted whole, without the guard', async () => {
    // One dash per loop iteration: the densest body, and the one that exhausts the engine's stack if the
    // dash loop is not bounded (the redacted output is the same marker either way; only the warning differs).
    const text = `${'-----'}BEGIN PRIVATE KEY${'-----'}\n${'-'.repeat(RUN)}`
    await noFallback(() => {
      assert.equal(redactValue(text), '[REDACTED]')
      assert.equal(redactBounded(text), '[REDACTED]')
      const out = sanitizeToolInput({ command: text })
      assert.ok(!String(out.command ?? out.summary).includes('-----------'))
    })
  })

  it('a value with ESC_MAX escapes is redacted whole; one with ten more goes to the end of its line', async () => {
    const ESC_MAX = 65536
    const esc = BS + 'n'
    await noFallback(() => {
      assert.equal(redactValue(`password="${esc.repeat(ESC_MAX)}" tail`), 'password= [REDACTED] tail')
      // Past the bound the value cannot be told from its end: the rest of the line is redacted with it,
      // closing quote and ' tail' included, and the next line is untouched.
      assert.equal(redactValue(`password="${esc.repeat(ESC_MAX + 10)}" tail\nnext`), 'password= [REDACTED]\nnext')
    })
  })

  it('the first branch takes ESC_MAX + 1 escapes when the first unit is an escape, and ESC_MAX when it is not', async () => {
    const ESC_MAX = 65536
    const esc = BS + 'n'
    await noFallback(() => {
      // Escape first: the mandatory first unit is one escape, then ESC_MAX more.
      assert.equal(redactValue(`password="${esc.repeat(ESC_MAX + 1)}" tail`), 'password= [REDACTED] tail')
      assert.equal(redactValue(`password="${esc.repeat(ESC_MAX + 2)}" tail`), 'password= [REDACTED]')
      // Plain first: ESC_MAX escapes after it.
      assert.equal(redactValue(`password="a${esc.repeat(ESC_MAX)}" tail`), 'password= [REDACTED] tail')
      assert.equal(redactValue(`password="a${esc.repeat(ESC_MAX + 1)}" tail`), 'password= [REDACTED]')
    })
  })

  it('a PEM body with more than the dash bound is redacted to the end of the input', () => {
    const text = `${'-----'}BEGIN PRIVATE KEY${'-----'}\n${'a-'.repeat(5000)}\nmore text`
    assert.equal(redactValue(text), '[REDACTED]')
  })

  it('a non-string is masked without using the one warning a real failure needs', async () => {
    const pattern = SENSITIVE_PATTERNS[1]
    await settle()
    resetRedactionFallbackWarningForTest()
    const seen = []
    const onWarning = (w) => { if (w.code === 'CHROXY_REDACT_FALLBACK') seen.push(w) }
    process.on('warning', onWarning)
    try {
      for (const value of [undefined, null, 42, {}]) assert.equal(redactValue(value), '[REDACTED]')
      await settle()
      assert.equal(seen.length, 0, 'a non-string is not a failure of the regex engine')
      Object.defineProperty(pattern, 'exec', { configurable: true, value() { throw new RangeError('Maximum call stack size exceeded') } })
      try {
        assert.equal(redactValue('anything at all'), '[REDACTED]')
      } finally {
        delete pattern.exec
      }
      await settle()
      assert.equal(seen.length, 1, 'a real throw afterwards still warns')
    } finally {
      process.off('warning', onWarning)
      resetRedactionFallbackWarningForTest()
    }
  })

  it('redactValue masks everything when a pattern throws', () => {
    const pattern = SENSITIVE_PATTERNS[1]
    Object.defineProperty(pattern, 'exec', { configurable: true, value() { throw new RangeError('Maximum call stack size exceeded') } })
    try {
      assert.equal(redactValue('anything at all'), '[REDACTED]')
    } finally {
      delete pattern.exec
    }
    assert.equal(redactValue('Bearer abcdefgh12345'), 'Bearer [REDACTED]', 'the pattern works again')
  })

  it('a fallback says so once: one process warning with a code and the error name only, none for the second', async () => {
    const warnings = []
    const onWarning = (w) => warnings.push(w)
    const pattern = SENSITIVE_PATTERNS[1]
    const forceThrow = () => {
      Object.defineProperty(pattern, 'exec', { configurable: true, value() { throw new RangeError('secret-looking message abcdefgh12345') } })
      try {
        return redactValue('input holding secret=abcdefgh12345')
      } finally {
        delete pattern.exec
      }
    }
    const settle = () => new Promise((resolve) => setImmediate(() => setImmediate(resolve)))
    // A warning an earlier test caused is delivered on a later tick: let it go by before listening.
    await settle()
    resetRedactionFallbackWarningForTest()
    process.on('warning', onWarning)
    try {
      assert.equal(forceThrow(), '[REDACTED]')
      await settle()
      const ours = () => warnings.filter((w) => w.code === 'CHROXY_REDACT_FALLBACK')
      assert.equal(ours().length, 1)
      assert.equal(ours()[0].detail, 'RangeError')
      assert.equal(ours()[0].message, 'redaction fell back to a full mask')
      assert.ok(!JSON.stringify([ours()[0].message, ours()[0].detail, ours()[0].stack]).includes('abcdefgh12345'), 'neither the input nor the error message is in it')
      assert.equal(forceThrow(), '[REDACTED]')
      await settle()
      assert.equal(ours().length, 1, 'the second fallback is silent')
    } finally {
      process.off('warning', onWarning)
      resetRedactionFallbackWarningForTest()
    }
  })

  it('the logger pass says so too, through the same once flag', async () => {
    const warnings = []
    const onWarning = (w) => warnings.push(w)
    const pattern = API_KEY_PATTERNS[0]
    await new Promise((resolve) => setImmediate(() => setImmediate(resolve)))
    resetRedactionFallbackWarningForTest()
    process.on('warning', onWarning)
    Object.defineProperty(pattern, 'exec', { configurable: true, value() { throw new RangeError('Maximum call stack size exceeded') } })
    try {
      redactSensitivePreservingEscapes('some text')
      await new Promise((resolve) => setImmediate(() => setImmediate(resolve)))
      assert.equal(warnings.filter((w) => w.code === 'CHROXY_REDACT_FALLBACK').length, 1)
    } finally {
      delete pattern.exec
      process.off('warning', onWarning)
      resetRedactionFallbackWarningForTest()
    }
  })

  it('the escape-aware pass masks every character, keeps the escapes and the length, when a pattern throws', () => {
    const pattern = API_KEY_PATTERNS[0]
    const input = 'ab\x1b[0mcd ef'
    Object.defineProperty(pattern, 'exec', { configurable: true, value() { throw new RangeError('Maximum call stack size exceeded') } })
    let out
    try {
      out = redactSensitivePreservingEscapes(input)
    } finally {
      delete pattern.exec
    }
    assert.equal(out.length, input.length)
    assert.ok(out.includes('\x1b[0m'), 'the escape bytes stay')
    assert.ok(!/[a-f]/.test(out.replace('\x1b[0m', '')), 'every other character is masked')
    assert.equal(redactSensitivePreservingEscapes('token=abcdefgh12345'), 'XXXXXXXXXXXXXXXXXXX', 'the pass works again')
  })
})

describe('redactBounded and scanWindow', () => {
  const ANT_KEY = 'sk-ant-api03-' + 'A'.repeat(60)

  it('redacts all of a text that is within the ceiling, whatever its length', () => {
    const text = `${'word '.repeat(5000)}${ANT_KEY} tail`
    assert.equal(redactBounded(text, REDACT_ADMISSION_MAX), `${'word '.repeat(5000)}[REDACTED] tail`)
  })

  it('coerces a non-string, and returns nothing for nothing', () => {
    assert.equal(redactBounded(undefined), '')
    assert.equal(redactBounded(null), '')
    assert.equal(redactBounded(12345), '12345')
  })

  it('past the ceiling, drops the tail at whitespace and the last 2 KiB, so no piece of a key is kept', () => {
    // The key starts 20 characters before the ceiling: a plain cut would leave "sk-ant-api03-AAAAA".
    const pad = 'w '.repeat((REDACT_ADMISSION_MAX - 20) / 2)
    const cut = redactBounded(`${pad}${ANT_KEY} tail`)
    assert.ok(!cut.includes('sk-ant'), cut.slice(-40))
    assert.equal(cut, pad.slice(0, pad.length - 1 - REDACT_SCAN_MARGIN))
  })

  it('past the ceiling, drops a run that has no whitespace rather than half-keeping it', () => {
    assert.equal(redactBounded(`sk-ant-api03-${'A'.repeat(REDACT_ADMISSION_MAX + 10)}`), '')
  })

  it('a maximum is an output budget: the result is redacted whole, then sliced to it', () => {
    const text = `${ANT_KEY} ${'w '.repeat(5000)}`
    assert.equal(redactBounded(text, 30), '[REDACTED] w w w w w w w w w w')
    assert.equal(redactBounded(text, 100000), `[REDACTED] ${'w '.repeat(5000)}`)
  })

  it('clipRedacted keeps at most max characters less the final 2 KiB, then the marker', () => {
    assert.equal(clipRedacted('a'.repeat(10_000), 5000, '[m]'), 'a'.repeat(5000 - REDACT_SCAN_MARGIN) + '[m]')
    assert.equal(clipRedacted('a'.repeat(1000), 5000, '[m]'), '[m]')
    assert.equal(clipRedacted('abc', 2), '')
  })

  it('reports whether the tail was discarded', () => {
    assert.deepEqual(redactWhole('short', 100), { text: 'short', clipped: false })
    assert.deepEqual(redactWhole(`${'w'.repeat(90)} ${'z'.repeat(50)}`, 100), { text: 'w'.repeat(90), clipped: true })
  })

  it('scanWindow keeps text within the bound whole and backs up to whitespace past it', () => {
    assert.deepEqual(scanWindow('abc', 10), { text: 'abc', clipped: false })
    assert.deepEqual(scanWindow('ab cd\tef\ngh', 8), { text: 'ab cd', clipped: true })
    assert.deepEqual(scanWindow(`ab cd${'e'.repeat(50)}`, 20), { text: 'ab', clipped: true })
    assert.deepEqual(scanWindow('e'.repeat(50), 20), { text: '', clipped: true })
    assert.deepEqual(scanWindow('ab\rcd' + 'e'.repeat(50), 20), { text: 'ab', clipped: true })
  })
})

describe('error text keeps the redaction whole', () => {
  it('a quoted secret with a space that straddles the message budget is redacted before the cut', () => {
    const text = `${'x'.repeat(ERROR_TEXT_MAX - 25)} password="secret phrase extends past limit" trailing`
    const out = redactAndClip(text, ERROR_TEXT_MAX, '\n[truncated]')
    assert.ok(!out.includes('secret'), 'no part of the value is kept')
    assert.ok(out.endsWith('\n[truncated]'), 'marked as cut')
    assert.ok(out.length <= ERROR_TEXT_MAX)
  })

  it('a token that straddles the budget is redacted whole', () => {
    const token = `eyJ${'H'.repeat(33)}.eyJ${'P'.repeat(3000)}.${'S'.repeat(43)}`
    const out = redactAndClip(`${'k'.repeat(ERROR_TEXT_MAX - 31)} ${token} tail`, ERROR_TEXT_MAX, '\n[truncated]')
    assert.ok(!out.includes('eyJ'), 'no part of the token is kept')
  })
})

describe('the logger redacts the whole line, then cuts it', () => {
  function capture(message) {
    const entries = []
    const listener = (entry) => entries.push(entry)
    const quiet = mock.method(console, 'log', () => {})
    addLogListener(listener)
    try {
      createLogger('redaction-bounded-time').info(message)
    } finally {
      removeLogListener(listener)
      quiet.mock.restore()
    }
    return entries[0].message
  }
  const LIMIT = 64 * 1024

  it('a long line is cut to the line limit and marked, in bounded time', () => {
    const line = `before ${'word '.repeat(400_000)} after`
    const { value: out, ms } = cpuMs(() => capture(line))
    assert.ok(out.startsWith('before word word'), 'the start of the line is kept')
    assert.ok(out.endsWith('... [truncated]'), 'marked as cut')
    assert.equal(out.length, LIMIT - REDACT_SCAN_MARGIN + '... [truncated]'.length)
    // DISPOSITION (#9501): CONTRACT. Same as the sanitizeToolInput case above: CPU time of a
    // redact-then-cut pass over a 2 MB line; a super-linear pass returns the same text, only slower.
    assert.ok(ms < BUDGET_MS * 2, `took ${ms.toFixed(0)} ms`)
  })

  it('a quoted secret with a space that straddles the limit does not show', () => {
    const out = capture(`${'x'.repeat(LIMIT - 25)} password="secret phrase extends past limit" trailing`)
    assert.ok(!out.includes('secret'), 'no part of the value is shown')
    assert.ok(out.endsWith('... [truncated]'))
  })

  it('a long line with no whitespace keeps its beginning', () => {
    const out = capture(`prefix:${'a'.repeat(LIMIT + 100)}`)
    assert.ok(out.startsWith('prefix:aaaa'), out.slice(0, 20))
    assert.equal(out.length, LIMIT - REDACT_SCAN_MARGIN + '... [truncated]'.length, 'the beginning, less only the final 2 KiB')
  })

  it('secrets in the kept part of a long line are redacted', () => {
    const out = capture(`key ${'sk-ant-api03-' + 'B'.repeat(60)} ${'word '.repeat(40_000)}`)
    assert.ok(out.startsWith('key [REDACTED] word'), out.slice(0, 40))
    assert.ok(!out.includes('sk-ant'))
  })

  it('a line within the limit is logged whole', () => {
    const line = `token=abcdefghijkl ${'word '.repeat(1000)}`
    assert.equal(capture(line), `token= [REDACTED] ${'word '.repeat(1000)}`)
  })

  it('a line past the admission ceiling loses its tail first, and says so', () => {
    const out = capture(`head ${'word '.repeat(REDACT_ADMISSION_MAX / 5 + 10)}`)
    assert.ok(out.startsWith('head word'))
    assert.ok(out.endsWith('... [truncated]'))
  })
})

describe('a fragment at a cut is never shown', () => {
  const ANT_KEY = 'sk-ant-api03-' + 'A'.repeat(60)
  const MARKER = '... [truncated]'
  // One key as long as the admission ceiling allows, then a quoted value that holds a space: the
  // ceiling cuts inside the value, and what is left of it ends `password="secret`.
  const OVER_CEILING = `sk-ant-api03-${'A'.repeat(REDACT_ADMISSION_MAX - 40)} password="secret phrase extends past limit" trailing`
  const shown = (out) => out.command ?? out.summary
  const logged = (message) => {
    const entries = []
    const listener = (entry) => entries.push(entry)
    const quiet = mock.method(console, 'log', () => {})
    addLogListener(listener)
    try {
      createLogger('redaction-bounded-time').info(message)
    } finally {
      removeLogListener(listener)
      quiet.mock.restore()
    }
    return entries[0].message
  }

  it('a quoted value cut by the admission ceiling does not show, in tool input', () => {
    const out = shown(sanitizeToolInput({ command: OVER_CEILING }))
    assert.ok(!out.includes('secret'), out.slice(0, 80))
    assert.ok(out.endsWith(MARKER))
  })

  it('a quoted value cut by the admission ceiling does not show, in the logger', () => {
    const out = logged(OVER_CEILING)
    assert.ok(!out.includes('secret'), out.slice(0, 80))
    assert.ok(out.endsWith(MARKER))
  })

  it('a quoted value cut by the admission ceiling does not show, in error text', () => {
    const out = redactAndClip(OVER_CEILING, ERROR_TEXT_MAX, '\n[truncated]')
    assert.ok(!out.includes('secret'), out.slice(0, 80))
    assert.ok(out.endsWith('\n[truncated]'))
  })

  it('a quoted value cut by the admission ceiling does not show, in a described field', () => {
    const out = describeByNamedField({ command: OVER_CEILING })
    assert.ok(!out.includes('secret'), out.slice(0, 80))
  })

  it('a quoted value cut by the admission ceiling does not show, in the saved permission description', () => {
    const history = new SessionMessageHistory()
    history.recordHistory('s1', 'permission_outcome', { requestId: 'p', tool: 'Bash', description: OVER_CEILING, outcome: 'allowed' })
    const [entry] = history.getHistory('s1')
    assert.ok(!entry.description.includes('secret'), entry.description.slice(0, 80))
  })

  // #9396: a value longer than the old 1024-character bound that the ceiling cuts. The kept text of
  // `redactBounded` ends REDACT_SCAN_MARGIN before the window ends, so a body that is not redacted whole
  // shows up in it. The fixtures are built here: filler words with spaces (a quoted value may hold
  // spaces, which is where the ceiling cuts), and base64-ish lines.
  const LONG_BODY = Array.from({ length: 4000 }, (_, i) => `qz${i.toString(36)}v`).join(' ') // ~24 KB, more than the margin
  const straddleHead = (before) => 'x'.repeat(REDACT_ADMISSION_MAX - before)
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  const pemLine = (i) => Array.from({ length: 64 }, (_, j) => alphabet[(i * 7 + j * 13 + (i ^ j)) % 64]).join('')
  const PEM_LINES = Array.from({ length: 700 }, (_, i) => pemLine(i)) // ~45 KB, more than the margin
  const dashed = (label) => ['-----', label, '-----'].join('')

  for (const [name, open, close] of [
    ['double quotes', 'password="', '"'],
    ['a $-quoted string', "password=$'", "'"],
    ['single quotes', "password='", "'"],
    ['escaped quotes', 'password=\\"', '\\"'],
  ]) {
    it(`a long quoted value (${name}) cut by the admission ceiling does not show, from redactBounded`, () => {
      const text = `${straddleHead(3000)} ${open}${LONG_BODY}${close} trailing`
      const out = redactBounded(text)
      assert.ok(out.length > REDACT_ADMISSION_MAX - 10_000, 'the cut keeps nearly the whole ceiling')
      // Unredacted, the value would start 3000 characters before the cut and the kept text would show
      // its first thousand. Redacted, it is one marker, and the margin drops that marker with the text before it.
      assert.ok(!out.includes('qz'), out.slice(-80))
    })
  }

  it('a long quoted value in the kept part of a text past the admission ceiling does not show, in tool input, the logger and error text', () => {
    // The secret is at the start, inside every caller's budget (10 KiB, 16 KiB, 64 KiB, less the margin);
    // the padding after it takes the text past the ceiling, so admission clipping runs for each caller.
    const text = `password="${LONG_BODY}" ${'x '.repeat(REDACT_ADMISSION_MAX / 2)}trailing`
    assert.ok(text.length > REDACT_ADMISSION_MAX, 'the text is past the admission ceiling')
    const input = shown(sanitizeToolInput({ command: text }))
    assert.ok(!String(input).includes('qz'), String(input).slice(0, 60))
    assert.ok(String(input).includes('[REDACTED]'), 'the kept part shows the marker, so the value was inside it')
    const line = logged(text)
    assert.ok(!line.includes('qz'), line.slice(0, 60))
    assert.ok(line.includes('[REDACTED]'))
    const err = redactAndClip(text, ERROR_TEXT_MAX, '\n[truncated]')
    assert.ok(!err.includes('qz'), err.slice(0, 60))
    assert.ok(err.includes('[REDACTED]'))
  })

  // A lone backslash right where the window is cut: the cut falls at the last space, so a space after the
  // backslash puts the backslash last in the window. The value has to be in the KEPT part, so it is first.
  for (const [name, open] of [
    ['double quotes', 'password="'],
    ['single quotes', "password='"],
    ['a $-quoted string', "password=$'"],
    ['escaped quotes', 'password=\\"'],
  ]) {
    it(`a lone backslash at the cut does not defeat the end-of-input rule (${name})`, () => {
      const M = REDACT_ADMISSION_MAX
      // The value starts after a 5000-character lead, so it is redacted wherever the output is cut:
      // unredacted, its body would fill the kept text, which ends 2048 characters before the window does.
      const lead = `${'x'.repeat(5000)} `
      const body = 'qz '.repeat(M).slice(0, M - 2 - lead.length - open.length)
      const raw = `${lead}${open}${body}\\ tail`
      assert.equal(raw[M - 2], '\\')
      assert.equal(raw[M - 1], ' ')
      const out = redactBounded(raw)
      assert.ok(out.length > 100, 'something is kept')
      assert.ok(!out.includes('qz'), out.slice(0, 60))
      // The same text cut by hand, as the other callers see it.
      assert.ok(!redactValue(raw.slice(0, 20_000).replace(/ [^ ]*$/, '') + '\\').includes('qz'))
    })
  }

  it('a PEM block with real newlines cut by the admission ceiling does not show', () => {
    const text = `${straddleHead(20_000)}\n${dashed('BEGIN PRIVATE KEY')}\n${PEM_LINES.join('\n')}\n${dashed('END PRIVATE KEY')}\ntrailing`
    const out = redactBounded(text)
    assert.ok(out.length > REDACT_ADMISSION_MAX - 40_000, 'the cut keeps the text in front of the block')
    for (const i of [0, 1, 100, 300, 500]) assert.ok(!out.includes(PEM_LINES[i].slice(0, 16)), `line ${i} shows`)
  })

  it('a PEM block cut by the admission ceiling does not show, after a key name', () => {
    const text = `${straddleHead(20_000)}\nprivate_key: ${dashed('BEGIN PRIVATE KEY')}\n${PEM_LINES.join('\n')}\n${dashed('END PRIVATE KEY')}\ntrailing`
    const out = redactBounded(text)
    for (const i of [0, 1, 100, 300, 500]) assert.ok(!out.includes(PEM_LINES[i].slice(0, 16)), `line ${i} shows`)
  })

  it('a newline-escaped PEM block (with a space in its body) cut by the admission ceiling does not show', () => {
    const lines = PEM_LINES.map((l, i) => (i % 50 === 0 ? `${l.slice(0, 32)} ${l.slice(32)}` : l))
    const text = `${straddleHead(20_000)} "${dashed('BEGIN PRIVATE KEY')}\\n${lines.join('\\n')}\\n${dashed('END PRIVATE KEY')}\\n" trailing`
    const out = redactBounded(text)
    assert.ok(out.length > REDACT_ADMISSION_MAX - 30_000, 'the cut keeps the text up to the last space in the body')
    for (const i of [0, 1, 100, 300, 500]) assert.ok(!out.includes(PEM_LINES[i].slice(0, 16)), `line ${i} shows`)
  })

  // The key is glued to the text before it, so the key pattern (which wants a word boundary) does
  // not recognise it; the cut lands inside it.
  const glued = (budget) => `${'y'.repeat(budget - 20)}${ANT_KEY}${'z'.repeat(100)}`

  it('a key glued to the text before it, cut mid-key, leaves no fragment: tool input', () => {
    const out = shown(sanitizeToolInput({ command: glued(MAX_INPUT_CHARS) }))
    assert.ok(!out.includes('sk-ant'), out.slice(-60))
  })

  it('a key glued to the text before it, cut mid-key, leaves no fragment: logger', () => {
    assert.ok(!logged(glued(64 * 1024)).includes('sk-ant'))
  })

  it('a key glued to the text before it, cut mid-key, leaves no fragment: error text and described field', () => {
    assert.ok(!redactAndClip(glued(ERROR_TEXT_MAX), ERROR_TEXT_MAX, '\n[truncated]').includes('sk-ant'))
    assert.ok(!describeByNamedField({ command: glued(8192) }).includes('sk-ant'))
  })

  it('a glued key that is not cut is masked too (no leading boundary on a recognised credential prefix, #8416)', () => {
    assert.equal(redactValue(`yyyy${ANT_KEY} z`), 'yyyy[REDACTED] z')
  })
})
