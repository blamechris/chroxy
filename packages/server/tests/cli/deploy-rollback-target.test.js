import { it, beforeEach, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Command } from 'commander'
import { registerDeployCommand } from '../../src/cli/deploy-cmd.js'
import { Supervisor } from '../../src/supervisor.js'

const token = 'test-deploy-version-token'
const noEarlier = "There is no earlier working version to go back to. Chroxy keeps trying to start this one. If it doesn't recover, deploy a fixed version."
const deployModule = new URL('../../src/cli/deploy-cmd.js', import.meta.url).href
const platformModule = new URL('../../src/platform.js', import.meta.url).href
const setupModule = new URL('../_setup.mjs', import.meta.url).href
// `chroxy deploy` always refuses on Windows.
const posixIt = process.platform === 'win32' ? it.skip : it
const commanderModule = import.meta.resolve('commander')
let dir, config, cwd, savedConfig, savedExit, a, b, server, messages, signals, requests

const loaded = Date.now()
const ago = seconds => new Date(loaded - seconds * 1000).toISOString()
const git = (args, options = {}) => execFileSync('git', args, { encoding: 'utf8', stdio: 'pipe', ...options }).trim()
const tags = () => git(['tag', '--list', 'known-good-*']).split('\n').filter(Boolean)
const refFile = () => join(config, 'known-good-ref')

beforeEach(() => {
  cwd = process.cwd()
  savedConfig = process.env.CHROXY_CONFIG_DIR
  savedExit = process.exitCode
  process.exitCode = undefined
  dir = mkdtempSync(join(tmpdir(), 'chroxy-deploy-target-'))
  config = join(dir, 'config')
  mkdirSync(config)
  mkdirSync(join(dir, 'repo'))
  process.env.CHROXY_CONFIG_DIR = config
  process.chdir(join(dir, 'repo'))
  git(['init', '-q', '-b', 'main'])
  git(['config', 'user.name', 'test'])
  git(['config', 'user.email', 'test@example.com'])
  git(['config', 'gc.auto', '0'])
  mkdirSync('packages/server', { recursive: true })
  writeFileSync('packages/server/state-lock-protocol', '1\n')
  git(['add', '--', 'packages/server/state-lock-protocol'])
  git(['commit', '-qm', 'version A'])
  a = git(['rev-parse', 'HEAD'])
  writeFileSync('version.txt', 'B')
  git(['add', '--', 'version.txt'])
  git(['commit', '-qm', 'version B'])
  b = git(['rev-parse', 'HEAD'])
  writeFileSync(join(config, 'supervisor.pid'), String(process.pid))
  messages = []
  signals = []
  requests = []
  mock.method(console, 'log', (...args) => messages.push(args.join(' ')))
  mock.method(console, 'warn', (...args) => messages.push(args.join(' ')))
  mock.method(console, 'error', (...args) => messages.push(args.join(' ')))
  mock.method(process, 'kill', (pid, signal) => signals.push({ pid, signal }))
})

afterEach(async () => {
  mock.restoreAll()
  if (server) {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    server = null
  }
  process.exitCode = savedExit
  process.chdir(cwd)
  if (savedConfig === undefined) delete process.env.CHROXY_CONFIG_DIR
  else process.env.CHROXY_CONFIG_DIR = savedConfig
  rmSync(dir, { recursive: true, force: true })
  assert.ok(!messages.join('\n').includes(token), 'the bearer token must stay out of all output')
})

async function serve(handler = (_req, res) => res.end(JSON.stringify({ commit: a, startedAt: ago(61) }))) {
  server = createServer((req, res) => {
    requests.push({ url: req.url, authorization: req.headers.authorization })
    handler(req, res)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  connection()
}

function connection(overrides = {}) {
  writeFileSync(join(config, 'connection.json'), JSON.stringify({
    pid: process.pid, port: server?.address()?.port ?? 1, apiToken: token,
    supervisorRollbackFloor: 1, ...overrides,
  }))
}

async function deploy(extra = []) {
  const program = new Command()
  registerDeployCommand(program)
  await program.parseAsync(['deploy', '--skip-tests', ...extra], { from: 'user' })
  assert.ok(!messages.join('\n').includes(token), 'the bearer token must stay out of all output')
}

function rollback(expected) {
  const supervisor = new Supervisor({
    apiToken: token, port: 0, knownGoodFile: refFile(), pidFilePath: join(config, 'supervisor.pid'),
  })
  supervisor._log = { info: message => messages.push(message), error: message => messages.push(message) }
  const before = git(['reflog', '--format=%H %gs'])
  assert.equal(supervisor._rollbackToKnownGood(), expected)
  if (!expected) assert.equal(git(['reflog', '--format=%H %gs']), before, 'refusal must not check anything out')
  return supervisor
}

posixIt('records running A while deploying B, then really rolls back to A', async () => {
  await serve()
  await deploy()
  assert.equal(process.exitCode, undefined)
  assert.equal(readFileSync(refFile(), 'utf8'), a, 'store the full running SHA')
  assert.equal(tags().length, 1)
  assert.equal(git(['rev-parse', tags()[0]]), a)
  assert.equal(git(['rev-parse', 'HEAD']), b)
  assert.deepEqual(requests, Array(2).fill({ url: '/api/daemon/idle', authorization: `Bearer ${token}` }))
  assert.equal(signals.at(-1).signal, 'SIGUSR2')
  rollback(true)
  assert.equal(git(['rev-parse', 'HEAD']), a)
})

posixIt('records a healthy redeploy of the same commit, but refuses a rollback to HEAD', async () => {
  await serve((_req, res) => res.end(JSON.stringify({ commit: b, startedAt: ago(61) })))
  await deploy()
  assert.equal(readFileSync(refFile(), 'utf8'), b)
  assert.equal(git(['rev-parse', tags()[0]]), b)
  rollback(false)
  assert.ok(messages.includes(noEarlier))
})

for (const failure of ['young', 'unreachable', 'wrong pid', 'unknown commit', 'malformed commit', 'oversized body', 'redirect', 'invalid start time', 'invalid JSON', 'truncated body', 'timeout']) {
  posixIt(`records nothing for ${failure}, and rollback checks nothing out`, { timeout: 15000 }, async () => {
    await serve((req, res) => {
      if (failure === 'redirect' && req.url === '/api/daemon/idle') {
        res.writeHead(302, { Location: '/redirected' })
        res.end(JSON.stringify({ commit: a, startedAt: ago(61) }))
      } else if (failure === 'invalid JSON') res.end('{')
      else if (failure === 'truncated body') {
        res.writeHead(200, { 'Content-Length': 999 })
        res.write('{')
        res.destroy()
      } else if (failure === 'timeout') {
        res.writeHead(200)
        res.write(' ')
        const timer = setTimeout(() => res.end(JSON.stringify({ commit: a, startedAt: ago(61) })), 6500)
        res.on('close', () => clearTimeout(timer))
      } else res.end(JSON.stringify({
        commit: failure === 'unknown commit' ? 'f'.repeat(40) : failure === 'malformed commit' ? '--help' : a,
        startedAt: failure === 'young' ? ago(40) : failure === 'invalid start time' ? 'soon' : ago(61),
        ...(failure === 'oversized body' ? { padding: 'x'.repeat(1024 * 1024) } : {}),
      }))
    })
    if (failure === 'wrong pid') {
      // Use a legacy tree so the independent rollback-floor precheck permits the deploy.
      git(['rm', '--', 'packages/server/state-lock-protocol'])
      git(['commit', '-qm', 'legacy tree'])
      connection({ pid: process.pid + 1 })
    }
    if (failure === 'unreachable') await new Promise(resolve => server.close(resolve))
    await deploy()
    assert.equal(process.exitCode, undefined, 'a missing running version must not fail deploy')
    assert.deepEqual(tags(), [])
    assert.equal(existsSync(refFile()), false)
    assert.ok(messages.some(message => message.includes('There is no earlier working version')))
    if (failure === 'unknown commit') assert.ok(messages.some(message => message.includes('git could not find or check its commit here')))
    if (failure === 'malformed commit') assert.ok(messages.some(message => message.includes('it did not report its commit')))
    if (failure === 'invalid start time') assert.ok(messages.some(message => message.includes('it did not report when it started')))
    if (failure === 'redirect') assert.equal(requests.length, 1, 'redirect must not be followed')
    if (failure === 'wrong pid') assert.equal(requests.length, 0, 'a mismatched record must not send the bearer')
    rollback(false)
    assert.ok(messages.includes(noEarlier))
  })
}

posixIt('keeps a valid older record when the running version is too young', async () => {
  git(['tag', 'known-good-old', a])
  git(['tag', '-a', 'known-good-broken', `${a}^{tree}`, '-m', 'not a commit'], {
    env: { ...process.env, GIT_COMMITTER_DATE: '2030-01-01T00:00:00Z' },
  })
  writeFileSync(refFile(), a)
  await serve((_req, res) => res.end(JSON.stringify({ commit: b, startedAt: ago(40) })))
  await deploy()
  assert.equal(readFileSync(refFile(), 'utf8'), a)
  assert.deepEqual(tags(), ['known-good-broken', 'known-good-old'])
  assert.ok(messages.some(message => message.includes(`A rollback would try ${a.slice(0, 8)}, the last version on record`)))
  rollback(true)
  assert.equal(git(['rev-parse', 'HEAD']), a)
})

posixIt('does not promise rollback to an old unproven record equal to HEAD', async () => {
  git(['tag', 'known-good-old', b])
  writeFileSync(refFile(), b.slice(0, 12))
  await serve((_req, res) => res.end(JSON.stringify({ commit: b, startedAt: ago(40) })))
  await deploy()
  assert.equal(readFileSync(refFile(), 'utf8'), b.slice(0, 12))
  assert.deepEqual(tags(), ['known-good-old'])
  assert.ok(messages.some(message => message.includes('There is no earlier working version')))
  rollback(false)
  assert.ok(messages.includes(noEarlier))
})

posixIt('does not promise rollback for an untagged record', async () => {
  writeFileSync(refFile(), a)
  await serve((_req, res) => res.end(JSON.stringify({ commit: b, startedAt: ago(40) })))
  await deploy()
  assert.ok(messages.some(message => message.includes('There is no earlier working version')))
  rollback(false)
})

posixIt('does not replace the ref when tag creation fails', async () => {
  git(['tag', 'known-good-42', a])
  writeFileSync(refFile(), a)
  mock.method(Date, 'now', () => 42)
  await serve((_req, res) => res.end(JSON.stringify({ commit: b, startedAt: new Date(42 - 61_000).toISOString() })))
  await deploy()
  assert.equal(readFileSync(refFile(), 'utf8'), a)
  assert.equal(git(['rev-parse', 'known-good-42']), a)
  assert.ok(messages.some(message => message.includes('git or the config folder refused the write')))
  assert.ok(messages.some(message => message.includes(`A rollback would try ${a.slice(0, 8)}, the last version on record`)))
})

for (const refusal of ['dead supervisor', 'Windows', 'dry run']) {
  const run = refusal === 'Windows' ? it : posixIt
  run(`a refused deploy (${refusal}) writes no tag or ref`, async () => {
    await serve()
    if (refusal === 'dead supervisor') mock.method(process, 'kill', () => { throw new Error('not running') })
    if (refusal === 'Windows') {
      const script = `
        import { mock } from 'node:test'
        import * as platform from ${JSON.stringify(platformModule)}
        import { Command } from ${JSON.stringify(commanderModule)}
        mock.module(${JSON.stringify(platformModule)}, { namedExports: { ...platform, isWindows: true } })
        mock.method(process, 'kill', () => {})
        const { registerDeployCommand } = await import(${JSON.stringify(deployModule)})
        const program = new Command()
        registerDeployCommand(program)
        await program.parseAsync(['deploy', '--skip-tests'], { from: 'user' })
      `
      assert.throws(() => execFileSync(process.execPath, [
        '--import', setupModule, '--experimental-test-module-mocks', '--input-type=module', '-e', script,
      ], { encoding: 'utf8', stdio: 'pipe', timeout: 15000 }), err => {
        assert.equal(err.status, 1)
        assert.ok(err.stderr.includes('not supported on Windows'))
        assert.ok(!(err.stdout + err.stderr).includes(token))
        return true
      })
    } else {
      await deploy(refusal === 'dry run' ? ['--dry-run'] : [])
      assert.equal(process.exitCode, refusal === 'dead supervisor' ? 1 : undefined)
    }
    assert.equal(requests.length, 0)
    assert.deepEqual(tags(), [])
    assert.equal(existsSync(refFile()), false)
    assert.equal(existsSync(join(config, 'update.lock')), false)
  })
}

posixIt('keeps one tag for each of five versions, the recorded one among them', async () => {
  for (const name of ['one', 'two', 'three']) git(['tag', `known-good-a-${name}`, a])
  const later = { env: { ...process.env, GIT_COMMITTER_DATE: '2030-01-01T00:00:00Z' } }
  const versions = []
  for (let i = 0; i < 6; i++) {
    const version = git(['commit-tree', `${b}^{tree}`, '-m', `version ${i}`], later)
    versions.push(version)
    for (const copy of ['x', 'y']) git(['tag', `known-good-v${i}-${copy}`, version])
  }
  await serve()
  await deploy()
  const commits = tags().map(tag => git(['rev-parse', `${tag}^{commit}`]))
  assert.equal(commits.length, 5)
  assert.equal(new Set(commits).size, 5, 'no version keeps two tags')
  assert.ok(commits.includes(a), 'the recorded version keeps a tag')
  rollback(true)
})

for (const change of ['its record is gone', 'another process answers', 'it started again']) {
  posixIt(`does not signal when the server restarts during the check (${change})`, async () => {
    const started = ago(61)
    await serve((_req, res) => {
      const again = requests.length > 1
      res.end(JSON.stringify({
        commit: a,
        pid: again && change === 'another process answers' ? 2 : 1,
        startedAt: again && change === 'it started again' ? ago(1) : started,
      }))
      if (change === 'its record is gone') rmSync(join(config, 'connection.json'))
    })
    await deploy()
    assert.equal(process.exitCode, 1)
    assert.ok(!signals.some(({ signal }) => signal === 'SIGUSR2'))
    assert.ok(messages.some(message => message.includes('restarted or stopped answering')))
  })
}

posixIt('signals when a running server only refreshes its pairing link', async () => {
  const started = ago(61)
  await serve((_req, res) => {
    connection({ connectionUrl: `chroxy://host?pair=${requests.length}` })
    res.end(JSON.stringify({ commit: a, pid: 1, startedAt: started }))
  })
  await deploy()
  assert.equal(process.exitCode, undefined)
  assert.equal(signals.at(-1).signal, 'SIGUSR2')
})

posixIt('keeps one tag for a commit that is deployed over repeatedly', async () => {
  await serve()
  for (let i = 0; i < 3; i++) await deploy()
  assert.equal(tags().length, 1)
  assert.equal(readFileSync(refFile(), 'utf8'), a)
})

posixIt('prunes past a tag that does not name a commit', async () => {
  git(['tag', '-a', 'known-good-broken', `${a}^{tree}`, '-m', 'not a commit'])
  for (let i = 0; i < 7; i++) git(['tag', `known-good-old-${i}`, b])
  await serve()
  await deploy()
  assert.equal(tags().length, 3, 'one for A, one for B, and the tag that names no commit')
  assert.equal(readFileSync(refFile(), 'utf8'), a)
})

posixIt('records the version when git is set to sign tags', async () => {
  git(['config', 'tag.gpgSign', 'true'])
  git(['config', 'gpg.program', 'false'])
  await serve()
  await deploy()
  assert.equal(readFileSync(refFile(), 'utf8'), a)
})

posixIt('deploys a clean checkout that uses a local clean filter', async () => {
  git(['config', 'filter.upper.clean', 'tr a-z A-Z'])
  writeFileSync('.gitattributes', 'word.txt filter=upper\n')
  writeFileSync('word.txt', 'lower\n')
  git(['add', '--', '.gitattributes', 'word.txt'])
  git(['commit', '-qm', 'filtered file'])
  writeFileSync('word.txt', 'lower\n')
  await serve()
  await deploy()
  assert.equal(process.exitCode, undefined)
  assert.equal(signals.at(-1).signal, 'SIGUSR2')
})

posixIt('names a record that a rollback may still refuse only as one it would try', async () => {
  git(['tag', 'known-good-old', a])
  writeFileSync(refFile(), a)
  writeFileSync('packages/server/state-lock-protocol', '2\n')
  git(['add', '--', 'packages/server/state-lock-protocol'])
  git(['commit', '-qm', 'protocol two'])
  await serve((_req, res) => res.end(JSON.stringify({ commit: b, startedAt: ago(5) })))
  await deploy()
  assert.ok(messages.some(message => message.includes(`has not been up for 60 seconds. A rollback would try ${a.slice(0, 8)}`)))
  rollback(false)
  assert.ok(messages.some(message => message.includes("can't safely use this data folder")))
})
