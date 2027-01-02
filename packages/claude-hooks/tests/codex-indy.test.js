import assert from 'node:assert/strict'
import { execFile, execFileSync, execSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { CODEX_TARGET, installHooks, installIndyHook, uninstallHooks, uninstallIndyHook } from '../src/installer.js'

const exec = promisify(execFile)
const READER = new URL('../src/codex-indy-reader.mjs', import.meta.url).href
const BIN = fileURLToPath(new URL('../bin/chroxy-hooks.js', import.meta.url))
const DAY = 24 * 60 * 60 * 1000
const CHILD_TIMEOUT_MS = 30_000
const key = (id) => id.toString(16).padStart(64, '0') + '.json'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "chroxy-indy's-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const mailbox = join(root, 'mailbox')
  const settingsPath = join(root, 'hooks.json')
  mkdirSync(mailbox, { mode: 0o700 })
  const now = new Date().toISOString()
  const notice = { folder: 'Sample project', sessionName: 'Draft 7', state: 'needs-chris', time: now }
  const put = (id, extra = {}) => writeFileSync(join(mailbox, key(id)), JSON.stringify({ ...notice, ...extra }), { mode: 0o600 })
  return { root, mailbox, settingsPath, now, notice, put }
}

async function run(mailbox) {
  const script = `import { runIndyStartup } from ${JSON.stringify(READER)}; runIndyStartup(process.argv.at(-1))`
  try {
    return await exec(process.execPath, ['--input-type=module', '-e', script, mailbox], { timeout: CHILD_TIMEOUT_MS })
  } catch (err) {
    throw new Error(`reader exited with code ${err.code}, signal ${err.signal}: ${err.stderr}`, { cause: err })
  }
}

function message(now) {
  return { systemMessage: `Chroxy session notices\nSample project / Draft 7 | needs-chris | ${now}` }
}

const posix = { skip: !process.getuid }
const darwin = { skip: process.platform !== 'darwin' }

function setAcl(path, rule) {
  execFileSync('/bin/chmod', ['+a', rule, path])
}

test('concurrent startup readers claim a filename once, including after the producer replays it', posix, async (t) => {
  const { mailbox, now, put } = fixture(t)
  put(1, { sessionId: 'internal-id', command: 'never print this', transcript: 'never print this' })
  const results = await Promise.all([run(mailbox), run(mailbox)])
  assert.ok(results.every(({ stderr }) => stderr === ''))
  const printed = results.filter(({ stdout }) => stdout)
  assert.equal(printed.length, 1)
  assert.deepEqual(JSON.parse(printed[0].stdout), message(now))
  assert.deepEqual(readdirSync(join(mailbox, '.indy-claims')), ['.scan-cursor', key(1)])
  put(1, { state: 'finished' })
  assert.equal((await run(mailbox)).stdout, '')
})

test('reader skips old, malformed, oversized, insecure and linked notices', posix, async (t) => {
  const { root, mailbox, now, put } = fixture(t)
  put(1, { time: new Date(Date.now() - DAY - 1000).toISOString() })
  put(2, { time: new Date(Date.now() + DAY).toISOString() })
  put(3, { time: '2026-02-30T00:00:00.000Z' })
  put(4, { folder: '/private/path' })
  put(5, { sessionName: 'valid\nunsafe' })
  put(6, { state: 'retry' })
  put(7, { extra: 'x'.repeat(3000) })
  put(8)
  chmodSync(join(mailbox, key(8)), 0o666)
  writeFileSync(join(mailbox, key(9)), '{')
  const outside = join(root, 'outside.json')
  writeFileSync(outside, JSON.stringify({ folder: 'Outside', sessionName: 'Valid', state: 'finished', time: now }))
  symlinkSync(outside, join(mailbox, key(10)))
  put(11)
  put(12, { folder: 'a'.repeat(32) })
  put(13, { sessionName: 'Connection ' + 'f'.repeat(32) })
  const { stdout, stderr } = await run(mailbox)
  assert.equal(stderr, '')
  assert.deepEqual(JSON.parse(stdout), message(now))
  assert.deepEqual(readdirSync(join(mailbox, '.indy-claims')), ['.scan-cursor', key(11)])
})

test('reader fails silently for missing, unsafe or linked mailboxes and linked claim directories', posix, async (t) => {
  const { root, mailbox, put } = fixture(t)
  put(1)
  const link = join(root, 'linked-mailbox')
  symlinkSync(mailbox, link)
  for (const path of [join(root, 'missing'), link]) {
    assert.deepEqual(await run(path), { stdout: '', stderr: '' })
  }
  chmodSync(mailbox, 0o777)
  assert.deepEqual(await run(mailbox), { stdout: '', stderr: '' })
  assert.equal(existsSync(join(mailbox, '.indy-claims')), false)
  chmodSync(mailbox, 0o700)
  const outside = join(root, 'other-claims')
  mkdirSync(outside, { mode: 0o700 })
  symlinkSync(outside, join(mailbox, '.indy-claims'))
  assert.deepEqual(await run(mailbox), { stdout: '', stderr: '' })
  assert.deepEqual(readdirSync(outside), [])
})

test('reader leaves fresh notices beyond the output cap for another startup', posix, async (t) => {
  const { mailbox, put } = fixture(t)
  for (let id = 1; id <= 10; id++) put(id, { sessionName: `Draft ${id}` })
  const results = []
  for (let i = 0; i < 12 && results.length < 10; i++) {
    const { stdout } = await run(mailbox)
    if (!stdout) continue
    const batch = JSON.parse(stdout).systemMessage.split('\n').slice(1)
    assert.ok(batch.length <= 8, 'a startup stays within the notice cap')
    results.push(...batch)
  }
  assert.equal(results.length, 10)
  assert.equal(new Set(results).size, 10)
})

test('reader advances beyond 4096 retained entries and repairs an unsafe cursor', posix, async (t) => {
  const { root, mailbox, now, put } = fixture(t)
  const claims = join(mailbox, '.indy-claims')
  mkdirSync(claims, { mode: 0o700 })
  for (let id = 1; id <= 4096; id++) {
    writeFileSync(join(mailbox, key(id)), '')
    mkdirSync(join(claims, key(id)))
  }
  put(4097)
  const outside = join(root, 'outside-cursor')
  writeFileSync(outside, key(4096))
  const cursor = join(claims, '.scan-cursor')
  symlinkSync(outside, cursor)
  assert.deepEqual(await run(mailbox), { stdout: '', stderr: '' })
  assert.equal(lstatSync(cursor).isSymbolicLink(), false)
  assert.equal(readFileSync(outside, 'utf8'), key(4096))

  let output = ''
  for (let i = 0; i < 16 && !output; i++) {
    const result = await run(mailbox)
    assert.equal(result.stderr, '')
    output = result.stdout
  }
  assert.ok(output, 'the cursor must advance to the fresh notice behind the retained entries')
  assert.deepEqual(JSON.parse(output), message(now))
  assert.equal(existsSync(join(mailbox, key(1))), true)
  assert.equal(existsSync(join(claims, key(1))), true)
})

test('reader rejects writable mailbox ancestors including the target of a parent symlink', posix, async (t) => {
  const { root, mailbox, put } = fixture(t)
  put(1)
  const unsafe = join(root, 'writable')
  mkdirSync(unsafe)
  chmodSync(unsafe, 0o777)
  const child = join(unsafe, 'private')
  mkdirSync(child, { mode: 0o700 })
  writeFileSync(join(child, key(1)), readFileSync(join(mailbox, key(1))))
  const alias = join(root, 'alias')
  symlinkSync(unsafe, alias)
  for (const path of [child, join(alias, 'private')]) {
    assert.deepEqual(await run(path), { stdout: '', stderr: '' })
  }
  assert.equal(existsSync(join(child, '.indy-claims')), false)
})

test('reader rejects macOS ACL grants on ancestors, claims and notice files', darwin, async (t) => {
  const { root, mailbox, put } = fixture(t)
  put(1)
  const claims = join(mailbox, '.indy-claims')
  mkdirSync(claims, { mode: 0o700 })
  for (const path of [root, claims, join(mailbox, key(1))]) {
    setAcl(path, 'everyone allow write,delete')
    try {
      assert.equal(statSync(path).mode & 0o022, 0)
      assert.deepEqual(await run(mailbox), { stdout: '', stderr: '' })
      assert.equal(existsSync(join(claims, key(1))), false)
    } finally {
      execFileSync('/bin/chmod', ['-N', path])
    }
  }
})

test('reader and installer accept a macOS deny-only ACL', darwin, async (t) => {
  const { root, mailbox, settingsPath, now, put } = fixture(t)
  put(1)
  setAcl(root, 'everyone deny delete')
  try {
    installIndyHook({ settingsPath, mailbox })
    const { stdout, stderr } = await run(mailbox)
    assert.equal(stderr, '')
    assert.deepEqual(JSON.parse(stdout), message(now))
  } finally {
    execFileSync('/bin/chmod', ['-N', root])
  }
})

test('Indy install backs up exact bytes, preserves all existing hooks and runs the durable copy', posix, (t) => {
  const { root, mailbox, settingsPath, now, put } = fixture(t)
  installHooks({ settingsPath, target: CODEX_TARGET })
  const ordinary = JSON.parse(readFileSync(settingsPath, 'utf8'))
  const foreign = { matcher: 'startup|resume', hooks: [{ type: 'command', command: 'echo existing' }] }
  ordinary.hooks.SessionStart.unshift(foreign)
  const original = { description: 'Keep', ...ordinary, opaqueMetadata: { keep: 'exactly' } }
  const raw = Buffer.from('\n' + JSON.stringify(original) + '\r\n\n')
  writeFileSync(settingsPath, raw)
  const { backupPath } = installIndyHook({ settingsPath, mailbox })
  assert.deepEqual(readFileSync(backupPath), raw)
  assert.equal(statSync(backupPath).mode & 0o777, 0o600)
  const installed = readFileSync(settingsPath, 'utf8')
  assert.equal(installIndyHook({ settingsPath, mailbox }).backupPath, undefined)
  assert.equal(readFileSync(settingsPath, 'utf8'), installed)
  assert.equal(readdirSync(root).filter((entry) => entry.endsWith('.bak')).length, 1)

  const settings = JSON.parse(installed)
  const indy = settings.hooks.SessionStart.pop()
  assert.equal(indy.matcher, '^startup$')
  assert.equal(indy.hooks[0].timeout, 2)
  assert.equal(indy.hooks[0].async, true)
  assert.deepEqual(settings, original)
  put(1)
  assert.deepEqual(JSON.parse(execSync(indy.hooks[0].command, { cwd: root, timeout: CHILD_TIMEOUT_MS })), message(now))

  // Existing registration workflows manage the event emitters independently.
  uninstallHooks({ settingsPath })
  assert.deepEqual(JSON.parse(readFileSync(settingsPath)).hooks.SessionStart, [foreign, indy])
  uninstallIndyHook({ settingsPath })
  assert.deepEqual(JSON.parse(readFileSync(settingsPath)).hooks.SessionStart, [foreign])
  assert.deepEqual(readFileSync(backupPath), raw)
})

test('Indy install refuses malformed settings and never writes Codex trust', posix, (t) => {
  const { root, mailbox, settingsPath } = fixture(t)
  for (const malformed of ['{', '{"hooks":{"SessionStart":null}}']) {
    writeFileSync(settingsPath, malformed)
    assert.throws(() => installIndyHook({ settingsPath, mailbox }))
    assert.equal(readFileSync(settingsPath, 'utf8'), malformed)
  }
  assert.deepEqual(readdirSync(root).sort(), ['hooks.json', 'mailbox'])
})

test('Indy install refuses writable config ancestors and an unsafe settings link target', posix, (t) => {
  const { root, mailbox, settingsPath } = fixture(t)
  const unsafe = join(root, 'writable')
  mkdirSync(unsafe)
  chmodSync(unsafe, 0o777)
  const privateConfig = join(unsafe, 'codex')
  mkdirSync(privateConfig, { mode: 0o700 })
  const target = join(privateConfig, 'hooks.json')
  const preserved = '{ "description": "Preserve these bytes" }'
  writeFileSync(target, preserved)
  const alias = join(root, 'codex-alias')
  symlinkSync(privateConfig, alias)
  symlinkSync(target, settingsPath)
  for (const path of [target, join(alias, 'hooks.json'), settingsPath]) {
    assert.throws(() => installIndyHook({ settingsPath: path, mailbox }), /protected from other local writers/)
    assert.equal(readFileSync(target, 'utf8'), preserved)
  }
  assert.deepEqual(readdirSync(privateConfig), ['hooks.json'])
  assert.deepEqual(readdirSync(root).sort(), ['codex-alias', 'hooks.json', 'mailbox', 'writable'])
})

test('Indy install refuses macOS ACL grants on config paths and an existing copied reader', darwin, (t) => {
  const { root, mailbox, settingsPath } = fixture(t)
  writeFileSync(settingsPath, '{}', { mode: 0o600 })
  for (const path of [root, settingsPath]) {
    setAcl(path, 'everyone allow write')
    try {
      assert.equal(statSync(path).mode & 0o022, 0)
      assert.throws(() => installIndyHook({ settingsPath, mailbox }), /macOS ACL grants access/)
      assert.equal(readFileSync(settingsPath, 'utf8'), '{}')
    } finally {
      execFileSync('/bin/chmod', ['-N', path])
    }
  }
  installIndyHook({ settingsPath, mailbox })
  const installed = readFileSync(settingsPath, 'utf8')
  const reader = readdirSync(root).find((name) => /^chroxy-codex-indy-.*\.mjs$/.test(name))
  const readerPath = join(root, reader)
  setAcl(readerPath, 'everyone allow write')
  assert.throws(() => installIndyHook({ settingsPath, mailbox }), /macOS ACL grants access/)
  assert.equal(readFileSync(settingsPath, 'utf8'), installed)
})

test('CLI installs and uninstalls Indy independently in a fixture CODEX_HOME', posix, (t) => {
  const { root, mailbox, settingsPath } = fixture(t)
  const env = { ...process.env, CODEX_HOME: root, CHROXY_HOOKS_CODEX_PATH: settingsPath, CHROXY_INDY_MAILBOX_DIR: mailbox }
  const install = execFileSync(process.execPath, [BIN, 'install', '--codex-indy'], { env, encoding: 'utf8' })
  assert.ok(install.includes('Indy startup reader registered'))
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(settingsPath)).hooks), ['SessionStart'])
  assert.equal(existsSync(join(root, 'config.toml')), false)
  execFileSync(process.execPath, [BIN, 'uninstall', '--codex-indy'], { env })
  assert.equal(existsSync(settingsPath), false)
})

test('the default Indy mailbox follows the relocated Chroxy config directory', posix, (t) => {
  const { root, settingsPath, now, notice } = fixture(t)
  const configRoot = join(root, 'daemon')
  const mailbox = join(configRoot, 'session-signals', 'codex-indy')
  mkdirSync(mailbox, { recursive: true, mode: 0o700 })
  writeFileSync(join(mailbox, key(1)), JSON.stringify(notice), { mode: 0o600 })
  const env = { ...process.env, CODEX_HOME: root, CHROXY_HOOKS_CODEX_PATH: settingsPath, CHROXY_CONFIG_DIR: configRoot }
  delete env.CHROXY_INDY_MAILBOX_DIR
  execFileSync(process.execPath, [BIN, 'install', '--codex-indy'], { env })
  const command = JSON.parse(readFileSync(settingsPath, 'utf8')).hooks.SessionStart[0].hooks[0].command
  assert.deepEqual(JSON.parse(execSync(command, { cwd: root, timeout: CHILD_TIMEOUT_MS })), message(now))
})
