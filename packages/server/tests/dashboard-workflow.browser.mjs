import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { mkdtemp, mkdir, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { chromium } from 'playwright'
import { resolveSmokeTarget } from './helpers/smoke-target.mjs'

const exec = promisify(execFile)
const previewScript = fileURLToPath(new URL('../../../scripts/preview-daemon.sh', import.meta.url))
const actionTimeout = 10_000
const browserTestOptions = { timeout: 60_000 }

let home, previews, previewEnv, workspace, target, browser

function runPreview(...args) {
  return exec('/bin/bash', [previewScript, ...args], { env: previewEnv, timeout: 120_000 })
}

before(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'chroxy-dashboard-workflow-')))
  previews = join(home, 'chroxy-previews')
  await mkdir(previews)
  // Keep parent-side build/setup free of inherited preview overrides, provider
  // credentials and Git configuration. The preview script isolates the daemon.
  previewEnv = {
    HOME: home,
    TMPDIR: home,
    PATH: [dirname(process.execPath), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
    LANG: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    PREVIEW_DAEMON_HEALTH_TIMEOUT: '20',
  }
  const patch = join(home, 'preview-config.json')
  await writeFile(patch, JSON.stringify({ provider: 'smoke-acp' }))
  await runPreview('start', '--stub-acp', '--config-patch', patch)
  const children = await readdir(previews)
  assert.equal(children.length, 1, 'preview startup must create one isolated daemon')
  const preview = join(previews, children[0])
  workspace = join(preview, 'fixture')
  target = resolveSmokeTarget({ preview: join(preview, 'preview.json') }, { home })
  if (!target.ok) throw new Error(target.error)
  browser = await chromium.launch({ env: previewEnv, timeout: actionTimeout })
})

after(async () => {
  try {
    await browser?.close()
  } finally {
    if (previewEnv) {
      // Discover the child here too so a failure after launch still stops it.
      for (const child of await readdir(previews)) {
        await runPreview('clean', join(previews, child))
      }
    }
    if (home) await rm(home, { recursive: true, force: true })
  }
})

async function openDashboard(t) {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    serviceWorkers: 'block',
  })
  t.after(() => context.close())
  context.setDefaultTimeout(actionTimeout)
  await context.route('**/*', route => {
    return new URL(route.request().url()).origin === target.origin ? route.continue() : route.abort()
  })
  const connections = new EventEmitter()
  const wsOrigin = target.origin.replace(/^http:/, 'ws:')
  let connection
  await context.routeWebSocket('**/*', socket => {
    if (new URL(socket.url()).origin !== wsOrigin) return socket.close()
    // All frames flow to and from the real daemon. Keep the route only to
    // induce a transport drop and observe the dashboard opening a fresh socket.
    connection = { client: socket, daemon: socket.connectToServer() }
    connections.emit('socket', connection)
  })

  const page = await context.newPage()
  const url = new URL('/dashboard/', target.origin)
  url.searchParams.set('token', target.token)
  const response = await page.goto(url.href, { waitUntil: 'domcontentloaded' })
  assert.ok(response?.ok(), 'the daemon must serve the built dashboard')
  await page.getByRole('button', { name: 'Create new session', exact: true }).waitFor()
  return {
    page,
    async reconnect() {
      assert.ok(connection, 'there must be an initial daemon socket to drop')
      const original = connection
      const close = { code: 4000, reason: 'dashboard workflow test drop' }
      const [[replacement]] = await Promise.all([
        once(connections, 'socket', { signal: AbortSignal.timeout(actionTimeout) }),
        original.client.close(close),
        original.daemon.close(close),
      ])
      assert.notEqual(replacement, original)
    },
  }
}

async function createSession(page, sessionName) {
  await page.getByRole('button', { name: 'Create new session', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'New Session' })
  await dialog.getByLabel('Session name').fill(sessionName)
  await dialog.getByRole('combobox', { name: 'Working directory' }).fill(workspace)
  await dialog.getByLabel('Select provider').selectOption('smoke-acp')
  await dialog.getByRole('button', { name: 'Create', exact: true }).click()
  const tab = page.getByRole('tab', { selected: true }).filter({ hasText: sessionName })
  // Creating a tab and finishing the ACP handshake are separate events.
  await tab.getByLabel('Session idle — ready for input').waitFor()
  return tab
}

async function sendPrompt(page, text) {
  await page.getByRole('textbox', { name: 'Message input' }).fill(text)
  await page.getByRole('button', { name: 'Send message', exact: true }).click()
}

async function requireMessage(page, text, sender = 'assistant') {
  const conversation = page.getByRole('region', { name: 'Conversation' })
  const bubbles = conversation.locator(`.msg.${sender}`)
  // A user bubble includes its timestamp in the same element as the prompt.
  // Assistant Markdown has its own text element, so its reply can match exactly.
  const message = sender === 'user'
    ? bubbles.filter({ hasText: text })
    : bubbles.getByText(text, { exact: true })
  await message.waitFor()
  assert.equal(await message.count(), 1, `expected one conversation entry containing "${text}"`)
}

async function requireCompletedReply(page, text) {
  await requireMessage(page, text)
  await page.getByRole('button', { name: 'Send message', exact: true }).waitFor()
}

test('dashboard creates a session, sends a turn, and retains it when reconnecting', browserTestOptions, async t => {
  const sessionName = 'Dashboard reconnect workflow'
  const prompt = 'Dashboard workflow first turn'
  const followUp = 'Dashboard workflow follow-up WITH_TOOL'
  const { page, reconnect } = await openDashboard(t)
  const tab = await createSession(page, sessionName)

  await sendPrompt(page, prompt)
  await requireCompletedReply(page, 'Hello world')
  await requireMessage(page, prompt, 'user')

  await reconnect()
  await tab.waitFor()
  await sendPrompt(page, followUp)
  await requireCompletedReply(page, 'Done.')
  await tab.waitFor()
  await requireMessage(page, prompt, 'user')
  await requireMessage(page, 'Hello world')

  // A separate context has no UI transcript to carry over from the first page.
  const { page: freshPage } = await openDashboard(t)
  const sessionId = (await tab.getAttribute('data-testid')).slice('session-tab-'.length)
  await freshPage.getByTestId(`session-item-${sessionId}`).click()
  await requireMessage(freshPage, prompt, 'user')
  await requireMessage(freshPage, 'Hello world')
  await requireMessage(freshPage, followUp, 'user')
  await requireMessage(freshPage, 'Done.')
})

test('dashboard can stop a held provider turn and send a new prompt', browserTestOptions, async t => {
  const { page } = await openDashboard(t)
  await createSession(page, 'Dashboard Stop workflow')

  await sendPrompt(page, 'Dashboard workflow HANG_UNTIL_CANCEL')
  // WAITING comes from the fixture after it receives the prompt. Stop can now
  // exercise the real cancellation path without racing provider startup.
  await requireMessage(page, 'WAITING')
  const stop = page.getByRole('button', { name: 'Stop generation' })
  await stop.click()
  await stop.waitFor({ state: 'hidden' })

  await sendPrompt(page, 'Dashboard workflow after Stop')
  await requireCompletedReply(page, 'Hello world')
})
