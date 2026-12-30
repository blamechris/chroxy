import { it } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

// Execute the actual listeners and final health check without starting a daemon.
// Keeping the check in the source makes a console-only regression fail here too.
const source = readFileSync(new URL('./smoke-test.mjs', import.meta.url), 'utf8')
function section(start, end) {
  const first = source.indexOf(start)
  const last = source.indexOf(end, first)
  assert.ok(first >= 0 && last > first, `smoke section must exist: ${start}`)
  return source.slice(first, last)
}
const listeners = section('  // Collect console errors', '  try {')
const health = section('    // ---- Console errors ----', '    // Final screenshot')

function collectErrors() {
  const page = new EventEmitter()
  const records = []
  const context = {
    page,
    log() {},
    pass: (name) => records.push({ name, status: 'PASS' }),
    fail: (name, detail) => records.push({ name, status: 'FAIL', detail }),
  }
  runInNewContext(`${listeners}\nglobalThis.checkHealth = () => { ${health} }`, context)
  return {
    consoleError: text => page.emit('console', { type: () => 'error', text: () => text }),
    consoleInfo: text => page.emit('console', { type: () => 'info', text: () => text }),
    pageError: text => page.emit('pageerror', new Error(text)),
    verdict() {
      context.checkHealth()
      assert.equal(records.length, 1, 'the final health check must record one verdict')
      return records[0]
    },
  }
}

it('passes the existing health label with no errors or informational console messages', () => {
  const errors = collectErrors()
  errors.consoleInfo('informational message')
  assert.deepEqual(errors.verdict(), { name: 'No critical console errors', status: 'PASS' })
})

for (const channel of ['consoleError', 'pageError']) {
  for (const allowed of ['favicon missing', 'request returned 404', 'WebSocket disconnected']) {
    it(`keeps the existing allowlist for ${channel}: ${allowed}`, () => {
      const errors = collectErrors()
      errors[channel](allowed)
      assert.equal(errors.verdict().status, 'PASS')
    })
  }

  it(`fails on ${channel} and names the first non-allowlisted error`, () => {
    const errors = collectErrors()
    errors[channel]('favicon missing')
    errors[channel]('first uncaught failure')
    errors[channel]('second uncaught failure')
    const verdict = errors.verdict()
    assert.equal(verdict.status, 'FAIL')
    assert.equal(verdict.detail, '2: first uncaught failure')
  })
}

it('retains page exceptions from earlier in the run alongside later console errors', () => {
  const errors = collectErrors()
  errors.pageError('Control Room uncaught exception')
  errors.consoleError('scripted turn console failure')
  errors.pageError('later uncaught exception')
  const verdict = errors.verdict()
  assert.equal(verdict.status, 'FAIL')
  assert.ok(verdict.detail.startsWith('3: '), 'all three errors must be counted')
  assert.ok(verdict.detail.includes('scripted turn console failure'), 'existing console ordering is preserved')
})
