import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DockerByokSession } from '../src/docker-byok-session.js'
import { DockerContainerPool } from '../src/docker-byok-pool.js'
import { DockerBackend } from '../src/environments/backends/docker.js'
import { K8sBackend } from '../src/environments/backends/k8s.js'
import { parseDevContainer, extractMountSource } from '../src/devcontainer-config.js'
import { validateConfig } from '../src/config.js'
import { createDaemonSessionManager } from '../src/server-cli.js'
import { registerProvider } from '../src/providers.js'
import { EnvironmentManager } from '../src/environment-manager.js'

function fixture(config = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'chroxy-dc-launch-')))
  const project = join(base, 'project')
  mkdirSync(project)
  writeFileSync(join(project, '.devcontainer.json'), JSON.stringify(config))
  return { base, project, cleanup: () => rmSync(base, { recursive: true, force: true }) }
}

function dockerStub(onRun = () => {}) {
  const calls = []
  const exec = (cmd, args, opts, cb) => {
    assert.equal(cmd, 'docker')
    calls.push([...args])
    if (args[0] === 'run') onRun(args)
    cb(null, args[0] === 'run' ? `container-${calls.filter(call => call[0] === 'run').length}\n` : '/usr/local\n', '')
  }
  exec.calls = calls
  return exec
}

function sourcesOf(args) {
  return args.flatMap((arg, i) => {
    if (arg === '-v') return [args[i + 1].slice(0, args[i + 1].lastIndexOf(':'))]
    if (arg === '--mount') return [extractMountSource(args[i + 1])]
    return []
  })
}

describe('devcontainer workspace sources', () => {
  for (const parentLink of [false, true]) {
    it(`persistent creation captures the root before reading config through a ${parentLink ? 'parent' : 'cwd'} symlink`, async () => {
      const f = fixture()
      try {
        const outside = join(f.base, 'other')
        mkdirSync(outside)
        if (parentLink) mkdirSync(join(outside, 'project'))
        const link = join(f.base, 'link')
        symlinkSync(parentLink ? f.base : f.project, link, 'dir')
        const cwd = parentLink ? join(link, 'project') : link
        const root = realpathSync(cwd)
        writeFileSync(join(f.project, '.devcontainer.json'), JSON.stringify({ image: 'node:22', mounts: [`${cwd}:/copy:ro`] }))
        const exec = dockerStub()
        const backend = new DockerBackend({ _execFile: exec })
        const create = backend.createEnvironment.bind(backend)
        backend.createEnvironment = opts => {
          assert.equal(opts.image, 'node:22')
          rmSync(link)
          symlinkSync(outside, link, 'dir')
          assert.notEqual(realpathSync(cwd), root)
          return create(opts)
        }
        const manager = new EnvironmentManager({ statePath: join(f.base, 'environments.json'), backend })
        const env = await manager.create({ name: 'local', cwd, devcontainer: true })
        assert.deepEqual(sourcesOf(exec.calls.find(args => args[0] === 'run')), [root, root])
        assert.equal(env.cwd, root)
      } finally { f.cleanup() }
    })
  }

  it('restore captures a stored cwd before awaiting backend operations', async () => {
    const f = fixture()
    try {
      const link = join(f.base, 'link')
      const outside = join(f.base, 'other')
      mkdirSync(outside)
      symlinkSync(f.project, link, 'dir')
      const root = realpathSync(link)
      const exec = dockerStub()
      const backend = new DockerBackend({ _execFile: exec })
      backend.renameEnvironment = async () => {
        rmSync(link)
        symlinkSync(outside, link, 'dir')
      }
      backend.getEnvironmentStatus = async () => true
      const manager = new EnvironmentManager({ statePath: join(f.base, 'environments.json'), backend })
      manager._environments.set('stored', {
        id: 'stored', name: 'local', cwd: link, containerId: 'old-container',
        snapshots: [{ id: 'snapshot', name: 'saved', image: 'node:22' }],
      })
      await manager.restore('stored', 'snapshot')
      assert.deepEqual(sourcesOf(exec.calls.find(args => args[0] === 'run')), [root])
    } finally { f.cleanup() }
  })

  it('restart reuses the existing container without resolving its stored cwd', async () => {
    const f = fixture()
    try {
      const exec = dockerStub()
      const manager = new EnvironmentManager({ statePath: join(f.base, 'environments.json'), _execFile: exec })
      manager._environments.set('stored', {
        id: 'stored', name: 'local', cwd: join(f.base, 'absent'), containerId: 'existing-container',
      })
      await manager.restart('stored')
      assert.deepEqual(exec.calls, [['restart', 'existing-container']])
    } finally { f.cleanup() }
  })

  for (const parentLink of [false, true]) {
    for (const byok of [false, true]) {
      it(`${byok ? 'BYOK' : 'persistent'} retains the canonical root through a changed ${parentLink ? 'parent' : 'cwd'} symlink`, async () => {
        const f = fixture()
        try {
          const outside = join(f.base, 'other')
          mkdirSync(outside)
          const link = join(f.base, 'link')
          const cwd = parentLink ? join(link, 'project') : link
          if (parentLink) mkdirSync(join(outside, 'project'))
          symlinkSync(parentLink ? f.base : f.project, link, 'dir')
          const root = realpathSync(cwd)
          writeFileSync(join(f.project, '.devcontainer.json'), JSON.stringify({ mounts: [`${cwd}:/copy:ro`] }))
          const exec = dockerStub(args => {
            rmSync(link)
            symlinkSync(outside, link, 'dir')
            assert.notEqual(realpathSync(cwd), root)
            assert.deepEqual(sourcesOf(args), [root, root])
          })
          if (byok) {
            const session = new DockerByokSession({ cwd, useDevcontainer: true, _execFile: exec, _pool: null })
            session._resolveDevContainer()
            await session._startContainer()
            await session.destroy()
          } else {
            const backend = new DockerBackend({ _execFile: exec })
            await backend.createEnvironment({
              envId: 'canonical', cwd, image: 'node:22', memoryLimit: '2g', cpuLimit: '2',
              containerUser: 'chroxy', mounts: [`${cwd}:/copy:ro`],
            })
          }
          assert.equal(exec.calls.filter(args => args[0] === 'run').length, 1)
        } finally { f.cleanup() }
      })
    }
  }

  it('BYOK retains the validated root when cwd changes before argv construction', async () => {
    const f = fixture()
    try {
      const link = join(f.base, 'link')
      const outside = join(f.base, 'other')
      mkdirSync(outside)
      symlinkSync(f.project, link, 'dir')
      const root = realpathSync(link)
      writeFileSync(join(f.project, '.devcontainer.json'), JSON.stringify({ mounts: [`${link}:/copy:ro`] }))
      const exec = dockerStub()
      const session = new DockerByokSession({ cwd: link, useDevcontainer: true, _execFile: exec, _pool: null })
      session._resolveDevContainer()
      rmSync(link)
      symlinkSync(outside, link, 'dir')
      await session._startContainer()
      assert.deepEqual(sourcesOf(exec.calls.find(args => args[0] === 'run')), [root, root])
      await session.destroy()
    } finally { f.cleanup() }
  })
})

describe('devcontainer image references', () => {
  for (const image of ['--help', '-image', 'name tag', ' name', 'name ', 'name\ttag', 'name\ntag', 'name\0tag', 'name\x1btag', 'name\x7ftag', '', '   ']) {
    it(`omits invalid image ${JSON.stringify(image)}`, () => {
      const f = fixture({ image })
      try { assert.equal(parseDevContainer(f.project).image, undefined) }
      finally { f.cleanup() }
    })
  }

  for (const image of ['name', 'registry:5000/ns/name:tag', `name@sha256:${'a'.repeat(64)}`]) {
    it(`uses ${image} as the image positional after the option separator`, async () => {
      const f = fixture({ image })
      try {
        assert.equal(parseDevContainer(f.project).image, image)
        const exec = dockerStub()
        const session = new DockerByokSession({ cwd: f.project, useDevcontainer: true, _execFile: exec, _pool: null })
        session._resolveDevContainer()
        await session._startContainer()
        assert.deepEqual(exec.calls.find(args => args[0] === 'run').slice(-4), ['--', image, 'sleep', 'infinity'])
        await session.destroy()
      } finally { f.cleanup() }
    })
  }

  it('uses the default image when a devcontainer image is rejected', async () => {
    const f = fixture({ image: '--help' })
    try {
      const exec = dockerStub()
      const session = new DockerByokSession({ cwd: f.project, useDevcontainer: true, _execFile: exec, _pool: null })
      session._resolveDevContainer()
      await session._startContainer()
      assert.deepEqual(exec.calls.find(args => args[0] === 'run').slice(-4), ['--', 'node:22-slim', 'sleep', 'infinity'])
      await session.destroy()
    } finally { f.cleanup() }
  })
})

describe('devcontainer run settings', () => {
  it('persistent port forwards accept only numeric forms', async () => {
    const f = fixture({ forwardPorts: [3000, '4000', '8080:80', 'localhost:5000', '--help', '3000/udp', '80:90:100', 0, 65536] })
    try {
      const exec = dockerStub()
      const manager = new EnvironmentManager({ statePath: join(f.base, 'environments.json'), _execFile: exec })
      await manager.create({ name: 'local', cwd: f.project, devcontainer: true })
      const args = exec.calls.find(args => args[0] === 'run')
      assert.deepEqual(args.flatMap((arg, i) => arg === '-p' ? [args[i + 1]] : []), ['3000:3000', '4000:4000', '8080:80'])
    } finally { f.cleanup() }
  })

  it('k8s omits devcontainer extra mounts and reports the unsupported format', async t => {
    const f = fixture()
    try {
      const child = join(f.project, 'child')
      mkdirSync(child)
      writeFileSync(join(f.project, '.devcontainer.json'), JSON.stringify({ mounts: [
        `${child}:/child`, `type=bind,source=${f.project},target=/copy`,
      ] }))
      const pods = []
      const backend = new K8sBackend({ _coreV1Api: {
        async createNamespacedSecret() {},
        async createNamespacedPod({ body }) { pods.push(body) },
      } })
      const warnings = []
      t.mock.method(console, 'warn', message => warnings.push(message))
      const manager = new EnvironmentManager({ statePath: join(f.base, 'environments.json'), backend })
      await manager.create({ name: 'local', cwd: f.project, devcontainer: true })
      assert.deepEqual(pods[0].spec.volumes.map(volume => volume.hostPath?.path), [realpathSync(f.project)])
      assert.ok(warnings.some(message => /devcontainer mounts.*(unsupported|ignored)/i.test(message)))
    } finally { f.cleanup() }
  })

  it('keeps supported values in their option slots and ignores unsupported settings', async () => {
    const unsupported = {
      runArgs: ['--name', 'custom'], workspaceFolder: '/custom', workspaceMount: 'custom',
      appPort: [4000], capAdd: ['SYS_PTRACE'], securityOpt: ['label=disable'], privileged: true, init: false,
    }
    const f = fixture({
      ...unsupported, remoteUser: '-user', forwardPorts: ['--help', 3000, '8080:80'],
      containerEnv: { GOOD_KEY: '-value with spaces', 'BAD-KEY': 'omitted' },
    })
    try {
      const parsed = parseDevContainer(f.project)
      for (const key of Object.keys(unsupported)) assert.equal(parsed[key], undefined)
      const exec = dockerStub()
      const session = new DockerByokSession({ cwd: f.project, useDevcontainer: true, _execFile: exec, _pool: null })
      session._resolveDevContainer()
      assert.equal(session._containerUser, 'chroxy')
      await session._startContainer()
      const args = exec.calls.find(args => args[0] === 'run')
      assert.ok(args.includes('--init'))
      assert.equal(args[args.indexOf('-w') + 1], '/workspace')
      assert.equal(args[args.indexOf('--security-opt') + 1], 'no-new-privileges')
      assert.equal(args.filter(arg => arg === '--security-opt').length, 1)
      assert.equal(args.includes('--cap-add'), false)
      assert.equal(args.includes('--privileged'), false)
      assert.equal(args.includes('--name'), false)
      assert.ok(args.includes('GOOD_KEY=-value with spaces'))
      assert.equal(args.some(arg => arg.startsWith('BAD-KEY=')), false)
      assert.deepEqual(args.flatMap((arg, i) => arg === '-p' ? [args[i + 1]] : []), ['3000:3000', '8080:80'])
      await session.destroy()
    } finally { f.cleanup() }
  })
})

describe('devcontainer build paths', () => {
  for (const changed of ['config directory', 'context', 'Dockerfile']) {
    it(`rechecks a changed ${changed} before constructing build arguments`, async () => {
      const f = fixture()
      try {
        const dcDir = join(f.project, '.devcontainer')
        const context = join(f.project, 'context')
        const outside = join(f.base, 'other')
        for (const dir of [dcDir, context, outside]) mkdirSync(dir)
        for (const dir of [context, outside]) writeFileSync(join(dir, 'Dockerfile'), 'FROM node:22-slim\n')
        writeFileSync(join(dcDir, 'devcontainer.json'), JSON.stringify({ build: { context: '../context', dockerfile: 'Dockerfile' } }))
        const exec = dockerStub()
        const session = new DockerByokSession({ cwd: f.project, useDevcontainer: true, allowDevcontainerBuild: true, _execFile: exec, _pool: null })
        session._resolveDevContainer()
        const path = changed === 'config directory' ? dcDir : changed === 'context' ? context : join(context, 'Dockerfile')
        rmSync(path, { recursive: true })
        symlinkSync(changed === 'Dockerfile' ? join(outside, 'Dockerfile') : outside, path)
        await assert.rejects(session._buildDevcontainerImage(), /outside.*project/)
        assert.equal(exec.calls.length, 0)
      } finally { f.cleanup() }
    })
  }

  for (const linked of ['context', 'config directory', 'Dockerfile']) {
    it(`omits a build whose ${linked} resolves outside the project`, async t => {
      const f = fixture()
      try {
        const outside = join(f.base, 'other')
        mkdirSync(outside)
        writeFileSync(join(outside, 'Dockerfile'), 'FROM node:22-slim\n')
        const dcDir = join(f.project, '.devcontainer')
        if (linked === 'config directory') symlinkSync(outside, dcDir, 'dir')
        else mkdirSync(dcDir)
        const build = { dockerfile: 'Dockerfile', context: linked === 'context' ? 'ctx' : '.' }
        writeFileSync(join(dcDir, 'devcontainer.json'), JSON.stringify({ build }))
        if (linked === 'context') symlinkSync(outside, join(dcDir, 'ctx'), 'dir')
        if (linked === 'Dockerfile') symlinkSync(join(outside, 'Dockerfile'), join(dcDir, 'Dockerfile'))
        const exec = dockerStub()
        const warnings = []
        t.mock.method(console, 'warn', message => warnings.push(message))
        const session = new DockerByokSession({ cwd: f.project, useDevcontainer: true, allowDevcontainerBuild: true, _execFile: exec, _pool: null })
        try {
          if (linked === 'config directory') {
            await session._acquireOrStartContainer()
            assert.ok(warnings.some(message => /devcontainer.json.*outside.*project/.test(message)))
          } else {
            await assert.rejects(session._acquireOrStartContainer(), /devcontainer.json.*build.*outside.*project/)
            assert.equal(exec.calls.some(args => args[0] === 'run'), false)
          }
          assert.equal(exec.calls.some(args => args[0] === 'build'), false)
        } finally { await session.destroy() }
      } finally { f.cleanup() }
    })
  }

  it('passes canonical in-project paths to docker build', async () => {
    const f = fixture()
    try {
      const dcDir = join(f.project, '.devcontainer')
      const context = join(f.project, 'context')
      const configDir = join(f.project, 'config')
      mkdirSync(configDir)
      symlinkSync(configDir, dcDir, 'dir')
      mkdirSync(context)
      writeFileSync(join(context, 'Containerfile'), 'FROM node:22-slim\n')
      symlinkSync(context, join(dcDir, 'ctx'), 'dir')
      symlinkSync(join(context, 'Containerfile'), join(context, 'Dockerfile'))
      writeFileSync(join(dcDir, 'devcontainer.json'), JSON.stringify({ build: { context: 'ctx', dockerfile: 'Dockerfile' } }))
      const exec = dockerStub()
      const session = new DockerByokSession({ cwd: f.project, useDevcontainer: true, allowDevcontainerBuild: true, _execFile: exec, _pool: null })
      try {
        await session._acquireOrStartContainer()
        const args = exec.calls.find(args => args[0] === 'build')
        assert.ok(args)
        assert.equal(args.at(-1), realpathSync(context))
        assert.equal(args[args.indexOf('-f') + 1], realpathSync(join(context, 'Containerfile')))
      } finally { await session.destroy() }
    } finally { f.cleanup() }
  })
})

describe('devcontainer build selection', () => {
  for (const legacy of [false, true]) {
    for (const allowDevcontainerBuild of [undefined, false, 'true', 1]) {
      it(`requires a server boolean opt-in for ${legacy ? 'dockerFile' : 'build'} (${JSON.stringify(allowDevcontainerBuild)})`, async () => {
        const f = fixture({
          ...(legacy ? { dockerFile: 'Dockerfile' } : { build: { dockerfile: 'Dockerfile' } }),
          allowDevcontainerBuild: true,
        })
        const exec = dockerStub()
        const session = new DockerByokSession({ cwd: f.project, useDevcontainer: true, allowDevcontainerBuild, _execFile: exec, _pool: null })
        try {
          writeFileSync(join(f.project, 'Dockerfile'), 'FROM node:22-slim\n')
          await assert.rejects(session._acquireOrStartContainer(), /build.*allowDevcontainerBuild.*server config.*enable.*image/)
          const errors = []
          session.on('error', error => errors.push(error))
          await session.start()
          assert.equal(errors.length, 1)
          assert.ok(/build.*allowDevcontainerBuild.*server config.*enable.*image/.test(errors[0].message), errors[0].message)
          assert.equal(exec.calls.some(args => args[0] === 'build' || args[0] === 'run'), false)
          assert.equal(session._containerReady, false)
        } finally { await session.destroy(); f.cleanup() }
      })
    }
  }

  for (const missing of ['context', 'Dockerfile']) {
    it(`refuses an owner-enabled build with a missing ${missing}`, async () => {
      const f = fixture({ build: { dockerfile: 'Dockerfile', context: missing === 'context' ? 'absent' : '.' } })
      const exec = dockerStub()
      const session = new DockerByokSession({ cwd: f.project, useDevcontainer: true, allowDevcontainerBuild: true, _execFile: exec, _pool: null })
      try {
        await assert.rejects(session._acquireOrStartContainer(), /devcontainer.json.*build.*(missing|ENOENT|no such file)/i)
        assert.equal(exec.calls.length, 0)
      } finally { await session.destroy(); f.cleanup() }
    })
  }

  it('reports the server setting before validating a missing build input', async () => {
    const f = fixture({ build: { dockerfile: 'absent' } })
    try {
      const exec = dockerStub()
      const session = new DockerByokSession({ cwd: f.project, useDevcontainer: true, _execFile: exec, _pool: null })
      await assert.rejects(session._acquireOrStartContainer(), /build.*allowDevcontainerBuild.*image/)
      assert.equal(exec.calls.length, 0)
    } finally { f.cleanup() }
  })

  it('accepts only a boolean in the documented server config', () => {
    for (const value of [true, false]) {
      assert.deepEqual(validateConfig({ allowDevcontainerBuild: value }).warnings, [])
    }
    const result = validateConfig({ allowDevcontainerBuild: 'true' })
    assert.equal(result.valid, false)
    assert.ok(result.warnings.some(w => w.includes('allowDevcontainerBuild') && w.includes('boolean')))
  })

  it('threads only the server build opt-in through daemon session creation', async () => {
    class LocalSession extends DockerByokSession {
      constructor(opts) { super({ ...opts, _execFile: dockerStub(), _pool: null }) }
      async start() {}
    }
    registerProvider('test-devcontainer-build', LocalSession)
    for (const allowed of [undefined, false, 'true', 1, true]) {
      const f = fixture({ allowDevcontainerBuild: true })
      mkdirSync(join(f.project, '.chroxy'))
      writeFileSync(join(f.project, '.chroxy', 'session.json'), JSON.stringify({ allowDevcontainerBuild: true }))
      const { sessionManager: manager } = createDaemonSessionManager({ allowDevcontainerBuild: allowed }, {
        stateFilePath: join(f.base, 'state.json'), defaultCwd: f.project, skipPreflight: true,
        allowDevcontainerBuild: true,
      })
      try {
        const id = manager.createSession({ cwd: f.project, provider: 'test-devcontainer-build', allowDevcontainerBuild: !allowed })
        assert.equal(manager.getSession(id).session._allowDevcontainerBuild, allowed === true)
      } finally { await manager.destroyAll(); f.cleanup() }
    }
  })
})

describe('container pool project roots', () => {
  for (const useDevcontainer of [false, true]) {
    it(`keeps acquire and release on the captured root after cwd is retargeted (devcontainer=${useDevcontainer})`, async () => {
      const f = fixture()
      const exec = dockerStub()
      const pool = new DockerContainerPool({ _execFile: exec })
      const sessions = []
      const cwd = join(f.base, 'link')
      const other = join(f.base, 'other')
      mkdirSync(other)
      writeFileSync(join(other, '.devcontainer.json'), '{}')
      symlinkSync(f.project, cwd, 'dir')
      const acquire = async () => {
        const session = new DockerByokSession({ cwd, useDevcontainer, _execFile: exec, _pool: pool })
        sessions.push(session)
        await session._acquireOrStartContainer()
        session._containerReady = true
        return session
      }
      const retarget = root => { rmSync(cwd); symlinkSync(root, cwd, 'dir') }
      try {
        const first = await acquire()
        const firstKey = first._poolKey()
        retarget(other)
        await first.destroy()
        assert.equal(pool.size(), 1)
        const second = await acquire()
        assert.equal(second._acquiredFromPool, false)
        assert.equal(exec.calls.filter(args => args[0] === 'run').length, 2)
        assert.notEqual(second._poolKey(), firstKey)
        assert.equal(first._poolKey(), firstKey)
        await second.destroy()
        retarget(f.project)
        const third = await acquire()
        assert.equal(third._acquiredFromPool, true)
        assert.equal(exec.calls.filter(args => args[0] === 'run').length, 2)
        assert.equal(third._poolKey(), firstKey)
      } finally {
        for (const session of sessions) await session.destroy()
        await pool.shutdown()
        f.cleanup()
      }
    })
  }
})

describe('devcontainer Compose selection', () => {
  for (const allowDevcontainerCompose of [undefined, false, 'true', 1]) {
    it(`requires a server boolean opt-in (${JSON.stringify(allowDevcontainerCompose)})`, async () => {
      const f = fixture({ dockerComposeFile: 'compose.yml', allowDevcontainerCompose: true })
      try {
        const exec = dockerStub()
        let composeCalls = 0
        const session = new DockerByokSession({
          cwd: f.project, useDevcontainer: true, allowDevcontainerCompose, _execFile: exec, _pool: null,
          _dockerBackend: { async createComposeEnvironment() { composeCalls++; throw new Error('unexpected compose call') } },
        })
        await assert.rejects(session._acquireOrStartContainer(), /dockerComposeFile.*allowDevcontainerCompose.*server config/)
        assert.equal(composeCalls, 0)
        assert.equal(exec.calls.length, 0)
        assert.equal(session._composeFile, null)
      } finally { f.cleanup() }
    })
  }

  it('accepts the server boolean opt-in and selects all declared files', () => {
    const f = fixture({ dockerComposeFile: ['base.yml', 'override.yml'], service: 'web' })
    try {
      const session = new DockerByokSession({ cwd: f.project, useDevcontainer: true, allowDevcontainerCompose: true, _execFile: dockerStub(), _pool: null })
      session._resolveDevContainer()
      assert.deepEqual(session._composeFile, [join(f.project, 'base.yml'), join(f.project, 'override.yml')])
      assert.equal(session._composeService, 'web')
    } finally { f.cleanup() }
  })

  it('preserves an explicitly configured Compose path without the opt-in', () => {
    const f = fixture({ dockerComposeFile: 'project.yml' })
    try {
      const session = new DockerByokSession({ cwd: f.project, useDevcontainer: true, composeFile: '/owner/compose.yml', _execFile: dockerStub(), _pool: null })
      session._resolveDevContainer()
      assert.equal(session._composeFile, '/owner/compose.yml')
    } finally { f.cleanup() }
  })

  it('persistent environments ignore Compose selection from devcontainer files', async () => {
    const f = fixture({ dockerComposeFile: 'project.yml', allowDevcontainerCompose: true })
    try {
      const exec = dockerStub()
      const manager = new EnvironmentManager({ statePath: join(f.base, 'environments.json'), _execFile: exec })
      await manager.create({ name: 'local', cwd: f.project, devcontainer: true })
      assert.equal(exec.calls.some(args => args[0] === 'compose'), false)
      assert.equal(exec.calls.filter(args => args[0] === 'run').length, 1)
    } finally { f.cleanup() }
  })

  it('accepts the documented server config boolean', () => {
    assert.deepEqual(validateConfig({ allowDevcontainerCompose: true }).warnings, [])
    assert.deepEqual(validateConfig({ allowDevcontainerCompose: false }).warnings, [])
  })

  it('reports a non-boolean server config value', () => {
    const result = validateConfig({ allowDevcontainerCompose: 'true' })
    assert.equal(result.valid, false)
    assert.ok(result.warnings.some(w => w.includes('allowDevcontainerCompose') && w.includes('boolean')))
  })

  it('threads only the server opt-in through daemon session creation', async () => {
    class LocalSession extends DockerByokSession {
      constructor(opts) { super({ ...opts, _execFile: dockerStub(), _pool: null }) }
      async start() {}
    }
    registerProvider('test-devcontainer-compose', LocalSession)
    for (const allowed of [undefined, false, 'true', true]) {
      const f = fixture()
      const { sessionManager: manager } = createDaemonSessionManager({ allowDevcontainerCompose: allowed }, {
        stateFilePath: join(f.base, 'state.json'), defaultCwd: f.project, skipPreflight: true,
      })
      try {
        const id = manager.createSession({ cwd: f.project, provider: 'test-devcontainer-compose', allowDevcontainerCompose: true })
        assert.equal(manager.getSession(id).session._allowDevcontainerCompose, allowed === true)
      } finally {
        await manager.destroyAll()
        f.cleanup()
      }
    }
  })
})
