import { it } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { runScriptedTurns, EXIT_FOLLOW_UPS } from './helpers/smoke-scripted-turns.mjs'

// Exercise the real exit check with locator responses, without Playwright or a
// daemon. Other scripted steps are outside this model; only the exit verdict is read.
async function exitVerdict(defect) {
  let exitFile
  let triggered = false
  let pageNumber = 0
  const records = []
  const [one, , three] = EXIT_FOLLOW_UPS
  const notice = `Not sent — the session could not send 2 queued messages: “${one}”, “${three}”`
  const page = (second) => {
    const locator = (selector = '', text) => {
      const target = {
        locator: (sel, opts) => locator(sel, opts?.hasText),
        getByRole: () => locator(),
        getByLabel: () => locator(),
        getByTestId: () => locator(),
        getByText: (value) => locator(value instanceof RegExp && value.source.startsWith('^Not sent') ? 'notice' : ''),
        first: () => target, last: () => target, nth: () => target, filter: () => target,
        evaluateAll: async () => ['smoke-acp'],
        fill: async (value) => {
          const marker = value.match(/EXIT_WHEN_FILE:([^\s:]+)/)?.[1]
          if (marker) exitFile = marker.startsWith('/') ? marker : Buffer.from(marker, 'base64url').toString('utf8')
        },
        click: async () => {}, selectOption: async () => {},
        waitFor: async ({ state }) => {
          triggered ||= Boolean(exitFile && existsSync(exitFile))
          if (second && selector === '.msg.user' && text === EXIT_FOLLOW_UPS[1] && state === 'detached' && defect === 'cancel pending') {
            const error = new Error('cancel still pending on second page')
            error.name = 'TimeoutError'
            throw error
          }
        },
        innerText: async () => selector === 'notice' ? notice : 'Read',
        count: async () => {
          const exited = exitFile && existsSync(exitFile)
          triggered ||= Boolean(exited)
          if (selector === '.msg-queued-label') return second && defect === 'extra queued label' ? 3 : 2
          if (selector === 'notice') return second && defect === 'duplicate notice' ? 2 : 1
          if (selector.startsWith('[data-testid^="msg-not-sent-')) return second && defect === 'missing mark' ? 1 : 2
          if (selector.startsWith('[data-testid^="msg-queued-')) return second && exited && defect === 'still queued' ? 1 : 0
          if (selector === '.msg.user') return second && exited && defect === 'cancelled bubble returned' ? 1 : 0
          return 0
        },
      }
      return target
    }
    return Object.assign(new EventEmitter(), {
      ...locator(), locator: (sel, opts) => locator(sel, opts?.hasText),
      goto: async () => {}, close: async () => {}, keyboard: { press: async () => {} },
    })
  }
  const context = Object.assign(new EventEmitter(), {
    setDefaultTimeout() {}, routeWebSocket: async () => {}, close: async () => {},
    newPage: async () => {
      const opened = page(pageNumber++ > 0)
      context.emit('page', opened)
      return opened
    },
  })
  await runScriptedTurns({
    browser: { newContext: async () => context }, origin: 'http://127.0.0.1:1', token: 'fixture', requireScripted: true,
    pass: (name) => records.push({ name, status: 'PASS' }),
    fail: (name, detail) => records.push({ name, status: 'FAIL', detail }), log() {},
  })
  const verdict = records.find((r) => r.name === 'Scripted agent exit with queued follow-ups')
  assert.ok(verdict, `the exit check must execute: ${JSON.stringify(records)}`)
  return { verdict, triggered }
}

it('accepts two pages with two marked follow-ups and one notice each', async () => {
  const { verdict, triggered } = await exitVerdict()
  assert.equal(verdict.status, 'PASS', verdict.detail)
  assert.equal(triggered, true, 'a valid pair of pages must trigger the agent exit')
})

for (const defect of ['cancel pending', 'extra queued label', 'missing mark', 'still queued', 'cancelled bubble returned', 'duplicate notice']) {
  it(`fails the exit check when only the second page has: ${defect}`, async () => {
    const { verdict, triggered } = await exitVerdict(defect)
    assert.equal(verdict.status, 'FAIL', `second-page defect passed: ${defect}`)
    assert.ok(verdict.detail.includes('second page'), `failure should name the second page: ${verdict.detail}`)
    assert.equal(triggered, !['cancel pending', 'extra queued label'].includes(defect), 'pre-exit checks must gate the exit file')
  })
}
