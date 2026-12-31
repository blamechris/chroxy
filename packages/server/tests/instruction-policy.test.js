import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { constants as fsConstants, mkdtempSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  boundedInstructionIdentity,
  compileInstructionPolicy,
  discoverByokInstructionSources,
  inspectInstructionSource,
  loadByokInstructionPolicy,
  readRegularInstructionFile,
  stripMachineLocalBlocks,
} from '../src/instruction-policy.js'
import { openNoFollow } from '../src/ws-file-ops/open-nofollow.js'
import {
  normalizeWindowsFinalPath,
  parseLsofOpenedFilePath,
  resolveOpenedFilePath,
} from '../src/utils/opened-file-path.js'
import { BYOK_SESSION_LOCAL_OPT_KEYS, ClaudeByokSession, buildByokSessionOpts } from '../src/byok-session.js'
import { createAnthropicCompatibleSessionClass } from '../src/anthropic-compatible-session.js'
import { createOpenAiCompatibleSessionClass } from '../src/openai-compatible-session.js'
import { CliSession } from '../src/cli-session.js'
import { SdkSession } from '../src/sdk-session.js'
import { ClaudeTuiSession } from '../src/claude-tui-session.js'
import { CodexAppServerSession } from '../src/codex-app-server-session.js'
import { GeminiSession } from '../src/gemini-session.js'
import { SessionManager } from '../src/session-manager.js'
import { registerProvider } from '../src/providers.js'
import { withEnv } from './test-helpers.js'

const marked = (id, text = 'required text') =>
  `<!-- chroxy-required-rule:start ${id} -->\n${text}\n<!-- chroxy-required-rule:end ${id} -->`

const machineLocalOpeners = [
  '<!--default:machine-local-->',
  ' <!--default:machine-local-->',
  '<!-- default : machine-local -->',
  '\t<!--\tdefault\t:\tmachine-local\t-->\t',
  '<!--DeFaUlT:MaChInE-LoCaL-->',
  '\uFEFF<!--default:machine-local-->',
  '\u001f<!--default:machine-local-->',
  '\u200b<!--default:machine-local-->\u200b',
  '\u00a0<!--default:machine-local-->\u00a0',
  '\u2060<!--de\u200cfa\u200dult:\uFEFFmachine-local-->\u2060',
  '\u0000<!--default:machine-local-->\u0000',
]
const logicalLineSeparators = ['\r\n', '\n', '\r', '\v', '\f', '\x1c', '\x1d', '\x1e', '\x85', '\u2028', '\u2029']
const ambiguousPrivateMarkers = [
  '<!--default:example/path-->',
  '<!--default:Example-->',
  '<!--default:example:path-->',
  ' <!-- DEFAULT:after -->',
  '<!--default:after--> trailing prose',
  '<!--floor:machine-local-->',
  '<!--floor:-->',
  '\u001f<!--default:Example-->',
]

async function waitForSessionReady(manager, sessionId) {
  const session = manager.getSession(sessionId).session
  let onReady, onError, onFailed
  try {
    await new Promise((resolve, reject) => {
      onReady = resolve
      onError = reject
      onFailed = failure => {
        if (failure.sessionId === sessionId) {
          reject(new Error(`${failure.errorCode}: ${failure.errorMessage}`))
        }
      }
      session.once('ready', onReady)
      session.once('error', onError)
      manager.on('session_create_failed', onFailed)
    })
  } finally {
    session.off('ready', onReady)
    session.off('error', onError)
    manager.off('session_create_failed', onFailed)
  }
}

describe('stripMachineLocalBlocks', () => {
  it('removes a final private block and preserves public rules and every floor byte for byte', () => {
    const publicText = [
      '# Synthetic fleet',
      '<!--default:public-->', 'Public café policy  ',
      '<!--floor:no-agent-attribution-->', 'Synthetic floor one',
      '<!--floor:explicit-path-staging-->', 'Synthetic floor two',
      '<!--floor:worktree-by-default-->', 'Synthetic floor three',
      '<!--floor:no-secrets-in-committed-files-->', 'Synthetic floor four',
      '<!--floor:seed-written-outside-any-worktree-->', 'Synthetic floor five', '',
    ].join('\n')
    assert.equal(stripMachineLocalBlocks(`${publicText}<!--default:machine-local-->\nPRIVATE FIXTURE`), publicText)
  })

  it('keeps the default rule following a private block', () => {
    const before = '<!--default:before-->\nPUBLIC BEFORE\n'
    const after = '<!--default:after-->\nPUBLIC AFTER\n'
    assert.equal(stripMachineLocalBlocks(`${before}<!--default:machine-local-->\nPRIVATE FIXTURE\n${after}`), before + after)
  })

  it('removes every private block and resumes at a floor rule', () => {
    const floor = '<!--floor:public-floor-->\nPUBLIC FLOOR\n'
    const text = `<!--default:machine-local-->\nPRIVATE ONE\n${floor}<!--default:machine-local-->\nPRIVATE TWO\n`
    assert.equal(stripMachineLocalBlocks(text), floor)
  })

  it('requires a whole token line rather than a prose mention or partial match', () => {
    const text = [
      'The machine-local block is private.',
      'Mention <!--default:machine-local--> in prose.',
      '<!--default:machine-local--> trailing prose',
      '<!--floor:machine-local-->',
    ].join('\n')
    assert.equal(stripMachineLocalBlocks(text), text)
  })

  it('recognizes whitespace, case, and BOM variants of the private opener', () => {
    for (const opener of machineLocalOpeners) {
      assert.equal(stripMachineLocalBlocks(`${opener}\nPRIVATE FIXTURE`), '', JSON.stringify(opener))
    }
  })

  it('uses Python logical lines and preserves mixed public separators and a public BOM', () => {
    const before = '\uFEFF# Public café\r\nPUBLIC BEFORE\u2029'
    const after = ' <!--floor:x-->\rPUBLIC AFTER\n'
    for (const separator of logicalLineSeparators) {
      const text = `${before}<!--default:machine-local-->${separator}PRIVATE FIXTURE${separator}${after}`
      assert.equal(stripMachineLocalBlocks(text), before + after, JSON.stringify(separator))
      assert.equal(stripMachineLocalBlocks(`\uFEFF# Public${separator}PUBLIC ONLY${separator}`), `\uFEFF# Public${separator}PUBLIC ONLY${separator}`)
    }
  })

  it('continues a private block at lenient repeat openers', () => {
    for (const opener of machineLocalOpeners) {
      assert.equal(stripMachineLocalBlocks(`<!--default:machine-local-->\nPRIVATE ONE\n${opener}\nPRIVATE TWO`), '')
    }
  })

  it('fails closed on ambiguous private boundaries without including file text in the error', () => {
    for (const marker of ambiguousPrivateMarkers) {
      for (const separator of logicalLineSeparators) {
        assert.throws(
          () => stripMachineLocalBlocks(`# Public${separator}<!--default:machine-local-->${separator}PRIVATE FIXTURE${separator}${marker}${separator}STILL PRIVATE`),
          { name: 'Error', message: "Instruction policy: source 'machine:fleet' has ambiguous rule marker on line 4" },
        )
      }
    }
  })

  it('closes only at strict public boundaries, without imposing the compiler ID length limit', () => {
    for (const marker of [' <!--floor:x-->', '\t<!-- default : public.rule-1 -->\t', `<!--default:${'x'.repeat(129)}-->`]) {
      const after = `${marker}\nPUBLIC AFTER`
      assert.equal(stripMachineLocalBlocks(`<!--default:machine-local-->\nPRIVATE FIXTURE\n${after}`), after)
    }
  })

  it('uses Python whitespace for public boundaries and keeps BOM-prefixed boundaries private', () => {
    const after = '\u001f<!--floor:public-->\nPUBLIC AFTER\n'
    assert.equal(stripMachineLocalBlocks(`<!--default:machine-local-->\nPRIVATE FIXTURE\n${after}`), after)
    for (const prefix of ['\uFEFF', '\u200b']) {
      assert.equal(stripMachineLocalBlocks(`<!--default:machine-local-->\nP1\n${prefix}<!--default:public-->\nP2\n`), '')
    }
  })

  it('does not end a private block at a token embedded in prose', () => {
    const text = '<!--default:machine-local-->\nPRIVATE\nMention <!--default:public--> in prose.\nSTILL PRIVATE'
    assert.equal(stripMachineLocalBlocks(text), '')
  })

  it('leaves text with no private block identical, including CRLF and an empty input', () => {
    for (const text of ['', 'plain text', '<!--default:public-->\r\nPUBLIC  \r\n']) {
      assert.equal(stripMachineLocalBlocks(text), text)
    }
  })

  it('accepts trailing whitespace and CRLF without changing retained bytes', () => {
    const before = '# Public\r\n'
    const after = '<!--default:after--> \t\r\nPUBLIC AFTER\r\n'
    assert.equal(stripMachineLocalBlocks(`${before}<!--default:machine-local--> \t\r\nPRIVATE\r\n${after}`), before + after)
    assert.equal(stripMachineLocalBlocks('<!--default:machine-local-->\t'), '')
  })
})

describe('instruction policy compiler', () => {
  it('keeps hashed identities distinct from readable hash-shaped path literals', () => {
    const unsafe = 'café'
    const literal = `sha256-${createHash('sha256').update(unsafe).digest('hex')}`
    const unsafeId = boundedInstructionIdentity('native', unsafe)
    const literalId = boundedInstructionIdentity('native', literal)
    assert.notEqual(unsafeId, literalId)
    assert.match(unsafeId, /^native:sha256-[a-f0-9]{64}$/)
    assert.match(literalId, /^native:sha256-[a-f0-9]{64}$/)
    const longNamespaceId = boundedInstructionIdentity('n'.repeat(128), unsafe)
    assert.match(longNamespaceId, /^identity:sha256-[a-f0-9]{64}$/)
    assert.ok(longNamespaceId.length <= 128)
    assert.equal(boundedInstructionIdentity('project', 'nested/AGENTS.md'), 'project:nested/AGENTS.md')
    assert.throws(() => boundedInstructionIdentity('project', 'bad\0path'), /portable text/)
  })

  it('rejects every unpaired surrogate while accepting pairs and whitespace', () => {
    for (const text of ['\uD800', '\uD801', '\uDBFF', '\uDC00', '\uDFFF']) {
      assert.throws(() => inspectInstructionSource({ id: 'bad', text }), /invalid UTF-16/)
    }
    assert.equal(inspectInstructionSource({ id: 'astral', text: '\uD83D\uDE80' }).requiredRuleIds[0], 'astral')
    assert.equal(inspectInstructionSource({ id: 'space', text: ' \n\t' }).requiredRuleIds[0], 'space')
  })

  it('validates target reserves, count, and duplicate ids without coercion', () => {
    const source = [{ id: 'one', text: 'x' }]
    const valid = compileInstructionPolicy({
      sources: source,
      targets: [{ id: 'valid', budgetBytes: 1024, reservedBytes: 1, requiredRuleIds: ['one'] }],
    })
    assert.equal(valid.valid.budgetBytes, 1024)
    for (const reservedBytes of [-1, 1.5, '1']) {
      assert.throws(() => compileInstructionPolicy({
        sources: source,
        targets: [{ id: 'bad', budgetBytes: 1024, reservedBytes, requiredRuleIds: ['one'] }],
      }), /invalid reserved byte count/)
    }
    assert.throws(() => compileInstructionPolicy({
      sources: source,
      targets: [
        { id: 'same', budgetBytes: 1024, requiredRuleIds: ['one'] },
        { id: 'same', budgetBytes: 1024, requiredRuleIds: ['one'] },
      ],
    }), /duplicate target id 'same'/)
    assert.throws(() => compileInstructionPolicy({
      sources: source,
      targets: Array.from({ length: 33 }, (_, index) => ({ id: `t${index}`, budgetBytes: 1024, requiredRuleIds: ['one'] })),
    }), /target count exceeds 32/)
  })

  it('recognizes standalone fleet classifications and returns exact per-rule ends', () => {
    const text = [
      '# Fleet',
      '<!--default:precedence-->', 'default body',
      '<!--floor:no-agent-attribution-->', 'floor one',
      '<!--floor:explicit-path-staging-->', 'floor two',
      '<!--floor:worktree-by-default-->', 'floor three',
      '<!--floor:no-secrets-in-committed-files-->', 'floor four',
      '<!--floor:seed-written-outside-any-worktree-->', 'floor five',
    ].join('\n')
    const inspected = inspectInstructionSource({ id: 'machine:fleet', text })
    assert.deepEqual(inspected.requiredRuleIds, [
      'precedence', 'no-agent-attribution', 'explicit-path-staging', 'worktree-by-default',
      'no-secrets-in-committed-files', 'seed-written-outside-any-worktree',
    ])
    const result = compileInstructionPolicy({
      sources: [{ id: 'machine:fleet', text }],
      targets: [{ id: 'api', budgetBytes: 8192, requiredRuleIds: inspected.requiredRuleIds }],
    }).api
    assert.deepEqual(result.rules.map(rule => rule.id), inspected.requiredRuleIds)
    for (let index = 0; index < result.rules.length; index++) {
      const next = inspected.rules[index + 1]
      const relativeEnd = next?.startByte ?? Buffer.byteLength(text)
      const sourceStart = result.sources[0].endByte - Buffer.byteLength(text)
      assert.equal(result.rules[index].endByte, sourceStart + relativeEnd)
    }
    assert.equal(result.enforcement, 'instructional')
  })

  it('preserves UTF-8 source order and returns bounded metadata', () => {
    const result = compileInstructionPolicy({
      sources: [{ id: 'one', text: marked('alpha', 'café') }, { id: 'two', text: 'plain' }],
      targets: [{ id: 'api', budgetBytes: 4096, requiredRuleIds: ['alpha', 'two'] }],
    }).api
    assert.ok(result.text.indexOf('café') < result.text.indexOf('plain'))
    assert.deepEqual(result.includedRequiredRuleIds, ['alpha', 'two'])
    assert.equal(result.totalBytes, Buffer.byteLength(result.text, 'utf8'))
    assert.equal(result.sources.at(-1).endByte, result.totalBytes)
  })

  it('rejects zero inputs and malformed required blocks', () => {
    assert.throws(() => compileInstructionPolicy({ sources: [], targets: [] }), /at least one source/)
    assert.throws(() => compileInstructionPolicy({ sources: [{ id: 'one', text: 'x' }], targets: [] }), /at least one target/)
    assert.throws(() => compileInstructionPolicy({ sources: [{ id: 'one', text: 'x' }], targets: [{ id: 't', budgetBytes: 10, requiredRuleIds: [] }] }), /at least one rule/)
    assert.throws(() => compileInstructionPolicy({ sources: [{ id: 'one', text: 'x' }], targets: [{ id: 't', budgetBytes: 10, reservedBytes: -1, requiredRuleIds: ['one'] }] }), /invalid reserved byte count/)
    assert.throws(() => compileInstructionPolicy({ sources: [{ id: 'one', text: '<!-- chroxy-required-rule:start a -->\nx' }], targets: [{ id: 't', budgetBytes: 99, requiredRuleIds: ['a'] }] }), /incomplete/)
    assert.throws(() => compileInstructionPolicy({ sources: [{ id: 'one', text: `${marked('a')}\n${marked('a')}` }], targets: [{ id: 't', budgetBytes: 999, requiredRuleIds: ['a'] }] }), /duplicates required rule/)
    assert.throws(() => compileInstructionPolicy({ sources: [{ id: 'one', text: marked('a') }], targets: [{ id: 't', budgetBytes: 999, requiredRuleIds: ['missing'] }] }), /missing required rule 'missing'/)
  })

  it('fails legibly when a complete late required rule crosses the byte budget', () => {
    assert.throws(() => compileInstructionPolicy({
      sources: [{ id: 'root', text: marked('first') }, { id: 'nested', text: marked('late', 'é'.repeat(100)) }],
      targets: [{ id: 'small', budgetBytes: 620, requiredRuleIds: ['first', 'late'] }],
    }), /target 'small'.*source 'nested'.*required rule 'late'/)
  })

  it('treats the exact UTF-8 byte boundary as inclusive', () => {
    // Keep the probe and boundary budgets in the same decimal-width band so
    // changing the budget cannot change the serialized metadata length.
    const sources = [{ id: 'wide', text: 'é'.repeat(800) }]
    const probe = compileInstructionPolicy({
      sources,
      targets: [{ id: 'probe', budgetBytes: 4096, requiredRuleIds: ['wide'] }],
    }).probe
    assert.doesNotThrow(() => compileInstructionPolicy({
      sources,
      targets: [{ id: 'probe', budgetBytes: probe.totalBytes, requiredRuleIds: ['wide'] }],
    }))
    assert.throws(() => compileInstructionPolicy({
      sources,
      targets: [{ id: 'probe', budgetBytes: probe.totalBytes - 1, requiredRuleIds: ['wide'] }],
    }), /exceeds/)
  })
})

describe('BYOK instruction discovery', () => {
  it('resolves the actual opened descriptor path and fails closed on malformed probe output', async () => {
    assert.equal(
      parseLsofOpenedFilePath('p42\0\nf7\0n/tmp/opened file\0\n', { pid: 42, fd: 7 }),
      '/tmp/opened file',
    )
    for (const stdout of [
      'p41\0\nf7\0n/tmp/file\0\n',
      'p42\0\nf8\0n/tmp/file\0\n',
      'p42\0\nf7\0',
      `p42\0\nf7\0n/${'x'.repeat(64 * 1024)}\0\n`,
    ]) {
      await assert.rejects(
        resolveOpenedFilePath(7, {
          platform: 'darwin',
          pid: 42,
          runProbe: async () => ({ stdout, stderr: '' }),
        }),
        /opened-file identity probe/,
      )
    }
    await assert.rejects(
      resolveOpenedFilePath(7, {
        platform: 'darwin',
        pid: 42,
        runProbe: async () => { throw new Error('utility unavailable') },
      }),
      /utility unavailable/,
    )
    await assert.rejects(resolveOpenedFilePath(7, { platform: 'unsupported' }), /no supported opened-file path query/)
    assert.equal(normalizeWindowsFinalPath('\\\\?\\C:\\Repo\\AGENTS.md'), 'C:\\Repo\\AGENTS.md')
    assert.equal(normalizeWindowsFinalPath('\\\\?\\UNC\\server\\share\\AGENTS.md'), '\\\\server\\share\\AGENTS.md')
    assert.equal(normalizeWindowsFinalPath('\\\\?\\unc\\Server\\Share\\AGENTS.md'), '\\\\Server\\Share\\AGENTS.md')

    const windowsPath = 'C:\\Repo\\AGENTS.md'
    assert.equal(await resolveOpenedFilePath(7, {
      platform: 'win32',
      runProbe: async () => ({ stdout: `\\\\?\\${windowsPath}`, stderr: '' }),
    }), windowsPath)
    await assert.rejects(resolveOpenedFilePath(7, {
      platform: 'win32',
      runProbe: async () => { throw new Error('Windows handle query unavailable') },
    }), /Windows handle query unavailable/)
  })

  it('reads an ordinary source only after the host proves the opened descriptor path', async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'chroxy-policy-opened-positive-')))
    try {
      const path = join(root, 'AGENTS.md')
      writeFileSync(path, 'OPENED FILE POSITIVE')
      assert.equal(await readRegularInstructionFile(path, { instructionRoot: root }), 'OPENED FILE POSITIVE')
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('accepts the actual Windows opened descriptor across canonical temp-path spelling and case', {
    skip: process.platform !== 'win32' ? 'requires the Windows handle query' : false,
  }, async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'chroxy-policy-opened-win-')))
    let handle
    try {
      const path = join(root, 'AGENTS-ü-漢.md')
      writeFileSync(path, 'WINDOWS OPENED FILE POSITIVE')
      const expectedPath = realpathSync.native(path)
      handle = await openNoFollow(path, fsConstants.O_RDONLY)
      const openedPath = await resolveOpenedFilePath(handle.fd, { instructionRoot: root, expectedPath })
      assert.equal(normalizeWindowsFinalPath(openedPath), normalizeWindowsFinalPath(expectedPath))
      assert.equal(
        await readRegularInstructionFile(path.toUpperCase(), {
          instructionRoot: root,
          expectedPath,
        }),
        'WINDOWS OPENED FILE POSITIVE',
      )
    } finally {
      await handle?.close()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('rejects a restored-parent swap by the opened descriptor path before client construction', async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'chroxy-policy-parent-swap-')))
    const outside = realpathSync.native(mkdtempSync(join(tmpdir(), 'chroxy-policy-parent-outside-')))
    const parentPath = join(root, 'nested')
    const parked = join(root, 'nested-safe')
    let swaps = 0
    mkdirSync(parentPath)
    writeFileSync(join(parentPath, 'AGENTS.md'), 'SAFE POLICY')
    writeFileSync(join(outside, 'AGENTS.md'), 'OFFROOT SENTINEL')
    const parent = realpathSync.native(parentPath)
    const candidate = realpathSync.native(join(parent, 'AGENTS.md'))

    const swappingOpen = async (path, flags) => {
      const isCandidate = process.platform === 'win32'
        ? path.toLowerCase() === candidate.toLowerCase()
        : path === candidate
      if (!isCandidate) return openNoFollow(path, flags)
      swaps++
      renameSync(parent, parked)
      symlinkSync(outside, parent, process.platform === 'win32' ? 'junction' : 'dir')
      let handle
      try {
        handle = await openNoFollow(path, flags)
      } finally {
        rmSync(parent)
        renameSync(parked, parent)
      }
      return handle
    }
    const load = opts => loadByokInstructionPolicy({
      ...opts,
      resolveRepoRoot: async () => root,
      openFile: swappingOpen,
    })
    try {
      const safeSources = await discoverByokInstructionSources({
        cwd: parent,
        machinePath: null,
        resolveRepoRoot: async () => root,
      })
      assert.deepEqual(safeSources.map(source => source.text), ['SAFE POLICY'])
      await assert.rejects(
        discoverByokInstructionSources({
          cwd: parent,
          machinePath: null,
          resolveRepoRoot: async () => root,
          openFile: swappingOpen,
        }),
        /opened outside its verified instruction path/,
      )
      assert.equal(swaps, 1)
      assert.equal(readFileSync(candidate, 'utf8'), 'SAFE POLICY')

      const session = new ClaudeByokSession({
        cwd: parent,
        _instructionPolicyLoader: load,
        _machineInstructionPath: null,
      })
      await assert.rejects(session.start(), /opened outside its verified instruction path/)
      assert.equal(swaps, 2)
      assert.equal(session._client, null)
      await session.destroy()
    } finally {
      rmSync(root, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    }
  })

  it('rechecks the opened descriptor path after the positional read', async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'chroxy-policy-opened-recheck-')))
    const expected = join(root, 'AGENTS.md')
    const outside = join(tmpdir(), 'outside-AGENTS.md')
    writeFileSync(expected, 'safe')
    const expectedReal = realpathSync.native(expected)
    let probe = 0
    const handle = {
      fd: 9,
      async stat() { return { isFile: () => true, size: 4 } },
      async read(buffer, offset, length, position) {
        assert.equal(position, offset)
        if (offset !== 0) return { bytesRead: 0 }
        Buffer.from('safe').copy(buffer, offset, 0, length)
        return { bytesRead: 4 }
      },
      async close() {},
    }
    try {
      await assert.rejects(
        readRegularInstructionFile(expected, {
          instructionRoot: root,
          openFile: async () => handle,
          resolveOpenedPath: async () => ++probe === 1 ? expectedReal : outside,
        }),
        /opened outside its verified instruction path/,
      )
      assert.equal(probe, 2)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('loads machine, root, then nested authored sources and compiles them', async () => {
    const root = mkdtempSync(join(tmpdir(), 'chroxy-policy-'))
    try {
      const nested = join(root, 'packages', 'app')
      mkdirSync(nested, { recursive: true })
      const machine = join(root, 'fleet.md')
      writeFileSync(machine, 'machine')
      writeFileSync(join(root, 'AGENTS.md'), marked('root-rule'))
      writeFileSync(join(root, 'packages', 'AGENTS.md'), 'nested')
      const sources = await discoverByokInstructionSources({ cwd: nested, machinePath: machine, machineRoot: root, resolveRepoRoot: async () => root })
      assert.deepEqual(sources.map(({ id }) => id), ['machine:fleet', 'project:AGENTS.md', 'project:packages/AGENTS.md'])
      const projection = await loadByokInstructionPolicy({ cwd: nested, machinePath: machine, machineRoot: root, resolveRepoRoot: async () => root })
      assert.ok(projection.text.indexOf('machine') < projection.text.indexOf('root-rule'))
      assert.ok(projection.text.indexOf('root-rule') < projection.text.indexOf('nested'))
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('omits machine-local text from the machine source and prompt while leaving project text unchanged', async () => {
    const root = mkdtempSync(join(tmpdir(), 'chroxy-policy-machine-local-'))
    try {
      const home = join(root, 'home')
      const project = join(root, 'project')
      mkdirSync(join(home, '.fleet'), { recursive: true })
      mkdirSync(project)
      const machine = join(home, '.fleet', 'AGENTS.md')
      const publicText = '<!--default:public-->\nPUBLIC FIXTURE\n'
      const projectText = '<!--default:machine-local-->\nPROJECT FIXTURE\n'
      writeFileSync(machine, `${publicText}<!--default:machine-local-->\nMACHINE PRIVATE FIXTURE\n`)
      writeFileSync(join(project, 'AGENTS.md'), projectText)
      const opts = { cwd: project, machinePath: machine, machineRoot: home, resolveRepoRoot: async () => project }
      const sources = await discoverByokInstructionSources(opts)
      assert.deepEqual(sources, [
        { id: 'machine:fleet', text: publicText },
        { id: 'project:AGENTS.md', text: projectText },
      ])
      const projection = await loadByokInstructionPolicy(opts)
      assert.ok(!projection.text.includes('MACHINE PRIVATE FIXTURE'))
      assert.ok(projection.text.includes(publicText))
      assert.ok(projection.text.includes(projectText))

      for (const text of [' \n\t', ' \n<!--default:machine-local-->\nMACHINE PRIVATE FIXTURE']) {
        writeFileSync(machine, text)
        assert.deepEqual(await discoverByokInstructionSources(opts), [{ id: 'project:AGENTS.md', text: projectText }])
      }
      rmSync(join(project, 'AGENTS.md'))
      assert.equal(await loadByokInstructionPolicy(opts), null)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('strips private opener variants through discovery and compilation', async () => {
    const root = mkdtempSync(join(tmpdir(), 'chroxy-policy-private-openers-'))
    try {
      const machine = join(root, 'fleet.md')
      const opts = { cwd: root, machinePath: machine, machineRoot: root, resolveRepoRoot: async () => root }
      const after = ' <!--floor:x-->\nPUBLIC FLOOR\n'
      for (const opener of machineLocalOpeners) {
        writeFileSync(machine, `${opener}\nPRIVATE FIXTURE\n${after}`)
        assert.deepEqual(await discoverByokInstructionSources(opts), [{ id: 'machine:fleet', text: after }])
        const projection = await loadByokInstructionPolicy(opts)
        assert.ok(projection.text.endsWith(after))
        assert.ok(!projection.text.includes('PRIVATE FIXTURE'))
      }
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('keeps BOM-prefixed public boundaries private through discovery and compilation', async () => {
    const root = mkdtempSync(join(tmpdir(), 'chroxy-policy-private-bom-'))
    try {
      const machine = join(root, 'fleet.md')
      const opts = { cwd: root, machinePath: machine, machineRoot: root, resolveRepoRoot: async () => root }
      writeFileSync(machine, '<!--default:machine-local-->\nP1\n\uFEFF<!--default:public-->\nP2\n')
      assert.deepEqual(await discoverByokInstructionSources(opts), [])
      assert.equal(await loadByokInstructionPolicy(opts), null)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('retains a Python-whitespace-prefixed public floor through discovery and compilation', async () => {
    const root = mkdtempSync(join(tmpdir(), 'chroxy-policy-public-python-ws-'))
    try {
      const machine = join(root, 'fleet.md')
      const opts = { cwd: root, machinePath: machine, machineRoot: root, resolveRepoRoot: async () => root }
      const after = '\u001f<!--floor:public-->\nPUBLIC AFTER\n'
      writeFileSync(machine, `<!--default:machine-local-->\nPRIVATE FIXTURE\n${after}`)
      assert.deepEqual(await discoverByokInstructionSources(opts), [{ id: 'machine:fleet', text: after }])
      const projection = await loadByokInstructionPolicy(opts)
      assert.ok(projection.text.endsWith(after))
      assert.ok(!projection.text.includes('PRIVATE FIXTURE'))
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('strips private blocks after a preamble for every logical line separator', async () => {
    const root = mkdtempSync(join(tmpdir(), 'chroxy-policy-private-lines-'))
    try {
      const machine = join(root, 'fleet.md')
      const opts = { cwd: root, machinePath: machine, machineRoot: root, resolveRepoRoot: async () => root }
      for (const separator of logicalLineSeparators) {
        const before = `\uFEFF# Public café${separator}`
        writeFileSync(machine, `${before}<!--default:machine-local-->${separator}PRIVATE FIXTURE${separator}`)
        assert.deepEqual(await discoverByokInstructionSources(opts), [{ id: 'machine:fleet', text: before }])
        const projection = await loadByokInstructionPolicy(opts)
        assert.ok(projection.text.endsWith(before))
        assert.ok(!projection.text.includes('PRIVATE FIXTURE'))
      }
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('rejects ambiguous private boundaries in discovery and compilation with source and line only', async () => {
    const root = mkdtempSync(join(tmpdir(), 'chroxy-policy-private-boundaries-'))
    try {
      const machine = join(root, 'fleet.md')
      const opts = { cwd: root, machinePath: machine, machineRoot: root, resolveRepoRoot: async () => root }
      for (const marker of ambiguousPrivateMarkers) {
        writeFileSync(machine, `# Public\r<!--default:machine-local-->\u2028PRIVATE FIXTURE\n${marker}\nSTILL PRIVATE`)
        const expected = { name: 'Error', message: "Instruction policy: source 'machine:fleet' has ambiguous rule marker on line 4" }
        await assert.rejects(discoverByokInstructionSources(opts), expected)
        await assert.rejects(loadByokInstructionPolicy(opts), expected)
      }
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('retains long public boundaries so the compiler explicitly rejects its unsupported ID length', async () => {
    const root = mkdtempSync(join(tmpdir(), 'chroxy-policy-private-long-id-'))
    try {
      const machine = join(root, 'fleet.md')
      const opts = { cwd: root, machinePath: machine, machineRoot: root, resolveRepoRoot: async () => root }
      const after = `<!--default:${'x'.repeat(129)}-->\nPUBLIC AFTER\n`
      writeFileSync(machine, `<!--default:machine-local-->\nPRIVATE FIXTURE\n${after}`)
      assert.deepEqual(await discoverByokInstructionSources(opts), [{ id: 'machine:fleet', text: after }])
      await assert.rejects(loadByokInstructionPolicy(opts), {
        name: 'Error', message: "Instruction policy: source 'machine:fleet' has malformed rule marker on line 1",
      })
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('still counts raw machine bytes against the discovery budget before stripping', async () => {
    const root = mkdtempSync(join(tmpdir(), 'chroxy-policy-private-budget-'))
    try {
      const machine = join(root, 'fleet.md')
      writeFileSync(machine, `<!--default:machine-local-->\n${'x'.repeat(100 * 1024)}`)
      await assert.rejects(
        discoverByokInstructionSources({ cwd: root, machinePath: machine, machineRoot: root, resolveRepoRoot: async () => root }),
        /discovered instruction files exceed .* bytes before compilation/,
      )
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('uses bounded stable identities for real space, Unicode, and long nested paths', async () => {
    const root = mkdtempSync(join(tmpdir(), 'chroxy-policy-paths-'))
    try {
      const parts = ['My App', 'café', 'nested-' + 'x'.repeat(90)]
      let directory = root
      writeFileSync(join(root, 'AGENTS.md'), 'ROOT PATH POLICY')
      for (const [index, part] of parts.entries()) {
        directory = join(directory, part)
        mkdirSync(directory)
        writeFileSync(join(directory, 'AGENTS.md'), `NESTED PATH POLICY ${index}`)
      }
      const sources = await discoverByokInstructionSources({
        cwd: directory,
        machinePath: null,
        resolveRepoRoot: async () => root,
      })
      assert.equal(sources[0].id, 'project:AGENTS.md')
      assert.equal(new Set(sources.map(source => source.id)).size, sources.length)
      for (const source of sources) {
        assert.match(source.id, /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/)
        assert.ok(source.id.length <= 128)
      }
      assert.ok(sources.slice(1).every(source => source.id.startsWith('project:sha256-')))
      assert.deepEqual(sources.map(source => source.text), [
        'ROOT PATH POLICY', 'NESTED PATH POLICY 0', 'NESTED PATH POLICY 1', 'NESTED PATH POLICY 2',
      ])
      const projection = await loadByokInstructionPolicy({
        cwd: directory,
        machinePath: null,
        resolveRepoRoot: async () => root,
      })
      assert.deepEqual(projection.includedRequiredRuleIds, sources.map(source => source.id))
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('preserves a UTF-8 BOM in delivered bytes, hashes, and bounds', async () => {
    const root = mkdtempSync(join(tmpdir(), 'chroxy-policy-bom-'))
    try {
      const raw = Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from(marked('bom-rule', 'BOM POLICY'), 'utf8'),
      ])
      writeFileSync(join(root, 'AGENTS.md'), raw)
      const sources = await discoverByokInstructionSources({
        cwd: root,
        machinePath: null,
        resolveRepoRoot: async () => root,
      })
      assert.equal(sources[0].text.charCodeAt(0), 0xfeff)
      assert.deepEqual(Buffer.from(sources[0].text, 'utf8'), raw)
      assert.deepEqual(inspectInstructionSource(sources[0]).requiredRuleIds, ['bom-rule'])
      const projection = await loadByokInstructionPolicy({
        cwd: root,
        machinePath: null,
        resolveRepoRoot: async () => root,
      })
      assert.equal(projection.sources[0].bytes, raw.length)
      assert.equal(projection.sources[0].sha256, createHash('sha256').update(raw).digest('hex'))
      assert.ok(projection.text.endsWith(sources[0].text))
      assert.equal(projection.sources[0].endByte, projection.totalBytes)
      assert.equal(projection.totalBytes, Buffer.byteLength(projection.text, 'utf8'))
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('reports no source honestly and refuses symlinks and discovery overrides', async () => {
    const root = mkdtempSync(join(tmpdir(), 'chroxy-policy-empty-'))
    try {
      assert.equal(await loadByokInstructionPolicy({ cwd: root, machinePath: join(root, 'missing'), machineRoot: root, resolveRepoRoot: async () => root }), null)
      writeFileSync(join(root, 'target'), 'secret')
      symlinkSync(join(root, 'target'), join(root, 'AGENTS.md'))
      await assert.rejects(
        discoverByokInstructionSources({ cwd: root, machinePath: null, resolveRepoRoot: async () => root }),
        /uses a symlink|escapes its instruction root/,
      )
      rmSync(join(root, 'AGENTS.md'))
      writeFileSync(join(root, 'AGENTS.override.md'), 'override')
      await assert.rejects(discoverByokInstructionSources({ cwd: root, machinePath: null, resolveRepoRoot: async () => root }), /unsupported discovery override/)
      rmSync(join(root, 'AGENTS.override.md'))
      mkdirSync(join(root, '.codex'))
      writeFileSync(join(root, '.codex', 'config.toml'), 'project_doc_max_bytes = 1')
      await assert.rejects(discoverByokInstructionSources({ cwd: root, machinePath: null, resolveRepoRoot: async () => root }), /unsupported discovery config/)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('refuses a FIFO promptly instead of blocking on read', {
    skip: process.platform === 'win32' ? 'POSIX FIFOs are unavailable on win32' : false,
  }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'chroxy-policy-fifo-'))
    try {
      const made = spawnSync('mkfifo', [join(root, 'AGENTS.md')], { timeout: 1000 })
      assert.equal(made.status, 0, made.stderr?.toString())
      let timer
      try {
        await assert.rejects(
          Promise.race([
            discoverByokInstructionSources({ cwd: root, machinePath: null, resolveRepoRoot: async () => root }),
            new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('FIFO check timed out')), 1000) }),
          ]),
          /not a regular file/,
        )
      } finally { clearTimeout(timer) }
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('uses bounded reads and refuses malformed UTF-8 and parent symlinks', async () => {
    const fakeHandle = {
      async stat() { return { isFile: () => true, size: 0 } },
      async read(buffer, offset, length) {
        const bytes = Buffer.from('12345').subarray(offset, offset + length)
        bytes.copy(buffer, offset)
        return { bytesRead: bytes.length }
      },
      async close() {},
    }
    await assert.rejects(
      readRegularInstructionFile('/virtual/growing', { maxBytes: 4, openFile: async () => fakeHandle }),
      /grew beyond 4 bytes/,
    )

    const root = mkdtempSync(join(tmpdir(), 'chroxy-policy-bad-source-'))
    const outside = mkdtempSync(join(tmpdir(), 'chroxy-policy-outside-'))
    try {
      writeFileSync(join(root, 'AGENTS.md'), Buffer.from([0xff, 0xfe]))
      await assert.rejects(
        discoverByokInstructionSources({ cwd: root, machinePath: null, resolveRepoRoot: async () => root }),
        /not valid UTF-8/,
      )
      rmSync(join(root, 'AGENTS.md'))
      writeFileSync(join(outside, 'AGENTS.md'), 'redirected')
      symlinkSync(outside, join(root, '.fleet'))
      await assert.rejects(
        discoverByokInstructionSources({
          cwd: root,
          machineRoot: root,
          machinePath: join(root, '.fleet', 'AGENTS.md'),
          resolveRepoRoot: async () => root,
        }),
        /escapes its instruction root|uses a symlink/,
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    }
  })

  it('discovers current-directory rules outside Git and propagates Git failures', async () => {
    const root = mkdtempSync(join(tmpdir(), 'chroxy-policy-no-git-'))
    try {
      writeFileSync(join(root, 'AGENTS.md'), 'current directory policy')
      const sources = await discoverByokInstructionSources({ cwd: root, machinePath: null })
      assert.deepEqual(sources.map(source => source.id), ['project:AGENTS.md'])
      await assert.rejects(
        discoverByokInstructionSources({
          cwd: root,
          machinePath: null,
          resolveRepoRoot: async () => { throw Object.assign(new Error('git tool unavailable'), { code: 'ENOENT' }) },
        }),
        /git tool unavailable/,
      )
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('discovers root and nested rules from a linked worktree', async () => {
    const root = mkdtempSync(join(tmpdir(), 'chroxy-policy-git-'))
    const linked = mkdtempSync(join(tmpdir(), 'chroxy-policy-worktree-'))
    rmSync(linked, { recursive: true, force: true })
    try {
      const run = (args) => spawnSync('git', args, {
        cwd: root, encoding: 'utf8', timeout: 5000,
        env: { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' },
      })
      assert.equal(run(['init', '--quiet']).status, 0)
      writeFileSync(join(root, 'AGENTS.md'), 'root policy')
      assert.equal(run(['add', 'AGENTS.md']).status, 0)
      assert.equal(run(['commit', '--quiet', '-m', 'fixture']).status, 0)
      assert.equal(run(['worktree', 'add', '--quiet', '-b', 'fixture-linked', linked]).status, 0)
      const nested = join(linked, 'nested')
      mkdirSync(nested)
      writeFileSync(join(nested, 'AGENTS.md'), 'nested policy')
      const sources = await discoverByokInstructionSources({ cwd: nested, machinePath: null })
      assert.deepEqual(sources.map(source => source.id), ['project:AGENTS.md', 'project:nested/AGENTS.md'])
    } finally {
      spawnSync('git', ['worktree', 'remove', '--force', linked], { cwd: root, timeout: 5000 })
      rmSync(root, { recursive: true, force: true })
      rmSync(linked, { recursive: true, force: true })
    }
  })
})

describe('BYOK startup consumer', () => {
  it('preserves the independently enumerated BYOK-local options through compatible factories', () => {
    const expectedLocalKeys = [
      'mcpConfigPath',
      'disabledMcpServers',
      'mcpToolCallTimeoutMs',
      'mcpStartCapMs',
      '_mcpConfigFsync',
      'loadProjectInstructions',
      '_instructionPolicyLoader',
      '_machineInstructionPath',
      '_machineInstructionRoot',
    ]
    assert.deepEqual(BYOK_SESSION_LOCAL_OPT_KEYS, expectedLocalKeys)

    const values = Object.fromEntries(expectedLocalKeys.map((key, index) => [key, index]))
    const forwarded = buildByokSessionOpts(values)
    for (const key of expectedLocalKeys) assert.equal(forwarded[key], values[key], key)

    const OpenAiCompatible = createOpenAiCompatibleSessionClass({
      id: 'instruction-openai-delegation',
      baseUrl: 'http://127.0.0.1:1/v1',
      defaultModel: 'fixture-model',
    })
    const delegated = new OpenAiCompatible({
      cwd: tmpdir(),
      mcpConfigPath: null,
      loadProjectInstructions: true,
    })
    assert.equal(delegated._loadProjectInstructions, true)
    assert.deepEqual(delegated.mcpServers, [])
    delegated.destroy()
  })

  it('does not deliver Chroxy-compiled project policy to native drivers', () => {
    const nativeDrivers = [CliSession, SdkSession, ClaudeTuiSession, CodexAppServerSession, GeminiSession]
    for (const Driver of nativeDrivers) {
      const session = new Driver({
        cwd: tmpdir(),
        loadProjectInstructions: true,
        _instructionPolicyLoader: async () => { throw new Error('native driver invoked BYOK compiler') },
      })
      assert.equal(session.projectInstructions, '', Driver.name)
      assert.equal(session.providerInstructionProjection.status, 'unknown', Driver.name)
      assert.ok(!Driver.customizationDescriptor.chroxyChannels.some(
        channel => channel.content.includes('project-instructions'),
      ), Driver.name)
    }
  })

  it('installs verified policy before preamble/hint/skills and sends it on every API turn', async () => {
    const root = mkdtempSync(join(tmpdir(), 'chroxy-policy-start-'))
    try {
      const nested = join(root, 'packages', 'app')
      mkdirSync(nested, { recursive: true })
      const machine = join(root, 'fleet.md')
      writeFileSync(machine, marked('machine-rule', 'MACHINE POLICY'))
      writeFileSync(join(root, 'AGENTS.md'), marked('root-rule', 'ROOT POLICY'))
      writeFileSync(join(root, 'packages', 'AGENTS.md'), marked('nested-rule', 'NESTED POLICY'))
      const calls = []
      const session = new ClaudeByokSession({
        cwd: nested, sessionPreamble: 'PREAMBLE',
        _instructionPolicyLoader: opts => loadByokInstructionPolicy({ ...opts, resolveRepoRoot: async () => root }),
        _machineInstructionPath: machine,
        _machineInstructionRoot: root,
      })
      session._client = { messages: { stream: (args) => {
        calls.push(args)
        return {
          async *[Symbol.asyncIterator]() {},
          async finalMessage() { return { stop_reason: 'end_turn', content: [], usage: { input_tokens: 1, output_tokens: 1 } } },
        }
      } } }
      await session.start()
      await session.sendMessage('one')
      await session.sendMessage('two')
      assert.equal(calls.length, 2)
      for (const call of calls) {
        assert.ok(/chroxy-instruction-policy compiler=1/.test(call.system))
        assert.ok(call.system.indexOf('MACHINE POLICY') < call.system.indexOf('ROOT POLICY'))
        assert.ok(call.system.indexOf('ROOT POLICY') < call.system.indexOf('NESTED POLICY'))
        assert.ok(call.system.indexOf('NESTED POLICY') < call.system.indexOf('PREAMBLE'))
      }
      assert.equal(session.providerInstructionProjection.status, 'delivered')
      assert.deepEqual(session.providerInstructionProjection.includedRequiredRuleIds, [
        'machine-rule', 'root-rule', 'nested-rule',
      ])
      await session.destroy()
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('rejects the readiness wait promptly with the failed start reason', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'chroxy-policy-start-failure-'))
    let manager
    t.after(() => {
      try { manager?.destroyAll() } finally { rmSync(root, { recursive: true, force: true }) }
    })
    const provider = `instruction-start-failure-${process.pid}`
    const Compatible = createAnthropicCompatibleSessionClass({
      id: provider,
      baseUrl: 'http://127.0.0.1:1',
      defaultModel: 'fixture-model',
    })
    class FailingProvider extends Compatible {
      async start() { throw new Error('forced policy startup failure') }
    }
    registerProvider(provider, FailingProvider)
    manager = new SessionManager({
      skipPreflight: true,
      providerType: provider,
      stateFilePath: join(root, 'session-state.json'),
    })
    const sessionId = manager.createSession({ cwd: root, provider })
    let timer
    t.after(() => clearTimeout(timer))
    await assert.rejects(Promise.race([
      waitForSessionReady(manager, sessionId),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('readiness wait did not settle within 1 second')), 1000)
      }),
    ]), /forced policy startup failure/)
    assert.equal(manager.listenerCount('session_create_failed'), 0)
  })

  it('delivers authored policy from SessionManager through a configured compatible HTTP request', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'chroxy-policy-manager-'))
    const home = join(root, 'home')
    const project = join(root, 'project')
    const configDir = join(root, 'config')
    const mcpConfigPath = join(root, 'empty-mcp.json')
    mkdirSync(home)
    mkdirSync(project)
    mkdirSync(configDir)
    const source = marked('compatible-manager-rule', 'MANAGER COMPATIBLE POLICY')
    writeFileSync(join(project, 'AGENTS.md'), source)
    writeFileSync(mcpConfigPath, JSON.stringify({ mcpServers: {} }))

    let requestBody = null
    let requestPath = null
    const api = createServer((req, res) => {
      const chunks = []
      req.on('data', chunk => chunks.push(chunk))
      req.on('end', () => {
        requestPath = req.url
        requestBody = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        const events = [
          { type: 'message_start', message: { id: 'msg_fixture', type: 'message', role: 'assistant', model: 'fixture-model', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } },
          { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
          { type: 'content_block_stop', index: 0 },
          { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
          { type: 'message_stop' },
        ]
        for (const event of events) {
          res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
        }
        res.end()
      })
    })

    let manager = null
    t.after(async () => {
      try {
        manager?.destroyAll()
      } finally {
        try {
          api.closeAllConnections?.()
          await new Promise(resolve => api.close(resolve))
        } finally {
          rmSync(root, { recursive: true, force: true })
        }
      }
    })
    await new Promise((resolve, reject) => {
      api.once('error', reject)
      api.listen(0, '127.0.0.1', resolve)
    })
    const provider = `instruction-compatible-${process.pid}`
    const Provider = createAnthropicCompatibleSessionClass({
      id: provider,
      baseUrl: `http://127.0.0.1:${api.address().port}`,
      defaultModel: 'fixture-model',
    })
    registerProvider(provider, Provider)

    await withEnv({
      HOME: home,
      CHROXY_CONFIG_DIR: configDir,
      CHROXY_CLAUDE_CONFIG: mcpConfigPath,
    }, async () => {
      manager = new SessionManager({
        skipPreflight: true,
        maxSessions: 1,
        defaultCwd: project,
        providerType: provider,
        stateFilePath: join(root, 'session-state.json'),
      })
      const sessionId = manager.createSession({
        cwd: project,
        provider,
        model: 'fixture-model',
      })
      const session = manager.getSession(sessionId).session
      await waitForSessionReady(manager, sessionId)

      assert.equal(session._loadProjectInstructions, true)
      assert.equal(session.providerInstructionProjection.status, 'delivered')
      assert.deepEqual(session.providerInstructionProjection.includedRequiredRuleIds, ['compatible-manager-rule'])
      assert.deepEqual(session.mcpServers, [])

      await session.sendMessage('exercise the local compatible endpoint')
      assert.ok(requestPath.startsWith('/v1/messages'))
      assert.equal(typeof requestBody?.system, 'string')
      assert.ok(requestBody.system.includes(source))
      assert.ok(requestBody.system.includes('chroxy-instruction-policy compiler=1'))
    })
  })

  it('refuses startup before model client use when compilation fails', async () => {
    const root = mkdtempSync(join(tmpdir(), 'chroxy-policy-over-budget-'))
    try {
      writeFileSync(join(root, 'AGENTS.md'), 'x'.repeat(96 * 1024))
      const session = new ClaudeByokSession({
        cwd: root,
        _instructionPolicyLoader: opts => loadByokInstructionPolicy({ ...opts, resolveRepoRoot: async () => root }),
        _machineInstructionPath: null,
      })
      let used = false
      session._client = { messages: { stream: () => { used = true } } }
      await assert.rejects(session.start(), /exceeds 98304 bytes/)
      assert.equal(used, false)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
})

it('public rule ids that only contain the reserved id are kept', () => {
  for (const id of ['machine-local-other', 'public-machine-local-policy', 'machine-local-guidance']) {
    const publicText = `# Root\n<!--default:${id}-->\nSYNTHETIC_PUBLIC_MUST_SURVIVE\n`
    assert.equal(stripMachineLocalBlocks(`${publicText}<!--default:machine-local-->\nSYNTHETIC_PRIVATE\n`), publicText)
    const after = `<!--default:${id}-->\nSYNTHETIC_PUBLIC_AFTER\n`
    assert.equal(stripMachineLocalBlocks(`# Root\n<!--default:machine-local-->\nSYNTHETIC_PRIVATE\n${after}`), `# Root\n${after}`)
  }
})
