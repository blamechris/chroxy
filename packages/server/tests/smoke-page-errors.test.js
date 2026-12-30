import { it } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { parse } from 'acorn'
import { collectSmokeErrors } from './helpers/smoke-errors.mjs'
import { runScriptedTurns } from './helpers/smoke-scripted-turns.mjs'

// Execute the actual setup, scripted-section call and final health check against
// browser doubles. AST boundaries survive comment/spacing changes and nested try
// blocks; missing or moved wiring fails the preconditions.
const source = readFileSync(new URL('./smoke-test.mjs', import.meta.url), 'utf8')
const run = parse(source, { ecmaVersion: 'latest', sourceType: 'module' }).body
  .find(node => node.type === 'FunctionDeclaration' && node.id.name === 'run')
assert.ok(run, 'the smoke run must exist')
const statements = run.body.body
const setupStart = statements.findIndex(node => node.type === 'ExpressionStatement' &&
  node.expression.type === 'AssignmentExpression' && node.expression.left.name === 'browser')
const checks = statements.find(node => node.type === 'TryStatement')
assert.ok(setupStart >= 0 && checks, 'browser setup must precede the smoke checks')
assert.ok(statements.indexOf(checks) > setupStart, 'browser setup must be outside the checks')
const setup = source.slice(statements[setupStart].start, checks.start)
const declarationOf = (node, name) => node.type === 'VariableDeclaration' && node.declarations.some(d => d.id.name === name)
const healthIndex = checks.block.body.findIndex(node => declarationOf(node, 'criticalErrors'))
assert.ok(healthIndex >= 0, 'the final critical-error check must exist')
const healthBranch = checks.block.body[healthIndex + 1]
assert.equal(healthBranch?.type, 'IfStatement', 'the critical-error check must record a verdict')
const health = source.slice(checks.block.body[healthIndex].start, healthBranch.end)
const scriptedSection = checks.block.body.find(node => node.type === 'TryStatement' &&
  node.block.body.some(statement => declarationOf(statement, 'scripted')))
const scriptedCall = scriptedSection?.block.body.find(node => declarationOf(node, 'scripted')).declarations[0].init
assert.equal(scriptedCall?.type, 'AwaitExpression', 'the scripted section must be awaited')
const scripted = source.slice(scriptedCall.start, scriptedCall.end)

// No daemon, browser process or provider binary. Locators let the real scripted
// section reach BOTH newPage/goto sites. Other scripted verdicts are not modeled.
function fakeBrowser() {
  const contexts = []
  return {
    contexts,
    async newContext() {
      const context = Object.assign(new EventEmitter(), {
        pages: [],
        setDefaultTimeout() {}, routeWebSocket: async () => {}, close: async () => {},
        async newPage() {
          const locator = new Proxy({}, {
            get: (_target, key) => {
              if (key === 'then') return undefined
              if (key === 'evaluateAll') return async () => ['smoke-acp']
              if (key === 'count') return async () => 0
              if (key === 'innerText') return async () => 'Read'
              if (['waitFor', 'click', 'fill', 'selectOption'].includes(key)) return async () => {}
              return () => locator
            },
          })
          const page = Object.assign(new EventEmitter(), {
            goto: async () => page.emit('navigate'), close: async () => {},
            keyboard: { press: async () => {} },
            locator: () => locator, getByRole: () => locator,
            getByLabel: () => locator, getByTestId: () => locator,
          })
          context.pages.push(page)
          context.emit('page', page)
          return page
        },
      })
      contexts.push(context)
      return context
    },
  }
}

async function collectErrors() {
  const browser = fakeBrowser()
  const records = []
  const context = {
    chromium: { launch: async () => browser }, headed: false,
    collectSmokeErrors, runScriptedTurns,
    target: { origin: 'http://127.0.0.1:1' }, apiToken: 'fixture', requireScripted: true,
    log() {}, screenshot: async () => {},
    pass: (name) => records.push({ name, status: 'PASS' }),
    fail: (name, detail) => records.push({ name, status: 'FAIL', detail }),
  }
  const harness = await runInNewContext(`(async () => {
    ${setup}
    return { page, checkHealth: () => { ${health} }, scripted: async () => ${scripted} }
  })()`, context)
  return {
    ...harness, browser,
    consoleError: text => harness.page.emit('console', { type: () => 'error', text: () => text }),
    consoleInfo: text => harness.page.emit('console', { type: () => 'info', text: () => text }),
    pageError: text => harness.page.emit('pageerror', new Error(text)),
    verdict() {
      harness.checkHealth()
      const healthRecords = records.filter(record => ['Console errors', 'No critical console errors'].includes(record.name))
      assert.equal(healthRecords.length, 1, 'the final health check must record one verdict')
      return healthRecords[0]
    },
  }
}

it('passes the existing health label with no errors or informational console messages', async () => {
  const errors = await collectErrors()
  errors.consoleInfo('informational message')
  assert.deepEqual(errors.verdict(), { name: 'No critical console errors', status: 'PASS' })
})

for (const [channel, prefix] of [['consoleError', 'console'], ['pageError', 'pageerror']]) {
  for (const allowed of ['favicon missing', 'request returned 404', 'WebSocket disconnected']) {
    it(`keeps the existing allowlist for ${channel}: ${allowed}`, async () => {
      const errors = await collectErrors()
      errors[channel](allowed)
      assert.equal(errors.verdict().status, 'PASS')
    })
  }

  it(`fails on ${channel} and names the first non-allowlisted error with its channel`, async () => {
    const errors = await collectErrors()
    errors[channel]('favicon missing')
    errors[channel]('first uncaught failure')
    errors[channel]('second uncaught failure')
    assert.deepEqual(errors.verdict(), {
      name: 'Console errors', status: 'FAIL', detail: `2: ${prefix}: first uncaught failure`,
    })
  })
}

for (const first of ['consoleError', 'pageError']) {
  it(`retains arrival order across both channels when ${first} arrives first`, async () => {
    const errors = await collectErrors()
    errors.pageError('favicon missing')
    errors[first]('first failure')
    errors[first === 'consoleError' ? 'pageError' : 'consoleError']('later failure')
    errors.pageError('last failure')
    assert.equal(errors.verdict().detail, `3: ${first === 'consoleError' ? 'console' : 'pageerror'}: first failure`)
  })
}

for (const pageNumber of [0, 1]) {
  for (const channel of ['console', 'pageerror']) {
    for (const message of ['navigation failure', 'favicon missing', 'request returned 404', 'WebSocket disconnected']) {
      it(`collects ${channel} before navigation on scripted page ${pageNumber + 1}: ${message}`, async () => {
        const errors = await collectErrors()
        // Creation does not pre-attach error listeners: the real runScriptedTurns
        // must register collection itself before either navigation emits errors.
        const newContext = errors.browser.newContext.bind(errors.browser)
        errors.browser.newContext = async () => {
          const context = await newContext()
          context.on('page', page => {
            if (context.pages.indexOf(page) !== pageNumber) return
            page.on('navigate', () => {
              if (channel === 'console') page.emit('console', { type: () => 'error', text: () => message })
              else page.emit('pageerror', new Error(message))
            })
          })
          return context
        }
        await errors.scripted()
        const scriptedContext = errors.browser.contexts[1]
        assert.equal(scriptedContext.pages.length, 2, 'both actual scripted pages must open')
        if (message === 'navigation failure') {
          assert.deepEqual(errors.verdict(), {
            name: 'Console errors', status: 'FAIL', detail: `1: ${channel}: navigation failure`,
          })
        } else {
          assert.equal(errors.verdict().status, 'PASS')
        }
      })
    }
  }
}

for (const first of ['main', 'scripted']) {
  it(`keeps arrival order across contexts and a popup when ${first} arrives first`, async () => {
    const errors = await collectErrors()
    await errors.scripted()
    const scriptedPage = errors.browser.contexts[1].pages[0]
    if (first === 'main') errors.pageError('main failure')
    scriptedPage.emit('console', { type: () => 'error', text: () => 'scripted failure' })
    if (first === 'scripted') errors.pageError('main failure')
    const popup = await errors.browser.contexts[0].newPage()
    popup.emit('pageerror', new Error('popup third'))
    assert.equal(errors.verdict().detail, `3: ${first === 'main' ? 'pageerror: main failure' : 'console: scripted failure'}`)
  })
}
