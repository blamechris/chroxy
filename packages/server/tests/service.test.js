import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, existsSync, mkdirSync, writeFileSync, symlinkSync, readdirSync } from 'fs'
import { join } from 'path'
import { tmpdir, homedir } from 'os'
import { execFileSync } from 'child_process'
import { fileURLToPath } from 'url'
import {
  getServicePaths,
  generateLaunchdPlist,
  generateSystemdUnit,
  generateServiceWrapper,
  generateWindowsServiceWrapper,
  getWindowsAlternatives,
  getWindowsTaskStatus,
  resolveNode22Path,
  resolveChroxyBin,
  resolveClaudeBin,
  buildServicePath,
  writeServiceWrapper,
  loadServiceState,
  saveServiceState,
  installService as installServiceImpl,
  uninstallService,
  startService as startServiceImpl,
  stopService,
  getServiceStatus,
  getFullServiceStatus,
  hasServiceOptions,
  parseWrapperExecTarget,
  parseWindowsWrapperExecTarget,
  probeServiceRuntime,
  inspectInstalledService,
  assertReinstallAllowed,
  checkChroxyTree,
  assertChroxyTreeReady,
} from '../src/service.js'
import { statSync } from 'fs'
import { createStateLockReceipt } from '../src/state-lock-receipt.js'
import { satisfiesNodeRange } from '../src/node-runtime-range.js'

const passingProbe = ({ exe }) => ({ ok: true, exe, code: 'ok', version: 'v22.13.0' })
const installService = config => installServiceImpl({ _probe: passingProbe, _keeper: '/fixture/state-keeper.js', ...config })
const startService = options => startServiceImpl({ _probe: passingProbe, _keeper: '/fixture/state-keeper.js', ...options })

// #6651 — service.test.js also runs on the windows-latest CI job. These suites
// assert POSIX/darwin/linux-specific behaviour (launchd/systemd paths, 0o700
// chmod perms, `which`-based node/claude resolution, `process.getuid()`
// bootstrap) that does not apply on Windows, so guard them per-test. The
// Windows-relevant coverage — getServicePaths('win32'), the schtasks backend,
// generateWindowsServiceWrapper, getWindowsTaskStatus — still runs there.
const posixOnly = process.platform === 'win32'
  ? 'POSIX/darwin/linux-only — not applicable on Windows (#6651)'
  : false

describe('service', () => {
  let tmpDir

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'service-test-'))
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  describe('getServicePaths()', () => {
    // Since #7052 the log dir is `configPath('logs')`, so it follows
    // CHROXY_CONFIG_DIR — which the suite-wide sandbox (tests/_setup.mjs)
    // points at a tmp dir. Derived from the env here rather than hardcoded to
    // `.chroxy/logs`, which only held while the path ignored the override.
    const expectedLogDir = () => join(process.env.CHROXY_CONFIG_DIR, 'logs')

    it('returns launchd paths on darwin', { skip: posixOnly }, () => {
      const paths = getServicePaths('darwin')
      assert.equal(paths.type, 'launchd')
      assert.ok(paths.plistPath.includes('LaunchAgents'))
      assert.ok(paths.plistPath.includes('com.chroxy.server.plist'))
      assert.equal(paths.logDir, expectedLogDir())
    })

    it('returns systemd paths on linux', { skip: posixOnly }, () => {
      const paths = getServicePaths('linux')
      assert.equal(paths.type, 'systemd')
      assert.ok(paths.unitPath.includes('systemd/user'))
      assert.ok(paths.unitPath.includes('chroxy.service'))
      assert.equal(paths.logDir, expectedLogDir())
    })

    it('returns windows info on win32', () => {
      const paths = getServicePaths('win32')
      assert.equal(paths.type, 'windows')
      assert.equal(paths.logDir, expectedLogDir())
    })

    it('throws on unsupported platform', () => {
      assert.throws(() => getServicePaths('freebsd'), {
        message: /not supported/i,
      })
    })

    // #7052 — an installed service writes its logs under the config dir the
    // operator chose. Before the migration this was hardcoded to ~/.chroxy/logs,
    // so a relocated daemon logged somewhere its own config dir did not mention.
    it('log dir follows CHROXY_CONFIG_DIR', () => {
      const prev = process.env.CHROXY_CONFIG_DIR
      const relocated = join(tmpdir(), 'chroxy-svc-logdir-fixture')
      try {
        process.env.CHROXY_CONFIG_DIR = relocated
        assert.equal(getServicePaths('darwin').logDir, join(relocated, 'logs'))
      } finally {
        process.env.CHROXY_CONFIG_DIR = prev
      }
    })

    // #7052 — launchd's EnvironmentVariables dict and systemd's Environment=
    // lines ARE the daemon's whole environment; neither inherits the installing
    // shell. Since the installer now resolves logDir/service.json/the wrapper
    // through CHROXY_CONFIG_DIR, omitting it from the generated definition
    // would start a daemon logging to the relocated root while its state went
    // to ~/.chroxy — the same split-brain this issue removes, at the service
    // boundary, and unfixable from the operator's shell.
    describe('CHROXY_CONFIG_DIR propagation into service definitions', () => {
      const cfg = {
        nodePath: '/opt/node/bin/node',
        chroxyBin: '/lib/chroxy/cli.js',
        pathValue: '/opt/node/bin:/usr/bin',
        cwd: '/work',
        logDir: '/relocated/logs',
      }
      const generators = [
        ['launchd plist', (c) => generateLaunchdPlist(c), '<key>CHROXY_CONFIG_DIR</key>'],
        ['systemd unit', (c) => generateSystemdUnit(c), 'Environment=CHROXY_CONFIG_DIR=/relocated'],
        ['POSIX wrapper', (c) => generateServiceWrapper(c), 'export CHROXY_CONFIG_DIR='],
        ['Windows .cmd', (c) => generateWindowsServiceWrapper(c), 'set "CHROXY_CONFIG_DIR=/relocated"'],
      ]

      for (const [name, gen, marker] of generators) {
        it(`${name} carries CHROXY_CONFIG_DIR when it is set at install time`, () => {
          const out = gen({ ...cfg, configDirEnv: '/relocated' })
          assert.ok(out.includes(marker), `${name} must bake in the config dir\n${out}`)
          assert.ok(out.includes('/relocated'), `${name} must name the relocated root`)
        })

        it(`${name} omits it entirely on a default install`, () => {
          // POSITIVE CONTROL for the case above, and the compatibility promise:
          // an install with nothing relocated must produce the same definition
          // it always did, with no empty/dangling entry.
          const out = gen({ ...cfg, configDirEnv: '' })
          assert.ok(!out.includes('CHROXY_CONFIG_DIR'), `${name} must not emit an empty entry\n${out}`)
        })
      }

      it('the plist stays well-formed XML with the entry present', () => {
        const plist = generateLaunchdPlist({ ...cfg, configDirEnv: '/relocated' })
        // Every <key> in the dict must be followed by a <string> value.
        const envBlock = plist.split('<key>EnvironmentVariables</key>')[1].split('</dict>')[0]
        const keys = (envBlock.match(/<key>/g) || []).length
        const strings = (envBlock.match(/<string>/g) || []).length
        assert.equal(keys, strings, `unbalanced key/string pairs in EnvironmentVariables:\n${envBlock}`)
        assert.equal(keys, 3, 'expected PATH, CHROXY_DAEMON and CHROXY_CONFIG_DIR')
      })

      it('escapes an XML-hostile path in the plist', () => {
        const plist = generateLaunchdPlist({ ...cfg, configDirEnv: '/tmp/a&b' })
        assert.ok(plist.includes('/tmp/a&amp;b'), 'the config dir must go through escapeXml')
        assert.ok(!plist.includes('<string>/tmp/a&b</string>'), 'raw ampersand would break the plist')
      })

      it('shell-quotes the path in the POSIX wrapper', () => {
        const wrapper = generateServiceWrapper({ ...cfg, configDirEnv: "/tmp/it's here" })
        // #7401 — left as assert.match deliberately: `wrapper` is a generated
        // service wrapper script of a few dozen lines, not a checked-in source
        // file.
        assert.match(wrapper, /export CHROXY_CONFIG_DIR='\/tmp\/it'/, 'must reuse the wrapper quoting helper')
      })
    })

    it('log dir falls back to ~/.chroxy/logs when CHROXY_CONFIG_DIR is unset', () => {
      // The positive control for the case above: without it, "the log dir
      // equals <relocated>/logs" would also pass for a resolver that had
      // stopped consulting the home fallback entirely.
      const prev = process.env.CHROXY_CONFIG_DIR
      try {
        delete process.env.CHROXY_CONFIG_DIR
        assert.equal(getServicePaths('darwin').logDir, join(homedir(), '.chroxy', 'logs'))
      } finally {
        process.env.CHROXY_CONFIG_DIR = prev
      }
    })
  })

  describe('generateLaunchdPlist()', () => {
    const config = {
      nodePath: '/opt/homebrew/opt/node@22/bin/node',
      chroxyBin: '/usr/local/lib/node_modules/chroxy/src/cli.js',
      cwd: '/Users/testuser',
      startAtLogin: false,
      logDir: '/Users/testuser/.chroxy/logs',
    }

    it('returns a valid plist XML string', () => {
      const plist = generateLaunchdPlist(config)
      assert.ok(plist.includes('<?xml version="1.0"'))
      assert.ok(plist.includes('<!DOCTYPE plist'))
      assert.ok(plist.includes('<plist version="1.0">'))
      assert.ok(plist.includes('</plist>'))
    })

    it('includes the correct label', () => {
      const plist = generateLaunchdPlist(config)
      assert.ok(plist.includes('<string>com.chroxy.server</string>'))
    })

    it('includes ProgramArguments with node and chroxy paths', () => {
      const plist = generateLaunchdPlist(config)
      assert.ok(plist.includes(`<string>${config.nodePath}</string>`))
      assert.ok(plist.includes(`<string>${config.chroxyBin}</string>`))
      assert.ok(plist.includes('<string>start</string>'))
    })

    it('sets RunAtLoad based on startAtLogin', () => {
      const withStartAtLogin = generateLaunchdPlist({ ...config, startAtLogin: true })
      assert.ok(withStartAtLogin.includes('<key>RunAtLoad</key>'))
      assert.ok(withStartAtLogin.includes('<true/>'))

      const withoutStartAtLogin = generateLaunchdPlist({ ...config, startAtLogin: false })
      assert.ok(withoutStartAtLogin.includes('<key>RunAtLoad</key>'))
      assert.ok(withoutStartAtLogin.includes('<false/>'))
    })

    it('sets KeepAlive to true', () => {
      const plist = generateLaunchdPlist(config)
      assert.ok(plist.includes('<key>KeepAlive</key>'))
      const lines = plist.split('\n')
      const keepAliveIdx = lines.findIndex(l => l.includes('<key>KeepAlive</key>'))
      assert.ok(keepAliveIdx >= 0)
      assert.ok(lines[keepAliveIdx + 1].includes('<true/>'))
    })

    it('includes log paths', () => {
      const plist = generateLaunchdPlist(config)
      assert.ok(plist.includes('chroxy-stdout.log'))
      assert.ok(plist.includes('chroxy-stderr.log'))
    })

    it('includes CHROXY_DAEMON environment variable', () => {
      const plist = generateLaunchdPlist(config)
      assert.ok(plist.includes('CHROXY_DAEMON'))
      assert.ok(plist.includes('<string>1</string>'))
    })

    it('includes PATH environment variable with node bin dir', () => {
      const plist = generateLaunchdPlist(config)
      assert.ok(plist.includes('<key>PATH</key>'))
      assert.ok(plist.includes('/opt/homebrew/opt/node@22/bin'))
    })

    it('includes WorkingDirectory', () => {
      const plist = generateLaunchdPlist(config)
      assert.ok(plist.includes('<key>WorkingDirectory</key>'))
      assert.ok(plist.includes(`<string>${config.cwd}</string>`))
    })
  })

  describe('generateSystemdUnit()', () => {
    const config = {
      nodePath: '/usr/local/bin/node',
      chroxyBin: '/usr/local/lib/node_modules/chroxy/src/cli.js',
      cwd: '/home/testuser',
      startAtLogin: false,
      logDir: '/home/testuser/.chroxy/logs',
    }

    it('returns a valid systemd unit string', () => {
      const unit = generateSystemdUnit(config)
      assert.ok(unit.includes('[Unit]'))
      assert.ok(unit.includes('[Service]'))
      assert.ok(unit.includes('[Install]'))
    })

    it('includes description', () => {
      const unit = generateSystemdUnit(config)
      assert.ok(unit.includes('Description='))
    })

    it('includes ExecStart with node and chroxy paths', () => {
      const unit = generateSystemdUnit(config)
      assert.ok(unit.includes(`ExecStart="${config.nodePath}" "${config.chroxyBin}" start`))
    })

    it('sets Restart=on-failure and RestartSec=5', () => {
      const unit = generateSystemdUnit(config)
      assert.ok(unit.includes('Restart=on-failure'))
      assert.ok(unit.includes('RestartSec=5'))
    })

    it('includes CHROXY_DAEMON environment variable', () => {
      const unit = generateSystemdUnit(config)
      assert.ok(unit.includes('CHROXY_DAEMON=1'))
    })

    it('includes PATH environment variable', () => {
      const unit = generateSystemdUnit(config)
      assert.ok(unit.includes('Environment=PATH='))
    })

    it('includes log file paths', () => {
      const unit = generateSystemdUnit(config)
      assert.ok(unit.includes('chroxy-stdout.log'))
      assert.ok(unit.includes('chroxy-stderr.log'))
    })

    it('includes WorkingDirectory', () => {
      const unit = generateSystemdUnit(config)
      assert.ok(unit.includes(`WorkingDirectory=${config.cwd}`))
    })

    it('includes WantedBy=default.target', () => {
      const unit = generateSystemdUnit(config)
      assert.ok(unit.includes('WantedBy=default.target'))
    })
  })

  describe('getWindowsAlternatives()', () => {
    it('returns an array of alternatives', () => {
      const alts = getWindowsAlternatives()
      assert.ok(Array.isArray(alts))
      assert.ok(alts.length >= 2)
    })

    it('each alternative has name, description, and command', () => {
      const alts = getWindowsAlternatives()
      for (const alt of alts) {
        assert.ok(alt.name, 'should have name')
        assert.ok(alt.description, 'should have description')
        assert.ok(alt.command, 'should have command')
      }
    })

    it('includes Task Scheduler as an alternative', () => {
      const alts = getWindowsAlternatives()
      assert.ok(alts.some(a => a.name.toLowerCase().includes('task scheduler')))
    })
  })

  describe('Windows service via Task Scheduler (schtasks) — #6647', () => {
    const spy = () => {
      const calls = []
      return { calls, exec: (cmd, args) => { calls.push({ cmd, args }); return '' } }
    }

    it('install writes the .cmd wrapper and registers an ONLOGON /IT /RL HIGHEST task', () => {
      const stateDir = join(tmpDir, 'state')
      const logDir = join(tmpDir, 'logs')
      const wrapperPath = join(stateDir, 'service-wrapper.cmd')
      const { calls, exec } = spy()
      const result = installService({
        nodePath: 'C:\\Program Files\\nodejs\\node.exe',
        chroxyBin: 'C:\\chroxy\\cli.js',
        claudeBin: 'C:\\Users\\me\\AppData\\claude.cmd',
        cwd: 'C:\\work',
        _platform: 'win32',
        _stateDir: stateDir,
        _logDir: logDir,
        _wrapperPath: wrapperPath,
        _exec: exec,
      })

      assert.deepEqual(result, {
        installed: true, platform: 'win32', taskName: 'Chroxy', wrapperPath,
      })

      // wrapper written to disk
      assert.ok(existsSync(wrapperPath))
      const wrapper = readFileSync(wrapperPath, 'utf-8')
      // #7401 — left as assert.match deliberately: a generated service wrapper
      // script this test just wrote, a few dozen lines.
      assert.match(wrapper, /cd \/d "C:\\work"/)
      assert.match(wrapper, /"C:\\Program Files\\nodejs\\node\.exe" "C:\\chroxy\\cli\.js" start/)
      assert.match(wrapper, /chroxy-stdout\.log/)

      // exactly one schtasks /Create with the required flags; /TR quoted; no secret
      assert.equal(calls.length, 1)
      assert.equal(calls[0].cmd, 'schtasks')
      const a = calls[0].args
      assert.deepEqual(a.slice(0, 3), ['/Create', '/TN', 'Chroxy'])
      assert.equal(a[a.indexOf('/SC') + 1], 'ONLOGON')
      assert.equal(a[a.indexOf('/RL') + 1], 'HIGHEST')
      assert.ok(a.includes('/IT'), '/IT avoids a stored-password prompt')
      assert.ok(a.includes('/F'), '/F makes reinstall idempotent')
      assert.equal(a[a.indexOf('/TR') + 1], `"${wrapperPath}"`, '/TR is the quoted wrapper path only')

      // state records the win32 platform + task name
      const state = loadServiceState(stateDir)
      assert.equal(state.platform, 'win32')
      assert.equal(state.taskName, 'Chroxy')
      assert.equal(state.wrapperPath, wrapperPath)
      assert.equal(state.startAtLogin, true)
    })

    it('install with _skipRegister writes wrapper + state but runs no schtasks', () => {
      const stateDir = join(tmpDir, 'state-skip')
      const { calls, exec } = spy()
      installService({
        nodePath: 'C:\\node.exe', chroxyBin: 'C:\\cli.js',
        _platform: 'win32', _stateDir: stateDir, _logDir: join(tmpDir, 'l-skip'),
        _wrapperPath: join(stateDir, 'w.cmd'), _skipRegister: true, _exec: exec,
      })
      assert.equal(calls.length, 0)
      assert.ok(loadServiceState(stateDir))
    })

    it('install surfaces schtasks stderr + an elevation hint when /Create is denied (#6647)', () => {
      // Creating an ONLOGON task requires elevation; a non-elevated schtasks
      // /Create fails "Access is denied." — surface it, not a bare "Command failed".
      const failingExec = () => {
        const e = new Error('Command failed: schtasks /Create ...')
        e.stderr = 'ERROR: Access is denied.'
        throw e
      }
      assert.throws(
        () => installService({
          nodePath: 'C:\\node.exe', chroxyBin: 'C:\\cli.js',
          _platform: 'win32', _stateDir: join(tmpDir, 'state-denied'),
          _logDir: join(tmpDir, 'l-denied'), _wrapperPath: join(tmpDir, 'state-denied', 'w.cmd'),
          _exec: failingExec,
        }),
        (err) => /Access is denied/i.test(err.message) && /Administrator/i.test(err.message),
      )
    })

    it('a failed first install rolls back the wrapper it wrote (#8890)', () => {
      const stateDir = join(tmpDir, 'state-rollback')
      const wrapperPath = join(stateDir, 'w.cmd')
      const failingExec = () => { throw new Error('boom') }
      assert.throws(() => installService({
        nodePath: 'C:\\node.exe', chroxyBin: 'C:\\cli.js',
        _platform: 'win32', _stateDir: stateDir, _logDir: join(tmpDir, 'l-rb'),
        _wrapperPath: wrapperPath, _exec: failingExec,
      }), /schtasks could not register/)
      assert.equal(existsSync(wrapperPath), false, 'the half-written wrapper is removed')
      assert.equal(loadServiceState(stateDir), null)
    })

    it('a failed forced reinstall keeps the files of the install that is still registered (#8890)', () => {
      const stateDir = join(tmpDir, 'state-rollback-keep')
      const wrapperPath = join(stateDir, 'w.cmd')
      const base = {
        nodePath: 'C:\\node.exe', chroxyBin: 'C:\\cli.js',
        _platform: 'win32', _stateDir: stateDir, _logDir: join(tmpDir, 'l-rb2'),
        _wrapperPath: wrapperPath,
      }
      installService({ ...base, _skipRegister: true, _exec: () => '' })
      assert.ok(loadServiceState(stateDir))
      assert.throws(() => installService({ ...base, force: true, _exec: () => { throw new Error('boom') } }))
      assert.equal(existsSync(wrapperPath), true)
      assert.ok(loadServiceState(stateDir))
    })

    it('a failed --force install over a definition with NO service.json keeps the existing files (#8890)', () => {
      // assertReinstallAllowed recognises an existing install from its wrapper or
      // definition alone, so this is a reinstall; its files may still be registered.
      const stateDir = join(tmpDir, 'state-nostate-win')
      mkdirSync(stateDir, { recursive: true })
      const wrapperPath = join(stateDir, 'w.cmd')
      writeFileSync(wrapperPath, 'rem pre-existing\r\n')
      assert.equal(loadServiceState(stateDir), null)
      assert.throws(() => installService({
        nodePath: 'C:\\node.exe', chroxyBin: 'C:\\cli.js', force: true,
        _platform: 'win32', _stateDir: stateDir, _logDir: join(tmpDir, 'l-ns'),
        _wrapperPath: wrapperPath, _exec: () => { throw new Error('boom') },
      }), /schtasks could not register/)
      assert.equal(existsSync(wrapperPath), true, 'the pre-existing wrapper survives')
    })

    it('a failed --force install over a unix definition with NO service.json keeps both existing files (#8890)', { skip: posixOnly }, () => {
      for (const plat of ['darwin', 'linux']) {
        const dir = join(tmpDir, `ns-${plat}`)
        mkdirSync(dir, { recursive: true })
        const stateDir = join(dir, 'state')
        mkdirSync(stateDir, { recursive: true })
        const servicePath = join(dir, 'chroxy.def')
        const wrapperPath = join(stateDir, 'w.sh')
        writeFileSync(servicePath, 'old definition')
        writeFileSync(wrapperPath, 'old wrapper')
        assert.throws(() => installService({
          nodePath: '/usr/local/bin/node',
          chroxyBin: '/usr/local/lib/node_modules/chroxy/src/cli.js',
          cwd: '/home/testuser', force: true,
          _servicePath: servicePath, _wrapperPath: wrapperPath,
          _logDir: join(dir, 'logs'), _stateDir: stateDir,
          _platform: plat, _exec: () => { throw new Error('bootstrap failed') },
        }), /bootstrap failed/, plat)
        assert.equal(existsSync(servicePath), true, `${plat}: definition kept`)
        assert.equal(existsSync(wrapperPath), true, `${plat}: wrapper kept`)
      }
    })

    it('start runs the scheduled task (schtasks /Run)', () => {
      const { calls, exec } = spy()
      const wrapperPath = join(tmpDir, 'service-wrapper.cmd')
      writeFileSync(wrapperPath, generateWindowsServiceWrapper({ nodePath: 'C:\\node.exe', chroxyBin: 'C:\\cli.js' }))
      const r = startService({ _platform: 'win32', _exec: exec, _wrapperPath: wrapperPath })
      assert.equal(r.started, true)
      assert.deepEqual(calls, [{ cmd: 'schtasks', args: ['/Run', '/TN', 'Chroxy'] }])
    })

    it('stop ends the scheduled task (schtasks /End)', () => {
      const { calls, exec } = spy()
      const r = stopService({ _platform: 'win32', _exec: exec })
      assert.equal(r.stopped, true)
      assert.deepEqual(calls, [{ cmd: 'schtasks', args: ['/End', '/TN', 'Chroxy'] }])
    })

    it('uninstall deletes the scheduled task (schtasks /Delete /F) and cleans up', () => {
      const stateDir = join(tmpDir, 'state-uninstall')
      const wrapperPath = join(stateDir, 'service-wrapper.cmd')
      installService({
        nodePath: 'C:\\node.exe', chroxyBin: 'C:\\cli.js',
        _platform: 'win32', _stateDir: stateDir, _logDir: join(tmpDir, 'l-uninstall'),
        _wrapperPath: wrapperPath, _skipRegister: true, _exec: () => '',
      })
      assert.ok(existsSync(wrapperPath))

      const { calls, exec } = spy()
      uninstallService({ _stateDir: stateDir, _exec: exec })
      assert.deepEqual(calls, [{ cmd: 'schtasks', args: ['/Delete', '/TN', 'Chroxy', '/F'] }])
      assert.ok(!existsSync(wrapperPath), 'wrapper removed')
      assert.equal(loadServiceState(stateDir), null, 'state removed')
    })

    it('getWindowsTaskStatus parses the schtasks /Query Status line', () => {
      const exec = () => 'TaskName: \\Chroxy\r\nStatus:  Running\r\nLogon Mode: Interactive only\r\n'
      assert.deepEqual(getWindowsTaskStatus({ _exec: exec }), { registered: true, status: 'Running' })
    })

    it('getWindowsTaskStatus reports not-registered when schtasks errors', () => {
      const exec = () => { throw new Error('ERROR: The system cannot find the file specified.') }
      assert.deepEqual(getWindowsTaskStatus({ _exec: exec }), { registered: false, status: null })
    })

    it('generateWindowsServiceWrapper sets cwd/PATH, redirects logs, and bakes no secret', () => {
      const w = generateWindowsServiceWrapper({
        nodePath: 'C:\\nodejs\\node.exe',
        chroxyBin: 'C:\\chroxy\\cli.js',
        claudeBin: 'C:\\claude\\claude.cmd',
        cwd: 'C:\\work',
        logDir: 'C:\\logs',
      })
      assert.match(w, /set "PATH=C:\\nodejs;C:\\claude;%PATH%"/)
      assert.match(w, /cd \/d "C:\\work"/)
      assert.match(w, /"C:\\nodejs\\node\.exe" "C:\\chroxy\\cli\.js" start >> "C:\\logs\\chroxy-stdout\.log" 2>> "C:\\logs\\chroxy-stderr\.log"/)
      assert.doesNotMatch(w, /security|token|password/i, 'no secret material in the wrapper')
      assert.ok(w.includes('\r\n'), 'CRLF line endings for a generated .cmd')
      assert.doesNotMatch(w, /[^\x00-\x7F]/, 'ASCII-only (cmd.exe OEM code page renders non-ASCII as garbage)')
    })

    it('generateWindowsServiceWrapper rotates oversized captures before the redirect opens (#7162)', () => {
      const w = generateWindowsServiceWrapper({
        nodePath: 'C:\\nodejs\\node.exe',
        chroxyBin: 'C:\\chroxy\\cli.js',
        logDir: 'C:\\logs',
      })
      for (const stream of ['stdout', 'stderr']) {
        assert.match(w, new RegExp(
          `if exist "C:\\\\logs\\\\chroxy-${stream}\\.log" for %%A in \\("C:\\\\logs\\\\chroxy-${stream}\\.log"\\) do if %%~zA gtr 5242880 move /y "C:\\\\logs\\\\chroxy-${stream}\\.log" "C:\\\\logs\\\\chroxy-${stream}\\.old\\.log"`),
          `${stream} capture rotation line present`)
      }
      // The rotation must precede the redirect line — after `>>` opens the
      // handle, a rename no longer bounds what the handle writes to.
      assert.ok(w.indexOf('gtr 5242880') < w.indexOf('start >>'),
        'rotation lines come before the redirect')
    })
  })

  describe('resolveNode22Path()', () => {
    it('returns a string path', () => {
      const nodePath = resolveNode22Path()
      assert.equal(typeof nodePath, 'string')
      assert.ok(nodePath.length > 0)
    })

    it('returned path exists on disk', () => {
      const nodePath = resolveNode22Path()
      assert.ok(existsSync(nodePath), `Node path does not exist: ${nodePath}`)
    })

    it('returned node satisfies the supported range', { skip: posixOnly }, () => {
      const nodePath = resolveNode22Path()
      const version = execFileSync(nodePath, ['--version'], { encoding: 'utf-8' }).trim()
      assert.ok(satisfiesNodeRange(version), `Unsupported node: ${version}`)
    })
  })

  describe('runtime selection', () => {
    it('tries Homebrew, the invoking node, numeric nvm 22 versions, newer lines, then PATH', () => {
      const seen = []
      const selected = resolveNode22Path({
        _platform: 'darwin', _home: tmpDir, _execPath: '/running/node',
        _exists: () => true,
        _readdir: () => ['v22.9.0', 'v24.1.0', 'v22.13.0', 'v22.13.0-nightly', 'v23.4.0'],
        _exec: () => '/path/node\n',
        _probe: ({ exe }) => {
          seen.push(exe)
          return { ok: exe === '/path/node', code: 'unsupported-version' }
        },
      })
      assert.equal(selected, '/path/node')
      assert.deepEqual(seen, [
        '/opt/homebrew/opt/node@22/bin/node', '/usr/local/opt/node@22/bin/node',
        join(tmpDir, '.nvm/versions/node/v22.13.0/bin/node'),
        join(tmpDir, '.nvm/versions/node/v22.9.0/bin/node'),
        join(tmpDir, '.nvm/versions/node/v24.1.0/bin/node'),
        join(tmpDir, '.nvm/versions/node/v23.4.0/bin/node'), '/running/node', '/path/node',
      ])
    })

    it('checks every Windows where candidate and accepts the first passing probe', () => {
      const seen = []
      const result = resolveNode22Path({
        _platform: 'win32', _execPath: 'C:\\old\\node.exe',
        _exec: () => 'C:\\bad\\node.exe\r\nC:\\good path\\node.exe\r\n',
        _probe: ({ exe }) => { seen.push(exe); return { ok: exe.includes('good'), code: 'lock-failed' } },
      })
      assert.equal(result, 'C:\\good path\\node.exe')
      assert.deepEqual(seen, ['C:\\old\\node.exe', 'C:\\bad\\node.exe', result])
    })

    it('lists each refused candidate with its reason', () => {
      assert.throws(() => resolveNode22Path({
        _candidates: ['/old/node', '/broken/node'],
        _probe: ({ exe }) => ({ ok: false, exe, code: exe.includes('old') ? 'unsupported-version' : 'lock-failed' }),
      }), err => /old\/node: unsupported version/.test(err.message) && /broken\/node: lock failed/.test(err.message))
    })
  })

  describe('runtime replacement guards', () => {
    const refuse = ({ exe }) => ({ ok: false, exe, version: 'v22.12.0', code: 'unsupported-version' })

    for (const plat of ['darwin', 'linux', 'win32']) {
      for (const reinstall of [false, true]) {
        it(`install runtime refusal leaves ${plat} ${reinstall ? 'reinstall' : 'fresh install'} untouched`, { skip: plat !== 'win32' ? posixOnly : false }, () => {
          const stateDir = join(tmpDir, 'state')
          const servicePath = join(tmpDir, 'service.def')
          const wrapperPath = join(stateDir, plat === 'win32' ? 'service-wrapper.cmd' : 'service-wrapper.sh')
          const calls = []
          const config = {
            nodePath: plat === 'win32' ? 'C:\\replacement\\node.exe' : '/replacement/node',
            chroxyBin: plat === 'win32' ? 'C:\\replacement\\cli.js' : '/replacement/cli.js',
            _platform: plat, _stateDir: stateDir, _servicePath: servicePath,
            _wrapperPath: wrapperPath, _logDir: join(tmpDir, 'logs'),
            _exec: (...args) => calls.push(args),
          }
          if (reinstall) {
            mkdirSync(stateDir)
            writeFileSync(servicePath, 'old service')
            writeFileSync(wrapperPath, 'old wrapper')
            saveServiceState({ platform: plat, wrapperPath, chroxyBin: '/old/cli.js' }, stateDir)
          }
          const before = readdirSync(tmpDir, { recursive: true }).sort().map(p => [p, statSync(join(tmpDir, p)).isFile() ? readFileSync(join(tmpDir, p), 'utf8') : null])
          assert.throws(() => installService({ ...config, force: reinstall, _probe: refuse }), err => err.report?.code === 'unsupported-version')
          assert.deepEqual(calls, [], 'no service manager command may run')
          const after = readdirSync(tmpDir, { recursive: true }).sort().map(p => [p, statSync(join(tmpDir, p)).isFile() ? readFileSync(join(tmpDir, p), 'utf8') : null])
          assert.deepEqual(after, before, 'refusal must not write any artifact')
        })
      }

      it(`start runtime refusal preserves ${plat} wrapper and never stops or starts the service`, { skip: plat !== 'win32' ? posixOnly : false }, () => {
        const stateDir = join(tmpDir, 'state')
        mkdirSync(stateDir)
        const servicePath = join(tmpDir, 'service.def')
        const wrapperPath = join(stateDir, plat === 'win32' ? 'service-wrapper.cmd' : 'service-wrapper.sh')
        const generator = plat === 'win32' ? generateWindowsServiceWrapper : generateServiceWrapper
        const nodePath = plat === 'win32' ? 'C:\\wrapper\\node.exe' : '/wrapper/node'
        const chroxyBin = plat === 'win32' ? 'C:\\wrapper\\cli.js' : '/wrapper/cli.js'
        const wrapper = generator({ nodePath, chroxyBin, pathValue: '/usr/bin' })
        writeFileSync(servicePath, plat === 'darwin' ? generateLaunchdPlist({ nodePath, chroxyBin, wrapperPath, cwd: tmpDir, logDir: tmpDir, pathValue: '/usr/bin' }) : generateSystemdUnit({ nodePath, chroxyBin, wrapperPath, cwd: tmpDir, logDir: tmpDir, pathValue: '/usr/bin' }))
        writeFileSync(wrapperPath, wrapper)
        saveServiceState({ platform: plat, servicePath, wrapperPath, nodePath: '/running/node', chroxyBin: '/running/cli.js' }, stateDir)
        const calls = []
        const probed = []
        assert.throws(() => startService({
          _platform: plat, _stateDir: stateDir, _exec: (...args) => calls.push(args),
          _probe: options => { probed.push(options.exe); return refuse(options) },
        }), err => err.report?.code === 'unsupported-version')
        assert.deepEqual(probed, [nodePath], 'probe the wrapper rather than the state record')
        assert.deepEqual(calls, [])
        assert.equal(readFileSync(wrapperPath, 'utf8'), wrapper)
      })
    }

    for (const plat of ['linux', 'win32']) {
      const absoluteNode = plat === 'win32' ? 'C:\\runtime\\node.exe' : '/runtime/node'
      const absoluteBin = plat === 'win32' ? 'C:\\tree\\cli.js' : '/tree/cli.js'
      const relativePaths = plat === 'win32'
        ? ['node.exe', '.\\node.exe', 'C:node.exe', '\\runtime\\node.exe', '\\\\?\\C:node.exe']
        : ['node', './node', 'runtime/node']
      for (const relative of relativePaths) {
        for (const field of ['nodePath', 'chroxyBin']) {
          const target = { nodePath: absoluteNode, chroxyBin: absoluteBin, [field]: relative }
          for (const mode of ['install', 'start']) {
            it(`${plat} ${mode} refuses relative ${field} ${relative} before effects`, () => {
              const calls = []
              const wrapperPath = join(tmpDir, 'wrapper')
              const wrapper = (plat === 'win32' ? generateWindowsServiceWrapper : generateServiceWrapper)({ ...target, pathValue: '/usr/bin' })
              if (mode === 'start') writeFileSync(wrapperPath, wrapper)
              const config = {
                ...target, _platform: plat, _stateDir: tmpDir, _wrapperPath: wrapperPath,
                _servicePath: join(tmpDir, 'service.def'), _logDir: join(tmpDir, 'logs'),
                _exec: () => calls.push('exec'), _probe: () => { calls.push('probe'); return passingProbe({ exe: relative }) },
              }
              assert.throws(() => (mode === 'start' ? startService : installService)(config),
                err => mode === 'start' ? err.report?.code === 'wrapper-unparseable' : /paths must be absolute/.test(err.message))
              assert.deepEqual(calls, [])
              assert.deepEqual(readdirSync(tmpDir), mode === 'start' ? ['wrapper'] : [])
              if (mode === 'start') assert.equal(readFileSync(wrapperPath, 'utf8'), wrapper)
            })
          }
        }
      }
    }

    for (const invalid of ['missing', 'unparseable']) {
      it(`start refuses a ${invalid} wrapper without service commands`, () => {
        const wrapperPath = join(tmpDir, 'wrapper.sh')
        if (invalid === 'unparseable') writeFileSync(wrapperPath, 'exec "$NODE" cli.js start\n')
        const calls = []
        assert.throws(() => startService({
          _platform: 'linux', _wrapperPath: wrapperPath, _exec: (...args) => calls.push(args),
        }), err => err.report?.code === `wrapper-${invalid === 'missing' ? 'unreadable' : 'unparseable'}`)
        assert.deepEqual(calls, [])
      })
    }

    it('parses quoted POSIX paths and literal backslashes without shell expansion', () => {
      const nodePath = "/odd o'brien/\\node"
      const chroxyBin = '/tree with "quotes"/cli.js'
      assert.deepEqual(parseWrapperExecTarget(generateServiceWrapper({ nodePath, chroxyBin, pathValue: '/usr/bin' })), { nodePath, chroxyBin })
      // A hand-edited wrapper: extra lines and arguments after `start`.
      assert.deepEqual(parseWrapperExecTarget([
        '#!/bin/sh',
        'TOKEN=$(/usr/bin/security find-generic-password -s chroxy -w 2>/dev/null)',
        'if [ -n "$TOKEN" ]; then',
        '  export API_TOKEN="$TOKEN"',
        'fi',
        'exec /opt/node/bin/node /srv/chroxy/cli.js start --no-supervisor',
        '',
      ].join('\n')), { nodePath: '/opt/node/bin/node', chroxyBin: '/srv/chroxy/cli.js' })
      assert.deepEqual(parseWrapperExecTarget('exec "/node path/node" "/tree path/cli.js" start'), { nodePath: '/node path/node', chroxyBin: '/tree path/cli.js' })
      for (const line of ['exec "$NODE" cli.js start', 'exec node cli.js start; reboot', "exec 'unclosed cli.js start", 'exec node cli.js start | sh']) {
        assert.equal(parseWrapperExecTarget(line), null, line)
      }
    })

    it('keeps quoted paths with spaces whole, and never takes a launcher for Node.js', () => {
      const nodePath = "/Users/o'brien/Library/Application Support/fnm/node"
      const chroxyBin = '/my tree/cli.js'
      assert.deepEqual(parseWrapperExecTarget(generateServiceWrapper({ nodePath, chroxyBin, pathValue: '/usr/bin' })), { nodePath, chroxyBin })
      const expected = { nodePath: '/n/node', chroxyBin: '/x/cli.js' }
      for (const line of [
        "exec '/n/node' --require '/a b/p.js' '/x/cli.js' start",
        'exec /n/node --require "/a b/p.js" /x/cli.js start --no-supervisor',
        'exec /n/node /x/cli.js start >> /log 2>&1',
        '# a note ending in a backslash \\\nexec /n/node /x/cli.js start',
      ]) assert.deepEqual(parseWrapperExecTarget(line), expected, line)
      assert.deepEqual(parseWrapperExecTarget('exec /n/node /my\\ tree/cli.js start'), { nodePath: '/n/node', chroxyBin: '/my tree/cli.js' })
      for (const launcher of ['/usr/bin/env node', '/usr/bin/caffeinate -i /n/node', '/usr/bin/nohup /n/node']) {
        assert.equal(parseWrapperExecTarget(`exec ${launcher} /x/cli.js start`), null, launcher)
      }
      for (const line of [
        "exec /n/node /x/cli.js 'start'",
        'exec /n/node /x/cli.js "start" --no-supervisor',
        "exec /n/node /x/cli.js start # it's the default",
        'exec /n/node 2>&1 /x/cli.js start',
        'exec /n/node >/dev/null 2>&1 /x/cli.js start',
        'exec /n/node &>/log /x/cli.js start',
        'exec /n/node >|/log 3<&0 /x/cli.js start',
        "exec /n/node --title 'a;b|c&d' /x/cli.js start",
        'exec /n/node --title "start" /x/cli.js start',
        'exec /n/node --title start /x/cli.js start --name start',
      ]) assert.deepEqual(parseWrapperExecTarget(line), expected, line)
      for (const line of [
        'exec "/n/node /x/cli.js start',
        "exec /n/node '/x/cli.js start",
        'exec /n/node --version && /other/cli.js start',
        'exec /n/node --version || /other/cli.js start',
        'exec /n/node --version | /other/cli.js start',
        'exec /n/node --version ; /other/cli.js start',
        'exec /n/node --version & /other/cli.js start',
        'exec /n/node /x/a.js; /other/cli.js start',
        'exec /n/node /x/a.js&& /other/cli.js start',
      ]) assert.equal(parseWrapperExecTarget(line), null, line)
    })

    it('uses the last exec target after shell setup and continued lines', () => {
      for (const settings of [
        'if [ -f x ]; then . x; fi',
        'for x in a; do echo "$x"; done',
        'while read x; do echo "$x"; done < f',
        'export A=1 NODE_OPTIONS="$(private-options)"',
        '. /options',
        'unset NODE_OPTIONS',
      ]) {
        const content = `${settings}\nexec /old/node /old/cli.js start\nexec /node --require /preload.cjs \\\n/tree/cli.js start\nexec >>log 2>&1`
        assert.deepEqual(parseWrapperExecTarget(content), { nodePath: '/node', chroxyBin: '/tree/cli.js' })
      }
      assert.equal(parseWrapperExecTarget('exec /node /tree/cli.js start\nexec "$NODE" "$CLI" start'), null)
    })

    it('detects Node options only before the CLI, including service job text', () => {
      for (const text of [
        'export NODE_OPTIONS="private"',
        'exec /opt/bin/node --max-old-space-size=4096 /tree/cli.js start',
        '"C:\\n\\node.exe" --max-old-space-size=4096 "C:\\x\\cli.js" start',
        '<string>/opt/bin/node</string>\n<string>--require</string>',
        'program = /opt/bin/node\narguments = {\n /opt/bin/node\n --require\n /tree/cli.js\n start\n}',
      ]) assert.equal(hasServiceOptions(text), true, text)
      for (const text of [
        'exec /opt/bin/node /tree/cli.js start --no-supervisor',
        '<string>/opt/bin/node</string><string>/tree/cli.js</string><string>start</string><string>--no-supervisor</string>',
        'program = /opt/bin/node\narguments = {\n /opt/bin/node\n /tree/cli.js\n start\n --no-supervisor\n}',
      ]) assert.equal(hasServiceOptions(text), false, text)
    })

    for (const plat of ['darwin', 'linux', 'win32']) {
      it(`probes only the ${plat} executable, warning without printing options`, { skip: plat !== 'win32' && process.platform === 'win32' }, () => {
        const servicePath = join(tmpDir, 'service')
        const wrapperPath = join(tmpDir, 'wrapper')
        const nodePath = plat === 'win32' ? 'C:\\node.exe' : '/node'
        const chroxyBin = plat === 'win32' ? 'C:\\tree\\cli.js' : '/tree/cli.js'
        const config = { nodePath, chroxyBin, wrapperPath, pathValue: '/bin', cwd: tmpDir, logDir: tmpDir }
        if (plat !== 'win32') writeFileSync(servicePath, (plat === 'darwin' ? generateLaunchdPlist : generateSystemdUnit)(config))
        writeFileSync(wrapperPath, (plat === 'win32' ? 'set "NODE_OPTIONS=%PRIVATE%"\r\n' + generateWindowsServiceWrapper(config) : 'export NODE_OPTIONS="$(private-options)"\nexec /node --require /private-preload /tree/cli.js start'))
        const seen = [], warnings = []
        const report = probeServiceRuntime({ _platform: plat, _stateDir: tmpDir, _servicePath: servicePath, _wrapperPath: wrapperPath, _keeper: '/fixture/keeper', _warn: text => warnings.push(text), _probe: launch => { seen.push(launch); return { ok: true } } })
        assert.equal(report.ok, true)
        assert.deepEqual(seen, [{ exe: nodePath, keeper: '/fixture/keeper' }])
        assert.deepEqual(warnings, ['Node.js options set in the service are not checked'])
      })
    }

    it('does not refuse a known executable when optional job text cannot be read', () => {
      const wrapperPath = join(tmpDir, 'wrapper')
      writeFileSync(wrapperPath, 'exec /node /tree/cli.js start')
      const report = probeServiceRuntime({ _platform: 'linux', _wrapperPath: wrapperPath, _servicePath: tmpDir, _keeper: '/fixture/keeper', _warn: () => {}, _probe: passingProbe })
      assert.equal(report.ok, true)
      assert.equal(report.exe, '/node')
    })

    it('parses Windows wrapper paths literally and refuses ambiguous batch syntax', () => {
      const cases = [
        ['C:\\Program Files\\nodejs\\node.exe', 'C:\\tree with spaces\\cli.js'],
        ["C:\\o'brien\\node.exe", 'C:\\tree\\cli.js'],
        ['\\\\server\\share\\node.exe', '\\\\server\\share\\cli.js'],
        ['//server/share/node.exe', 'C:/tree/cli.js'],
      ]
      for (const [nodePath, chroxyBin] of cases) {
        const wrapper = generateWindowsServiceWrapper({ nodePath, chroxyBin })
        assert.deepEqual(parseWindowsWrapperExecTarget(wrapper), { nodePath, chroxyBin })
        for (const option of ['--max-old-space-size=4096', '--require "C:\\my app\\preload.cjs"', '--require="C:\\my app\\preload.cjs"', '-r C:\\preload.cjs']) {
          assert.deepEqual(parseWindowsWrapperExecTarget(wrapper.replace(`"${nodePath}" "${chroxyBin}"`, () => `"${nodePath}" ${option} "${chroxyBin}"`)), { nodePath, chroxyBin }, option)
        }
      }
      for (const line of ['"node" "cli.js" start', '"%NODE%" "cli.js" start >> "out" 2>> "err"', '"node" "cli.js" start >> "out" 2>> "err" & shutdown', '"unclosed "cli.js" start >> "out" 2>> "err"']) {
        assert.equal(parseWindowsWrapperExecTarget(line), null, line)
      }
    })

    for (const plat of ['darwin', 'linux', 'win32']) {
      it(`detects the default ${plat} wrapper without service.json`, () => {
        const wrapperPath = join(tmpDir, plat === 'win32' ? 'service-wrapper.cmd' : 'service-wrapper.sh')
        const generate = plat === 'win32' ? generateWindowsServiceWrapper : generateServiceWrapper
        const chroxyBin = plat === 'win32' ? 'C:\\tree with spaces\\cli.js' : '/tree with spaces/cli.js'
        writeFileSync(wrapperPath, generate({ nodePath: plat === 'win32' ? 'C:\\node.exe' : '/node', chroxyBin, pathValue: '/usr/bin' }))
        const found = inspectInstalledService({ _platform: plat, _stateDir: tmpDir })
        assert.equal(found.installed, true)
        assert.equal(found.hasState, false)
        assert.equal(found.wrapperPath, wrapperPath)
        assert.equal(found.wrapperBin, chroxyBin)
        assert.equal(found.drift, false)
      })
    }

    it('reports wrapper failures through the shared service diagnostic helper', () => {
      assert.equal(probeServiceRuntime({ _stateDir: tmpDir }).code, 'wrapper-unreadable')
    })
  })

  describe('resolveChroxyBin()', () => {
    it('returns a string path', () => {
      const bin = resolveChroxyBin()
      assert.equal(typeof bin, 'string')
      assert.ok(bin.length > 0)
    })

    it('returned path exists on disk', () => {
      const bin = resolveChroxyBin()
      assert.ok(existsSync(bin), `Chroxy bin does not exist: ${bin}`)
    })

    it('path ends with cli.js', () => {
      const bin = resolveChroxyBin()
      assert.ok(bin.endsWith('cli.js'), `Expected path ending in cli.js, got ${bin}`)
    })
  })

  describe('loadServiceState() / saveServiceState()', () => {
    it('returns null when no state file exists', () => {
      const state = loadServiceState(tmpDir)
      assert.equal(state, null)
    })

    it('round-trips state correctly', () => {
      const state = {
        installedAt: new Date().toISOString(),
        platform: 'darwin',
        servicePath: '/some/path/com.chroxy.server.plist',
        nodePath: '/opt/homebrew/opt/node@22/bin/node',
        chroxyBin: '/usr/local/lib/node_modules/chroxy/src/cli.js',
      }
      saveServiceState(state, tmpDir)
      const loaded = loadServiceState(tmpDir)
      assert.deepEqual(loaded, state)
    })

    it('saves to service.json in the config dir', () => {
      saveServiceState({ test: true }, tmpDir)
      assert.ok(existsSync(join(tmpDir, 'service.json')))
    })

    it('creates the config directory if needed', () => {
      const nested = join(tmpDir, 'nested', 'dir')
      saveServiceState({ test: true }, nested)
      assert.ok(existsSync(join(nested, 'service.json')))
    })
  })

  describe('installService()', () => {
    it('generates and writes a launchd plist on darwin', () => {
      const serviceDir = join(tmpDir, 'LaunchAgents')
      mkdirSync(serviceDir, { recursive: true })
      const logDir = join(tmpDir, 'logs')
      const stateDir = join(tmpDir, 'state')

      installService({
        nodePath: '/opt/homebrew/opt/node@22/bin/node',
        chroxyBin: '/usr/local/lib/node_modules/chroxy/src/cli.js',
        cwd: '/Users/testuser',
        startAtLogin: false,
        _servicePath: join(serviceDir, 'com.chroxy.server.plist'),
        _logDir: logDir,
        _stateDir: stateDir,
        _skipRegister: true,
        _platform: 'darwin',
      })

      // Service file was written
      const plistPath = join(serviceDir, 'com.chroxy.server.plist')
      assert.ok(existsSync(plistPath), 'Plist file should be created')
      const content = readFileSync(plistPath, 'utf-8')
      assert.ok(content.includes('com.chroxy.server'))
      assert.ok(content.includes('<plist'))

      // Log directory was created
      assert.ok(existsSync(logDir), 'Log directory should be created')

      // State was saved
      const state = loadServiceState(stateDir)
      assert.ok(state)
      assert.equal(state.platform, 'darwin')
      assert.ok(state.servicePath.includes('com.chroxy.server.plist'))
    })

    it('a launchctl/systemctl registration failure on a first install rolls back the definition and wrapper (#8890)', { skip: posixOnly }, () => {
      for (const plat of ['darwin', 'linux']) {
        const serviceDir = join(tmpDir, `rb-${plat}`)
        mkdirSync(serviceDir, { recursive: true })
        const stateDir = join(tmpDir, `rb-state-${plat}`)
        const servicePath = join(serviceDir, 'chroxy.def')
        const wrapperPath = join(stateDir, 'w.sh')
        assert.throws(() => installService({
          nodePath: '/usr/local/bin/node',
          chroxyBin: '/usr/local/lib/node_modules/chroxy/src/cli.js',
          cwd: '/home/testuser',
          _servicePath: servicePath, _wrapperPath: wrapperPath,
          _logDir: join(tmpDir, `rb-logs-${plat}`), _stateDir: stateDir,
          _platform: plat, _exec: () => { throw new Error('bootstrap failed') },
        }), /bootstrap failed/, plat)
        assert.equal(existsSync(servicePath), false, `${plat}: definition removed`)
        assert.equal(existsSync(wrapperPath), false, `${plat}: wrapper removed`)
        assert.equal(loadServiceState(stateDir), null, plat)
      }
    })

    it('generates and writes a systemd unit on linux', () => {
      const serviceDir = join(tmpDir, 'systemd-user')
      mkdirSync(serviceDir, { recursive: true })
      const logDir = join(tmpDir, 'logs')
      const stateDir = join(tmpDir, 'state')

      installService({
        nodePath: '/usr/local/bin/node',
        chroxyBin: '/usr/local/lib/node_modules/chroxy/src/cli.js',
        cwd: '/home/testuser',
        startAtLogin: false,
        _servicePath: join(serviceDir, 'chroxy.service'),
        _logDir: logDir,
        _stateDir: stateDir,
        _skipRegister: true,
        _platform: 'linux',
      })

      const unitPath = join(serviceDir, 'chroxy.service')
      assert.ok(existsSync(unitPath), 'Unit file should be created')
      const content = readFileSync(unitPath, 'utf-8')
      assert.ok(content.includes('[Unit]'))
      assert.ok(content.includes('[Service]'))

      // State was saved
      const state = loadServiceState(stateDir)
      assert.ok(state)
      assert.equal(state.platform, 'linux')
    })
  })

  describe('uninstallService()', () => {
    it('removes service file and state', () => {
      // Set up an installed service
      const serviceDir = join(tmpDir, 'LaunchAgents')
      mkdirSync(serviceDir, { recursive: true })
      const servicePath = join(serviceDir, 'com.chroxy.server.plist')
      writeFileSync(servicePath, '<plist>test</plist>')
      const stateDir = join(tmpDir, 'state')
      saveServiceState({
        installedAt: new Date().toISOString(),
        platform: 'darwin',
        servicePath,
        nodePath: '/opt/homebrew/opt/node@22/bin/node',
        chroxyBin: '/some/cli.js',
      }, stateDir)

      assert.ok(existsSync(servicePath))
      assert.ok(existsSync(join(stateDir, 'service.json')))

      uninstallService({
        _stateDir: stateDir,
        _skipUnregister: true,
      })

      // Service file removed
      assert.ok(!existsSync(servicePath), 'Service file should be removed')
      // State file removed
      assert.ok(!existsSync(join(stateDir, 'service.json')), 'State file should be removed')
    })

    it('throws when no service is installed', () => {
      const stateDir = join(tmpDir, 'empty-state')
      mkdirSync(stateDir, { recursive: true })

      assert.throws(() => uninstallService({
        _stateDir: stateDir,
        _skipUnregister: true,
      }), {
        message: /not installed/i,
      })
    })

    it('still removes state even if service file is already gone', () => {
      const stateDir = join(tmpDir, 'state')
      saveServiceState({
        installedAt: new Date().toISOString(),
        platform: 'darwin',
        servicePath: join(tmpDir, 'nonexistent.plist'),
        nodePath: '/opt/homebrew/opt/node@22/bin/node',
        chroxyBin: '/some/cli.js',
      }, stateDir)

      // Should not throw even though the plist doesn't exist
      uninstallService({
        _stateDir: stateDir,
        _skipUnregister: true,
      })

      assert.ok(!existsSync(join(stateDir, 'service.json')))
    })
  })
  describe('startService()', () => {
    it('returns started status for darwin', () => {
      const result = startService({ _skipExec: true, _platform: 'darwin' })
      assert.equal(result.started, true)
      assert.equal(typeof result.message, 'string')
    })

    it('returns started status for linux', () => {
      const result = startService({ _skipExec: true, _platform: 'linux' })
      assert.equal(result.started, true)
      assert.equal(typeof result.message, 'string')
    })

    it('starts the scheduled task on windows (#6647)', () => {
      const result = startService({ _skipExec: true, _platform: 'win32' })
      assert.equal(result.started, true)
      assert.equal(typeof result.message, 'string')
    })
  })

  describe('stopService()', () => {
    it('returns stopped status for darwin', () => {
      const result = stopService({ _skipExec: true, _platform: 'darwin' })
      assert.equal(result.stopped, true)
      assert.equal(typeof result.message, 'string')
    })

    it('returns stopped status for linux', () => {
      const result = stopService({ _skipExec: true, _platform: 'linux' })
      assert.equal(result.stopped, true)
      assert.equal(typeof result.message, 'string')
    })

    it('ends the scheduled task on windows (#6647)', () => {
      const result = stopService({ _skipExec: true, _platform: 'win32' })
      assert.equal(result.stopped, true)
      assert.equal(typeof result.message, 'string')
    })
  })

  describe('getServiceStatus()', () => {
    for (const kind of ['contended', 'unsupported', 'error']) {
      it(`returns a live ${kind} waiter even without a published PID`, t => {
        const dir = mkdtempSync(join(tmpdir(), 'chroxy-wait-status-'))
        t.after(() => rmSync(dir, { recursive: true, force: true }))
        saveServiceState({ installed: true }, dir)
        const receipt = createStateLockReceipt({ dir, kind: 'error', commit: null })
        t.after(receipt.remove)
        receipt.update(kind)
        const status = getServiceStatus({ configDir: dir })
        assert.equal(status.running, false)
        assert.equal(status.pid, null)
        assert.equal(status.waiting.pid, process.pid)
        assert.equal(status.waiting.kind, kind)
        assert.ok(Number.isFinite(Date.parse(status.waiting.since)))
        receipt.remove()
        assert.equal(getServiceStatus({ configDir: dir }).waiting, null)
      })
    }

    for (const connection of ['matching', 'foreign', 'malformed', 'missing']) {
      it(`only a matching ready connection hides receipts (${connection})`, t => {
        const dir = mkdtempSync(join(tmpdir(), 'chroxy-serving-status-'))
        t.after(() => rmSync(dir, { recursive: true, force: true }))
        saveServiceState({ installed: true }, dir)
        writeFileSync(join(dir, 'supervisor.pid'), String(process.pid))
        if (connection !== 'missing') writeFileSync(join(dir, 'connection.json'), connection === 'malformed' ? '{' : JSON.stringify({ pid: connection === 'matching' ? process.pid : 123 }))
        const receipt = createStateLockReceipt({ dir, kind: 'error', commit: null })
        t.after(receipt.remove)
        const status = getServiceStatus({ configDir: dir })
        assert.equal(status.running, true)
        assert.equal(status.waiting === null, connection === 'matching')
      })
    }

    it('returns not installed when no state file', () => {
      const dir = mkdtempSync(join(tmpdir(), 'chroxy-status-'))
      try {
        const status = getServiceStatus({ configDir: dir })
        assert.equal(status.installed, false)
        assert.equal(status.running, false)
        assert.equal(status.pid, null)
        assert.equal(status.stale, false)
      } finally {
        rmSync(dir, { recursive: true })
      }
    })

    it('returns installed but not running when no PID file', () => {
      const dir = mkdtempSync(join(tmpdir(), 'chroxy-status-'))
      try {
        saveServiceState({ installed: true, type: 'launchd' }, dir)
        const status = getServiceStatus({ configDir: dir })
        assert.equal(status.installed, true)
        assert.equal(status.running, false)
        assert.equal(status.pid, null)
        assert.equal(status.stale, false)
      } finally {
        rmSync(dir, { recursive: true })
      }
    })

    it('returns running when PID file has a live process', () => {
      const dir = mkdtempSync(join(tmpdir(), 'chroxy-status-'))
      try {
        saveServiceState({ installed: true, type: 'launchd' }, dir)
        // Use current process PID — guaranteed alive
        writeFileSync(join(dir, 'supervisor.pid'), String(process.pid))
        const status = getServiceStatus({ configDir: dir })
        assert.equal(status.installed, true)
        assert.equal(status.running, true)
        assert.equal(status.pid, process.pid)
        assert.equal(status.stale, false)
      } finally {
        rmSync(dir, { recursive: true })
      }
    })

    it('detects stale PID file for dead process', () => {
      const dir = mkdtempSync(join(tmpdir(), 'chroxy-status-'))
      try {
        saveServiceState({ installed: true, type: 'launchd' }, dir)
        // Use a PID that almost certainly does not exist
        writeFileSync(join(dir, 'supervisor.pid'), '99999999')
        const status = getServiceStatus({ configDir: dir })
        assert.equal(status.installed, true)
        assert.equal(status.running, false)
        assert.equal(status.pid, null)
        assert.equal(status.stale, true)
      } finally {
        rmSync(dir, { recursive: true })
      }
    })

    it('handles invalid PID file content', () => {
      const dir = mkdtempSync(join(tmpdir(), 'chroxy-status-'))
      try {
        saveServiceState({ installed: true, type: 'launchd' }, dir)
        writeFileSync(join(dir, 'supervisor.pid'), 'not-a-number')
        const status = getServiceStatus({ configDir: dir })
        assert.equal(status.installed, true)
        assert.equal(status.running, false)
        assert.equal(status.pid, null)
        assert.equal(status.stale, false)
      } finally {
        rmSync(dir, { recursive: true })
      }
    })

    it('treats existing state without installed flag as installed', () => {
      const dir = mkdtempSync(join(tmpdir(), 'chroxy-status-'))
      try {
        // saveServiceState from install flow uses installedAt, not installed: true
        // But getServiceStatus should handle any truthy state as installed
        saveServiceState({ installedAt: '2026-01-01T00:00:00Z' }, dir)
        const status = getServiceStatus({ configDir: dir })
        // State exists but no explicit installed flag — still counts as installed
        assert.equal(status.installed, true)
      } finally {
        rmSync(dir, { recursive: true })
      }
    })
  })

  describe('getFullServiceStatus()', () => {
    it('returns not installed status', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'chroxy-full-'))
      try {
        const status = await getFullServiceStatus({ configDir: dir })
        assert.equal(status.installed, false)
        assert.equal(status.running, false)
      } finally {
        rmSync(dir, { recursive: true })
      }
    })

    it('reads connection.json when available', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'chroxy-full-'))
      try {
        saveServiceState({ installed: true, type: 'launchd' }, dir)
        writeFileSync(join(dir, 'connection.json'), JSON.stringify({
          wsUrl: 'wss://test.example.com',
          apiToken: 'test-token-12345678',
        }))
        const status = await getFullServiceStatus({ configDir: dir })
        assert.equal(status.installed, true)
        assert.equal(status.connection.wsUrl, 'wss://test.example.com')
        assert.equal(status.connection.apiToken, 'test-token-12345678')
      } finally {
        rmSync(dir, { recursive: true })
      }
    })

    it('reads recent log lines (last 5)', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'chroxy-full-'))
      try {
        saveServiceState({ installed: true, type: 'launchd' }, dir)
        const logDir = join(dir, 'logs')
        mkdirSync(logDir, { recursive: true })
        writeFileSync(join(logDir, 'chroxy-stdout.log'), 'line1\nline2\nline3\nline4\nline5\nline6\nline7\n')
        const status = await getFullServiceStatus({ configDir: dir })
        assert.equal(status.recentLogs.length, 5)
        assert.equal(status.recentLogs[0], 'line3')
        assert.equal(status.recentLogs[4], 'line7')
      } finally {
        rmSync(dir, { recursive: true })
      }
    })

    it('handles missing connection.json gracefully', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'chroxy-full-'))
      try {
        saveServiceState({ installed: true, type: 'launchd' }, dir)
        const status = await getFullServiceStatus({ configDir: dir })
        assert.equal(status.installed, true)
        assert.equal(status.connection, undefined)
      } finally {
        rmSync(dir, { recursive: true })
      }
    })

    it('handles missing log directory gracefully', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'chroxy-full-'))
      try {
        saveServiceState({ installed: true, type: 'launchd' }, dir)
        const status = await getFullServiceStatus({ configDir: dir })
        assert.equal(status.installed, true)
        assert.equal(status.recentLogs, undefined)
      } finally {
        rmSync(dir, { recursive: true })
      }
    })

    it('merges chroxy.log and the stdout capture by timestamp (#7162)', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'chroxy-full-'))
      try {
        saveServiceState({ installed: true, type: 'launchd' }, dir)
        const logDir = join(dir, 'logs')
        mkdirSync(logDir, { recursive: true })
        // The panel-review scenario: the child's chroxy.log holds stale boot
        // chatter, while the supervisor's crash-loop lines (which only ever
        // reach the capture) are newer. The merge must surface the crash loop.
        writeFileSync(join(logDir, 'chroxy.log'),
          '2026-08-15T01:00:00.000Z [INFO] [cli] Server ready\n'
          + '2026-08-15T01:00:01.000Z [INFO] [cli] Tunnel up\n')
        writeFileSync(join(logDir, 'chroxy-stdout.log'),
          '2026-08-15T02:00:00.000Z [INFO] [supervisor] Server child exited (code 1, signal null)\n'
          + '2026-08-15T02:00:01.000Z [INFO] [supervisor] Child ran for 2s | total restarts: 7 | next backoff: 8000ms\n'
          + 'stack trace line without a timestamp\n'
          + '2026-08-15T02:00:09.000Z [INFO] [supervisor] Starting server child (attempt 8)\n')
        // The stderr capture is the third merge source: the supervisor's
        // console.error lines exist only there (Copilot review on PR #7175).
        writeFileSync(join(logDir, 'chroxy-stderr.log'),
          '2026-08-15T02:00:10.000Z [ERROR] [supervisor] Giving up after 8 attempts\n')
        const status = await getFullServiceStatus({ configDir: dir })
        assert.equal(status.recentLogs.length, 5)
        assert.ok(status.recentLogs.at(-1).includes('Giving up after 8 attempts'),
          'stderr capture lines join the merge and the newest line wins the tail')
        assert.ok(status.recentLogs.some(l => l.includes('total restarts: 7')),
          'supervisor crash-loop diagnostics must be visible')
        const traceIdx = status.recentLogs.findIndex(l => l.includes('stack trace'))
        assert.ok(traceIdx > 0
          && status.recentLogs[traceIdx - 1].includes('total restarts'),
          'unstamped lines stay attached to their preceding stamped line')
      } finally {
        rmSync(dir, { recursive: true })
      }
    })

    it('an empty or stale chroxy.log cannot shadow the live capture (#7162)', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'chroxy-full-'))
      try {
        saveServiceState({ installed: true, type: 'launchd' }, dir)
        const logDir = join(dir, 'logs')
        mkdirSync(logDir, { recursive: true })
        writeFileSync(join(logDir, 'chroxy.log'), '')
        writeFileSync(join(logDir, 'chroxy-stdout.log'), 'captured1\n')
        const status = await getFullServiceStatus({ configDir: dir })
        assert.deepEqual(status.recentLogs, ['captured1'],
          'a file-logging-off daemon still gets recent logs from the capture')
      } finally {
        rmSync(dir, { recursive: true })
      }
    })

    it('handles fewer than 5 log lines', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'chroxy-full-'))
      try {
        saveServiceState({ installed: true, type: 'launchd' }, dir)
        const logDir = join(dir, 'logs')
        mkdirSync(logDir, { recursive: true })
        writeFileSync(join(logDir, 'chroxy-stdout.log'), 'only-one-line\n')
        const status = await getFullServiceStatus({ configDir: dir })
        assert.ok(Array.isArray(status.recentLogs))
        assert.equal(status.recentLogs.length, 1)
        assert.equal(status.recentLogs[0], 'only-one-line')
      } finally {
        rmSync(dir, { recursive: true })
      }
    })
  })


  describe('launchctl bootstrap/bootout (#743)', () => {
    it('installService generates bootstrap command args for darwin', () => {
      const serviceDir = join(tmpDir, 'LaunchAgents')
      mkdirSync(serviceDir, { recursive: true })
      const logDir = join(tmpDir, 'logs')
      const stateDir = join(tmpDir, 'state')
      const servicePath = join(serviceDir, 'com.chroxy.server.plist')

      installService({
        nodePath: '/opt/homebrew/opt/node@22/bin/node',
        chroxyBin: '/usr/local/lib/node_modules/chroxy/src/cli.js',
        _servicePath: servicePath,
        _logDir: logDir,
        _stateDir: stateDir,
        _skipRegister: true,
        _platform: 'darwin',
      })

      assert.ok(existsSync(servicePath))
      const state = loadServiceState(stateDir)
      assert.equal(state.platform, 'darwin')
    })

    it('uninstallService cleans up state for darwin', () => {
      const serviceDir = join(tmpDir, 'LaunchAgents')
      mkdirSync(serviceDir, { recursive: true })
      const servicePath = join(serviceDir, 'com.chroxy.server.plist')
      writeFileSync(servicePath, '<plist>test</plist>')
      const stateDir = join(tmpDir, 'state2')
      saveServiceState({
        installedAt: new Date().toISOString(),
        platform: 'darwin',
        servicePath,
        nodePath: '/opt/homebrew/opt/node@22/bin/node',
        chroxyBin: '/some/cli.js',
      }, stateDir)

      uninstallService({
        _stateDir: stateDir,
        _skipUnregister: true,
      })

      assert.ok(!existsSync(servicePath))
      assert.ok(!existsSync(join(stateDir, 'service.json')))
    })
  })

  describe('service stop with KeepAlive (#748)', () => {
    it('stopService returns stopped status with _skipExec on darwin', () => {
      const result = stopService({ _skipExec: true, _platform: 'darwin' })
      assert.equal(result.stopped, true)
    })

    it('startService returns started status with _skipExec on darwin', () => {
      const result = startService({ _skipExec: true, _platform: 'darwin' })
      assert.equal(result.started, true)
    })
  })

  describe('getFullServiceStatus fetch timeout and port parsing (#745)', () => {
    it('handles fetch timeout when server is not responding', async (t) => {
      const fetchMock = t.mock.method(globalThis, 'fetch', async () => {
        throw new DOMException('Simulated health-probe timeout', 'TimeoutError')
      })
      const dir = mkdtempSync(join(tmpdir(), 'chroxy-timeout-'))
      try {
        saveServiceState({ installed: true, type: 'launchd' }, dir)
        writeFileSync(join(dir, 'supervisor.pid'), String(process.pid))
        const status = await getFullServiceStatus({ configDir: dir })
        assert.equal(status.installed, true)
        assert.equal(status.running, true)
        assert.equal(status.health, null)
        assert.equal(fetchMock.mock.callCount(), 1)
        const [url, options] = fetchMock.mock.calls[0].arguments
        assert.equal(url, 'http://127.0.0.1:8765/')
        assert.ok(options.signal instanceof AbortSignal)
      } finally {
        rmSync(dir, { recursive: true })
      }
    })

    it('reads port from config.json when available', async (t) => {
      const fetchMock = t.mock.method(globalThis, 'fetch', async () => {
        throw new DOMException('Simulated health-probe timeout', 'TimeoutError')
      })
      const dir = mkdtempSync(join(tmpdir(), 'chroxy-timeout-'))
      try {
        saveServiceState({ installed: true, type: 'launchd' }, dir)
        writeFileSync(join(dir, 'supervisor.pid'), String(process.pid))
        writeFileSync(join(dir, 'config.json'), JSON.stringify({ port: 9999 }))
        const status = await getFullServiceStatus({ configDir: dir })
        assert.equal(status.installed, true)
        assert.equal(status.health, null)
        assert.equal(fetchMock.mock.callCount(), 1)
        const [url, options] = fetchMock.mock.calls[0].arguments
        assert.equal(url, 'http://127.0.0.1:9999/')
        assert.ok(options.signal instanceof AbortSignal)
      } finally {
        rmSync(dir, { recursive: true })
      }
    })

    it('falls back to default port 8765 when no port info available', async (t) => {
      const fetchMock = t.mock.method(globalThis, 'fetch', async () => {
        throw new DOMException('Simulated health-probe timeout', 'TimeoutError')
      })
      const dir = mkdtempSync(join(tmpdir(), 'chroxy-timeout-'))
      try {
        saveServiceState({ installed: true, type: 'launchd' }, dir)
        writeFileSync(join(dir, 'supervisor.pid'), String(process.pid))
        const status = await getFullServiceStatus({ configDir: dir })
        assert.equal(status.health, null)
        assert.equal(fetchMock.mock.callCount(), 1)
        const [url, options] = fetchMock.mock.calls[0].arguments
        assert.equal(url, 'http://127.0.0.1:8765/')
        assert.ok(options.signal instanceof AbortSignal)
      } finally {
        rmSync(dir, { recursive: true })
      }
    })
  })


  describe('startService error handling when servicePath is missing (#756)', () => {
    it('throws when state has a servicePath that no longer exists on disk', () => {
      const stateDir = mkdtempSync(join(tmpdir(), 'chroxy-stale-state-'))
      try {
        // Point servicePath at a file that does not exist
        saveServiceState({
          installedAt: new Date().toISOString(),
          platform: 'darwin',
          servicePath: join(stateDir, 'nonexistent.plist'),
          nodePath: '/opt/homebrew/opt/node@22/bin/node',
          chroxyBin: '/some/cli.js',
        }, stateDir)

        // Should throw before reaching launchctl because the plist is missing
        assert.throws(() => startService({
          _platform: 'darwin',
          _stateDir: stateDir,
        }), {
          message: /not found.*stale.*chroxy service install/i,
        })
      } finally {
        rmSync(stateDir, { recursive: true, force: true })
      }
    })

    it('accepts _stateDir option for loading state', () => {
      const stateDir = mkdtempSync(join(tmpdir(), 'chroxy-statedir-'))
      try {
        // With _skipExec, verify the _stateDir parameter is wired through
        const result = startService({ _skipExec: true, _platform: 'darwin', _stateDir: stateDir })
        assert.equal(result.started, true)
      } finally {
        rmSync(stateDir, { recursive: true, force: true })
      }
    })

    it('still works with _skipExec when no state exists', () => {
      // _skipExec bypasses the actual exec calls — should succeed regardless
      const result = startService({ _skipExec: true, _platform: 'darwin' })
      assert.equal(result.started, true)
    })
  })

  // ---- #5491: launchd robustness (PATH baking, keychain wrapper, start UX) ----

  describe('resolveClaudeBin() (#5491 gap 1)', () => {
    it('returns the path resolved by `which claude`', { skip: posixOnly }, () => {
      // Inject a fake `which` that points at a real file (this test file).
      const fakePath = fileURLToPath(import.meta.url)
      const which = (cmd, args) => {
        assert.equal(cmd, 'which')
        assert.deepEqual(args, ['claude'])
        return fakePath + '\n'
      }
      const resolved = resolveClaudeBin({ _which: which })
      assert.equal(resolved, fakePath)
    })

    it('throws an actionable error when claude cannot be resolved', () => {
      const which = () => {
        const err = new Error('which: no claude')
        throw err
      }
      assert.throws(() => resolveClaudeBin({ _which: which }), {
        message: /claude.*CLI|install claude code/i,
      })
    })

    it('throws when `which` returns a path that does not exist', () => {
      const which = () => '/nonexistent/path/to/claude\n'
      assert.throws(() => resolveClaudeBin({ _which: which }), {
        message: /claude/i,
      })
    })
  })

  describe('buildServicePath() (#5491 gap 1)', () => {
    it('includes the node and claude bin dirs', () => {
      const p = buildServicePath({
        nodePath: '/opt/homebrew/opt/node@22/bin/node',
        claudeBin: '/Users/me/.local/bin/claude',
      })
      const parts = p.split(':')
      assert.ok(parts.includes('/opt/homebrew/opt/node@22/bin'))
      assert.ok(parts.includes('/Users/me/.local/bin'))
      // node and claude dirs come before system dirs
      assert.ok(parts.indexOf('/opt/homebrew/opt/node@22/bin') < parts.indexOf('/usr/bin'))
      assert.ok(parts.indexOf('/Users/me/.local/bin') < parts.indexOf('/usr/bin'))
    })

    it('still includes system dirs', () => {
      const p = buildServicePath({ nodePath: '/usr/local/bin/node' })
      assert.ok(p.includes('/usr/bin'))
      assert.ok(p.includes('/bin'))
    })

    it('does not duplicate a dir that holds both binaries', () => {
      const p = buildServicePath({
        nodePath: '/usr/local/bin/node',
        claudeBin: '/usr/local/bin/claude',
      })
      const occurrences = p.split(':').filter(d => d === '/usr/local/bin').length
      assert.equal(occurrences, 1)
    })
  })

  describe('generateLaunchdPlist() with baked claude PATH (#5491 gap 1)', () => {
    it('bakes the claude bin dir into the plist PATH', () => {
      const plist = generateLaunchdPlist({
        nodePath: '/opt/homebrew/opt/node@22/bin/node',
        chroxyBin: '/some/cli.js',
        claudeBin: '/Users/me/.local/bin/claude',
        cwd: '/Users/me',
      })
      assert.ok(plist.includes('<key>PATH</key>'))
      assert.ok(plist.includes('/Users/me/.local/bin'))
      assert.ok(plist.includes('/opt/homebrew/opt/node@22/bin'))
    })

    it('execs the wrapper when wrapperPath is provided', () => {
      const plist = generateLaunchdPlist({
        nodePath: '/n/node',
        chroxyBin: '/c/cli.js',
        wrapperPath: '/Users/me/.chroxy/service-wrapper.sh',
        cwd: '/Users/me',
      })
      assert.ok(plist.includes('<string>/Users/me/.chroxy/service-wrapper.sh</string>'))
      // Direct node+start args are replaced by the wrapper
      assert.ok(!plist.includes('<string>start</string>'))
    })
  })

  describe('generateSystemdUnit() with baked claude PATH (#5491 gap 1)', () => {
    it('bakes the claude bin dir into Environment=PATH', () => {
      const unit = generateSystemdUnit({
        nodePath: '/usr/local/bin/node',
        chroxyBin: '/some/cli.js',
        claudeBin: '/home/me/.local/bin/claude',
        cwd: '/home/me',
      })
      assert.ok(unit.includes('Environment=PATH='))
      assert.ok(unit.includes('/home/me/.local/bin'))
    })

    it('uses the wrapper in ExecStart when wrapperPath is provided', () => {
      const unit = generateSystemdUnit({
        nodePath: '/usr/local/bin/node',
        chroxyBin: '/some/cli.js',
        wrapperPath: '/home/me/.chroxy/service-wrapper.sh',
        cwd: '/home/me',
      })
      assert.ok(unit.includes('ExecStart=/home/me/.chroxy/service-wrapper.sh'))
    })
  })

  describe('generateServiceWrapper() (#5491 gap 2)', () => {
    const config = {
      nodePath: '/opt/homebrew/opt/node@22/bin/node',
      chroxyBin: '/some/cli.js',
      pathValue: '/opt/homebrew/opt/node@22/bin:/usr/bin:/bin',
      cwd: '/Users/me',
    }

    it('is a POSIX sh script', () => {
      const w = generateServiceWrapper(config)
      assert.ok(w.startsWith('#!/bin/sh'))
    })

    it('resolves the api token from the keychain via /usr/bin/security', () => {
      const w = generateServiceWrapper(config)
      assert.ok(w.includes('/usr/bin/security find-generic-password'))
      assert.ok(w.includes("-s 'chroxy'"))
      assert.ok(w.includes("-a 'api-token'"))
      assert.ok(w.includes('export API_TOKEN='))
    })

    it('resolves the discord webhook from the keychain (relates to #5490)', () => {
      const w = generateServiceWrapper(config)
      assert.ok(w.includes("-s 'chroxy-discord-webhook'"))
      assert.ok(w.includes("-a 'webhook-url'"))
      assert.ok(w.includes('export CHROXY_DISCORD_WEBHOOK_URL='))
    })

    it('reads the keychain gracefully (suppresses errors, guards empty)', () => {
      const w = generateServiceWrapper(config)
      // security errors are swallowed (2>/dev/null) and empty values skipped
      assert.ok(w.includes('2>/dev/null'))
      assert.ok(/if \[ -n "\$_val" \]/.test(w))
    })

    it('exports the baked PATH and execs the server', () => {
      const w = generateServiceWrapper(config)
      assert.ok(w.includes('export PATH='))
      assert.ok(w.includes(config.pathValue))
      assert.ok(w.includes(`exec '${config.nodePath}' '${config.chroxyBin}' start`))
    })

    it('does NOT embed any token value in the script', () => {
      const w = generateServiceWrapper(config)
      // The token is resolved at runtime; only the security invocation appears.
      assert.ok(!w.includes('API_TOKEN=sk-'))
    })
  })

  describe('writeServiceWrapper() (#5491 gap 2)', () => {
    it('writes the wrapper 0700 (owner rwx only)', { skip: posixOnly }, () => {
      const wrapperPath = join(tmpDir, '.chroxy', 'service-wrapper.sh')
      writeServiceWrapper(wrapperPath, '#!/bin/sh\necho hi\n')
      assert.ok(existsSync(wrapperPath))
      const mode = statSync(wrapperPath).mode & 0o777
      assert.equal(mode, 0o700, `expected 0700, got ${mode.toString(8)}`)
    })

    it('creates the parent directory if missing', () => {
      const wrapperPath = join(tmpDir, 'nested', 'dir', 'service-wrapper.sh')
      writeServiceWrapper(wrapperPath, '#!/bin/sh\n')
      assert.ok(existsSync(wrapperPath))
    })
  })

  describe('installService() writes wrapper and bakes PATH (#5491)', () => {
    it('writes a 0700 wrapper with the security invocation on darwin', { skip: posixOnly }, () => {
      const serviceDir = join(tmpDir, 'LaunchAgents')
      mkdirSync(serviceDir, { recursive: true })
      const logDir = join(tmpDir, 'logs')
      const stateDir = join(tmpDir, 'state')

      installService({
        nodePath: '/opt/homebrew/opt/node@22/bin/node',
        chroxyBin: '/some/cli.js',
        claudeBin: '/Users/me/.local/bin/claude',
        cwd: '/Users/me',
        _servicePath: join(serviceDir, 'com.chroxy.server.plist'),
        _logDir: logDir,
        _stateDir: stateDir,
        _skipRegister: true,
        _platform: 'darwin',
      })

      const wrapperPath = join(stateDir, 'service-wrapper.sh')
      assert.ok(existsSync(wrapperPath), 'wrapper should be written')
      const mode = statSync(wrapperPath).mode & 0o777
      assert.equal(mode, 0o700)
      const wrapper = readFileSync(wrapperPath, 'utf-8')
      assert.ok(wrapper.includes('/usr/bin/security find-generic-password'))

      // Plist execs the wrapper and bakes claude into PATH
      const plist = readFileSync(join(serviceDir, 'com.chroxy.server.plist'), 'utf-8')
      assert.ok(plist.includes(wrapperPath))
      assert.ok(plist.includes('/Users/me/.local/bin'))

      // State records claudeBin + wrapperPath
      const state = loadServiceState(stateDir)
      assert.equal(state.claudeBin, '/Users/me/.local/bin/claude')
      assert.equal(state.wrapperPath, wrapperPath)
    })
  })

  describe('service install pinning (#7161)', () => {
    const NODE = '/opt/homebrew/opt/node@22/bin/node'
    const BIN_A = '/work/chroxy-daemon/packages/server/src/cli.js'
    const BIN_B = '/work/chroxy-wt-feature/packages/server/src/cli.js'

    function dirs() {
      const serviceDir = join(tmpDir, 'LaunchAgents')
      mkdirSync(serviceDir, { recursive: true })
      return {
        _servicePath: join(serviceDir, 'com.chroxy.server.plist'),
        _logDir: join(tmpDir, 'logs'),
        _stateDir: join(tmpDir, 'state'),
        _skipRegister: true,
        _platform: 'darwin',
      }
    }
    const install = (chroxyBin, extra = {}) =>
      installService({ nodePath: NODE, chroxyBin, cwd: '/Users/me', ...dirs(), ...extra })

    describe('parseWrapperExecTarget()', () => {
      it('reads back the target generateServiceWrapper bakes in, including quote-escaped paths', () => {
        for (const bin of [BIN_A, "/work/o'brien tree/cli.js"]) {
          const wrapper = generateServiceWrapper({ nodePath: NODE, chroxyBin: bin, pathValue: '/usr/bin' })
          const t = parseWrapperExecTarget(wrapper)
          assert.equal(t?.chroxyBin, bin)
          assert.equal(t?.nodePath, NODE)
        }
      })

      it('returns null for text with no exec line, never a guess', () => {
        assert.equal(parseWrapperExecTarget('#!/bin/sh\necho hi\n'), null)
        assert.equal(parseWrapperExecTarget('exec node cli.js serve\n'), null)
      })
    })

    describe('install refuses to re-point an existing service', () => {
      it('throws SERVICE_ALREADY_INSTALLED naming both trees, and writes nothing', () => {
        install(BIN_A)
        const stateDir = dirs()._stateDir
        const wrapperBefore = readFileSync(join(stateDir, 'service-wrapper.sh'), 'utf-8')
        const stateBefore = readFileSync(join(stateDir, 'service.json'), 'utf-8')

        let err
        try { install(BIN_B) } catch (e) { err = e }
        assert.ok(err, 'a second install from another tree must throw')
        assert.equal(err.code, 'SERVICE_ALREADY_INSTALLED')
        assert.ok(err.message.includes(BIN_A), 'names the tree it is pinned to')
        assert.ok(err.message.includes(BIN_B), 'names the tree it would move to')
        assert.ok(err.message.includes('--force'))

        assert.equal(readFileSync(join(stateDir, 'service-wrapper.sh'), 'utf-8'), wrapperBefore)
        assert.equal(readFileSync(join(stateDir, 'service.json'), 'utf-8'), stateBefore)
      })

      it('refuses even for the same tree without --force', () => {
        install(BIN_A)
        assert.throws(() => install(BIN_A), (e) => e.code === 'SERVICE_ALREADY_INSTALLED')
      })

      it('still refuses when service.json is gone but the wrapper remains', () => {
        install(BIN_A)
        rmSync(join(dirs()._stateDir, 'service.json'))
        rmSync(dirs()._servicePath) // leave ONLY the wrapper, so it is the sole signal
        assert.throws(() => install(BIN_B), (e) => e.code === 'SERVICE_ALREADY_INSTALLED' && e.message.includes(BIN_A))
      })

      it('still refuses when only the launchd plist remains', () => {
        const d = dirs()
        writeFileSync(d._servicePath, '<plist/>')
        assert.throws(() => install(BIN_B), (e) => e.code === 'SERVICE_ALREADY_INSTALLED')
      })

      it('--force re-points wrapper, plist and service.json together, booting out the old job first', { skip: posixOnly }, () => {
        install(BIN_A)
        const calls = []
        install(BIN_B, { force: true, _skipRegister: false, _exec: (cmd, args) => { calls.push([cmd, ...args]) } })

        const stateDir = dirs()._stateDir
        assert.equal(parseWrapperExecTarget(readFileSync(join(stateDir, 'service-wrapper.sh'), 'utf-8'))?.chroxyBin, BIN_B)
        assert.equal(loadServiceState(stateDir).chroxyBin, BIN_B)
        const verbs = calls.map((c) => c[1])
        assert.deepEqual(verbs, ['bootout', 'bootstrap'], 'bootout must precede bootstrap on a forced reinstall')
      })

      it('a fresh install does not bootout anything', { skip: posixOnly }, () => {
        const calls = []
        install(BIN_A, { _skipRegister: false, _exec: (cmd, args) => { calls.push([cmd, ...args]) } })
        assert.deepEqual(calls.map((c) => c[1]), ['bootstrap'])
      })
    })

    describe('refusal message', () => {
      it('different tree: names --force and the new tree; offers uninstall when service.json exists', () => {
        install(BIN_A)
        let msg
        try { install(BIN_B) } catch (e) { msg = e.message }
        assert.ok(msg.includes(`--force to re-point it at ${BIN_B}`), 'names --force and the destination')
        assert.ok(msg.includes('chroxy service uninstall" first'), 'uninstall offered while it can work')
        assert.ok(!msg.includes('will not work'))
      })

      it('same tree: does not claim the daemon switches trees', () => {
        install(BIN_A)
        let msg
        try { install(BIN_A) } catch (e) { msg = e.message }
        assert.ok(msg.includes('--force'))
        assert.ok(msg.includes('same tree, nothing moves'))
        assert.ok(!msg.includes('switches to that tree'))
      })

      it('service.json missing: says uninstall cannot work and names --force as the recovery', () => {
        install(BIN_A)
        rmSync(join(dirs()._stateDir, 'service.json'))
        let msg
        try { install(BIN_B) } catch (e) { msg = e.message }
        assert.ok(msg.includes('--force'))
        assert.ok(msg.includes('will not work'), 'explains uninstall is unusable here')
        assert.ok(!msg.includes('Or run "chroxy service uninstall"'), 'does not offer a command that fails')
      })

      it('uninstall genuinely fails without service.json (the premise of the message above)', () => {
        install(BIN_A)
        rmSync(join(dirs()._stateDir, 'service.json'))
        assert.throws(() => uninstallService({ _stateDir: dirs()._stateDir, _skipUnregister: true }), /not installed/)
      })
    })

    describe('forced reinstall on systemd and the wrapper read-back', () => {
      const linux = (extra = {}) => {
        const d = dirs()
        return { ...d, _servicePath: join(tmpDir, 'systemd-user', 'chroxy.service'), _platform: 'linux', ...extra }
      }
      it('--force daemon-reloads before enable; a fresh install does not', () => {
        const calls = []
        const exec = (cmd, args) => { calls.push(args.join(' ')) }
        installService({ nodePath: NODE, chroxyBin: BIN_A, cwd: '/h', ...linux({ _skipRegister: false, _exec: exec }) })
        assert.deepEqual(calls, ['--user enable --now chroxy.service'])
        calls.length = 0
        installService({ nodePath: NODE, chroxyBin: BIN_B, cwd: '/h', force: true, ...linux({ _skipRegister: false, _exec: exec }) })
        assert.deepEqual(calls, ['--user daemon-reload', '--user enable --now chroxy.service'])
      })

      it('install aborts and records nothing when the written wrapper execs a different tree', () => {
        const lying = (cfg) => generateServiceWrapper({ ...cfg, chroxyBin: BIN_B })
        assert.throws(
          () => install(BIN_A, { _generateWrapper: lying }),
          (e) => e.message.includes('refusing to record') && e.message.includes(BIN_B),
        )
        assert.equal(loadServiceState(dirs()._stateDir), null)
      })

      it('install aborts when the wrapper cannot be parsed back', () => {
        assert.throws(
          () => install(BIN_A, { _generateWrapper: () => '#!/bin/sh\necho nothing\n' }),
          /unparseable/,
        )
        assert.equal(loadServiceState(dirs()._stateDir), null)
      })
    })

    describe('service.json records what the wrapper execs', () => {
      it('the recorded chroxyBin equals the wrapper exec target after install', () => {
        install(BIN_A)
        const stateDir = dirs()._stateDir
        const onDisk = parseWrapperExecTarget(readFileSync(join(stateDir, 'service-wrapper.sh'), 'utf-8'))
        assert.equal(loadServiceState(stateDir).chroxyBin, onDisk.chroxyBin)
      })

      it('inspectInstalledService reports drift when the two records disagree', () => {
        install(BIN_A)
        const stateDir = dirs()._stateDir
        saveServiceState({ ...loadServiceState(stateDir), chroxyBin: BIN_B }, stateDir)
        const found = inspectInstalledService({ _stateDir: stateDir })
        assert.equal(found.recordedBin, BIN_B)
        assert.equal(found.wrapperBin, BIN_A)
        assert.equal(found.drift, true)
        assert.throws(
          () => assertReinstallAllowed({ chroxyBin: BIN_B, inspect: { _stateDir: stateDir } }),
          (e) => e.message.includes('disagree') && e.message.includes(BIN_A) && e.message.includes(BIN_B),
        )
      })

      it('reports no drift for a consistent install and none for a fresh state dir', () => {
        install(BIN_A)
        assert.equal(inspectInstalledService({ _stateDir: dirs()._stateDir }).drift, false)
        const empty = inspectInstalledService({ _stateDir: join(tmpDir, 'nowhere') })
        assert.equal(empty.installed, false)
        assert.equal(empty.drift, false)
      })
    })

    describe('checkChroxyTree() / assertChroxyTreeReady() preflight', () => {
      function makeTree(root, deps, opts = {}) {
        mkdirSync(join(root, 'src'), { recursive: true })
        writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'srv', dependencies: deps }))
        writeFileSync(join(root, 'src', 'cli.js'), '')
        for (const [name, pkg] of Object.entries(opts.installed || {})) {
          const dir = join(opts.nodeModules || join(root, 'node_modules'), name)
          mkdirSync(dir, { recursive: true })
          writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, ...pkg }))
        }
        return join(root, 'src', 'cli.js')
      }

      it('passes a complete tree', () => {
        const bin = makeTree(join(tmpDir, 'ok'), { a: '1', b: '1' }, { installed: { a: {}, b: {} } })
        assert.deepEqual(checkChroxyTree(bin).problems, [])
        assert.doesNotThrow(() => assertChroxyTreeReady(bin))
      })

      it('fails when node_modules is absent altogether', () => {
        const bin = makeTree(join(tmpDir, 'bare'), { a: '1' })
        assert.throws(() => assertChroxyTreeReady(bin), (e) =>
          e.code === 'SERVICE_TREE_NOT_READY' && e.message.includes('a is not installed') && e.message.includes('npm install'))
      })

      it('names the one missing dependency (the openai crash loop from the issue)', () => {
        const bin = makeTree(join(tmpDir, 'stale'), { a: '1', openai: '1' }, { installed: { a: {} } })
        const { problems } = checkChroxyTree(bin)
        assert.deepEqual(problems, ['openai is not installed'])
      })

      it('accepts a dependency hoisted into a parent node_modules', () => {
        const root = join(tmpDir, 'mono', 'packages', 'server')
        const bin = makeTree(root, { a: '1' }, { installed: { a: {} }, nodeModules: join(tmpDir, 'mono', 'node_modules') })
        assert.deepEqual(checkChroxyTree(bin).problems, [])
      })

      it('flags a linked workspace package whose built entry is missing', () => {
        const bin = makeTree(join(tmpDir, 'unbuilt'), { w: '1' }, { installed: { w: { main: './dist/index.js' } } })
        const { problems } = checkChroxyTree(bin)
        assert.equal(problems.length, 1)
        assert.ok(problems[0].includes('./dist/index.js'))
      })

      describe('package main is resolved the way Node does', () => {
        const withMain = (name, main, files) => {
          const root = join(tmpDir, name)
          const bin = makeTree(root, { w: '1' }, { installed: { w: { main } } })
          for (const f of files) {
            const full = join(root, 'node_modules', 'w', f)
            mkdirSync(join(full, '..'), { recursive: true })
            writeFileSync(full, '')
          }
          return bin
        }
        it('accepts an extensionless main that resolves to .js', () => {
          assert.deepEqual(checkChroxyTree(withMain('ext', './lib/index', ['lib/index.js'])).problems, [])
        })
        it('accepts a main without a leading ./', () => {
          assert.deepEqual(checkChroxyTree(withMain('noprefix', 'lib/index.js', ['lib/index.js'])).problems, [])
        })
        it('accepts a main that is a directory holding index.js', () => {
          assert.deepEqual(checkChroxyTree(withMain('dir', './lib', ['lib/index.js'])).problems, [])
        })
        it('accepts .json main', () => {
          assert.deepEqual(checkChroxyTree(withMain('json', './data', ['data.json'])).problems, [])
        })
        it('still flags an extensionless main that resolves to nothing', () => {
          assert.equal(checkChroxyTree(withMain('gone', './lib/index', [])).problems.length, 1)
        })
        it('flags a main without ./ that does not exist (no longer silently skipped)', () => {
          assert.equal(checkChroxyTree(withMain('gone2', 'dist/index.js', [])).problems.length, 1)
        })
        it('does not accept an empty directory as a file main', () => {
          const bin = withMain('emptydir', './lib', [])
          mkdirSync(join(tmpDir, 'emptydir', 'node_modules', 'w', 'lib'), { recursive: true })
          assert.equal(checkChroxyTree(bin).problems.length, 1)
        })
      })

      it('follows a symlinked bin to the real tree', { skip: posixOnly }, () => {
        const bin = makeTree(join(tmpDir, 'real'), { a: '1' })
        const link = join(tmpDir, 'bin-link.js')
        symlinkSync(bin, link)
        assert.deepEqual(checkChroxyTree(link).problems, ['a is not installed'])
      })

      it('treats an unlocatable package.json as a failure, not a pass', () => {
        const lone = join(tmpDir, 'lone')
        mkdirSync(lone, { recursive: true })
        writeFileSync(join(lone, 'cli.js'), '')
        // Only meaningful when no ancestor of the temp dir carries a package.json.
        let hasAncestor = false
        for (let d = tmpDir, prev = null; d !== prev; prev = d, d = join(d, '..')) {
          if (existsSync(join(d, 'package.json'))) { hasAncestor = true; break }
        }
        if (hasAncestor) return
        const { problems, root } = checkChroxyTree(join(lone, 'cli.js'))
        assert.equal(root, null)
        assert.equal(problems.length, 1)
        assert.throws(() => assertChroxyTreeReady(join(lone, 'cli.js')), (e) => e.code === 'SERVICE_TREE_NOT_READY')
      })

      it('fails for a bin that does not exist', () => {
        assert.equal(checkChroxyTree(join(tmpDir, 'missing.js')).problems.length, 1)
      })

      it('passes against this repo\'s real server tree (offline, fast)', () => {
        const here = fileURLToPath(new URL('../src/cli.js', import.meta.url))
        // #7041: the preflight is synchronous fs checks only, so it cannot hang on a
        // network or a subprocess; a wall-clock "must be fast" bound added nothing
        // but a way to fail on a loaded runner.
        assert.deepEqual(checkChroxyTree(here).problems, [])
      })
    })

    describe('CLI wiring', () => {
      const cmdSrc = readFileSync(fileURLToPath(new URL('../src/cli/service-cmd.js', import.meta.url)), 'utf-8')
      it('install calls the reinstall guard, the preflight, and passes --force through', () => {
        assert.ok(/assertReinstallAllowed\(\{ chroxyBin, force: options\.force === true \}\)/.test(cmdSrc), 'guard wired')
        assert.ok(/assertChroxyTreeReady\(chroxyBin\)/.test(cmdSrc), 'preflight wired')
        assert.ok(/\.option\('--force'/.test(cmdSrc), '--force declared')
        assert.ok(/force: options\.force === true,\s*\n\s*\}\)/.test(cmdSrc), 'force forwarded to installService')
      })
    })
  })

  describe('uninstallService() removes the wrapper (#5491)', () => {
    it('deletes the wrapper script', () => {
      const serviceDir = join(tmpDir, 'LaunchAgents')
      mkdirSync(serviceDir, { recursive: true })
      const servicePath = join(serviceDir, 'com.chroxy.server.plist')
      writeFileSync(servicePath, '<plist>test</plist>')
      const stateDir = join(tmpDir, 'state')
      const wrapperPath = join(stateDir, 'service-wrapper.sh')
      writeServiceWrapper(wrapperPath, '#!/bin/sh\n')
      saveServiceState({
        installedAt: new Date().toISOString(),
        platform: 'darwin',
        servicePath,
        wrapperPath,
        nodePath: '/n/node',
        chroxyBin: '/c/cli.js',
      }, stateDir)

      assert.ok(existsSync(wrapperPath))
      uninstallService({ _stateDir: stateDir, _skipUnregister: true })
      assert.ok(!existsSync(wrapperPath), 'wrapper should be removed')
    })
  })

  describe('startService() bootout-then-bootstrap + EIO hint (#5491 gap 3)', () => {
    it('boots out the stale label before bootstrapping', { skip: posixOnly }, () => {
      const serviceDir = join(tmpDir, 'LaunchAgents')
      mkdirSync(serviceDir, { recursive: true })
      const servicePath = join(serviceDir, 'com.chroxy.server.plist')
      writeFileSync(servicePath, generateLaunchdPlist({ wrapperPath: join(tmpDir, 'state', 'service-wrapper.sh'), nodePath: '/n/node', chroxyBin: '/c/cli.js', cwd: tmpDir, logDir: tmpDir, pathValue: '/usr/bin' }))
      const stateDir = join(tmpDir, 'state')
      saveServiceState({
        installedAt: new Date().toISOString(),
        platform: 'darwin',
        servicePath,
        nodePath: '/n/node',
        chroxyBin: '/c/cli.js',
      }, stateDir)

      writeFileSync(join(stateDir, 'service-wrapper.sh'), generateServiceWrapper({ nodePath: '/n/node', chroxyBin: '/c/cli.js', pathValue: '/usr/bin' }))

      const calls = []
      const exec = (cmd, args) => { calls.push([cmd, ...args]) }
      const result = startService({ _platform: 'darwin', _stateDir: stateDir, _exec: exec })

      assert.equal(result.started, true)
      // bootout must precede bootstrap
      const bootoutIdx = calls.findIndex(c => c.includes('bootout'))
      const bootstrapIdx = calls.findIndex(c => c.includes('bootstrap'))
      assert.ok(bootoutIdx >= 0, 'should call bootout')
      assert.ok(bootstrapIdx >= 0, 'should call bootstrap')
      assert.ok(bootoutIdx < bootstrapIdx, 'bootout must run before bootstrap')
    })

    it('ignores bootout failure (label not loaded) and still bootstraps', { skip: posixOnly }, () => {
      const serviceDir = join(tmpDir, 'LaunchAgents')
      mkdirSync(serviceDir, { recursive: true })
      const servicePath = join(serviceDir, 'com.chroxy.server.plist')
      writeFileSync(servicePath, generateLaunchdPlist({ wrapperPath: join(tmpDir, 'state', 'service-wrapper.sh'), nodePath: '/n/node', chroxyBin: '/c/cli.js', cwd: tmpDir, logDir: tmpDir, pathValue: '/usr/bin' }))
      const stateDir = join(tmpDir, 'state')
      saveServiceState({
        installedAt: new Date().toISOString(),
        platform: 'darwin',
        servicePath,
        nodePath: '/n/node',
        chroxyBin: '/c/cli.js',
      }, stateDir)

      writeFileSync(join(stateDir, 'service-wrapper.sh'), generateServiceWrapper({ nodePath: '/n/node', chroxyBin: '/c/cli.js', pathValue: '/usr/bin' }))

      let bootstrapped = false
      const exec = (cmd, args) => {
        if (args.includes('bootout')) throw new Error('No such process')
        if (args.includes('bootstrap')) bootstrapped = true
      }
      const result = startService({ _platform: 'darwin', _stateDir: stateDir, _exec: exec })
      assert.equal(result.started, true)
      assert.ok(bootstrapped, 'bootstrap should still run after a failed bootout')
    })

    it('translates Bootstrap failed: 5: Input/output error into an actionable hint', { skip: posixOnly }, () => {
      const serviceDir = join(tmpDir, 'LaunchAgents')
      mkdirSync(serviceDir, { recursive: true })
      const servicePath = join(serviceDir, 'com.chroxy.server.plist')
      writeFileSync(servicePath, generateLaunchdPlist({ wrapperPath: join(tmpDir, 'state', 'service-wrapper.sh'), nodePath: '/n/node', chroxyBin: '/c/cli.js', cwd: tmpDir, logDir: tmpDir, pathValue: '/usr/bin' }))
      const stateDir = join(tmpDir, 'state')
      saveServiceState({
        installedAt: new Date().toISOString(),
        platform: 'darwin',
        servicePath,
        nodePath: '/n/node',
        chroxyBin: '/c/cli.js',
      }, stateDir)

      writeFileSync(join(stateDir, 'service-wrapper.sh'), generateServiceWrapper({ nodePath: '/n/node', chroxyBin: '/c/cli.js', pathValue: '/usr/bin' }))

      const exec = (cmd, args) => {
        if (args.includes('bootout')) return
        if (args.includes('bootstrap')) {
          const err = new Error('Command failed')
          err.stderr = 'Bootstrap failed: 5: Input/output error\n'
          throw err
        }
      }
      assert.throws(
        () => startService({ _platform: 'darwin', _stateDir: stateDir, _exec: exec }),
        (err) => {
          assert.ok(/Input\/output error/.test(err.message), 'mentions the original error')
          assert.ok(/bootout/.test(err.message), 'suggests bootout')
          assert.ok(/chroxy service/i.test(err.message), 'suggests a chroxy command')
          return true
        }
      )
    })
  })

})
