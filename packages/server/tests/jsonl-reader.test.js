import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, mkdtempSync, rmSync, realpathSync } from 'fs'
import { join } from 'path'
import { tmpdir, homedir } from 'os'
import {
  encodeProjectPath,
  decodeProjectPath,
  resolveJsonlPath,
  hasPersistedTranscript,
  projectSlug,
  canonicalProjectCwd,
  PROJECT_CWD_REALPATH,
  getJsonlMtime,
  readConversationHistoryWithMetaAsync,
  MAX_TRANSCRIPT_BYTES,
  MAX_MESSAGES,
  promptPreview,
  typedTextOf,
  stripInjectedBlocks,
  dropInjectedSection,
  isInjectedHeading,
} from '../src/jsonl-reader.js'
import { transcriptPathForSessionFile } from '../src/transcript-tasks.js'

describe('encodeProjectPath', () => {
  it('replaces slashes with dashes', async () => {
    assert.equal(
      encodeProjectPath('/Users/alice/projects/myrepo'),
      '-Users-alice-projects-myrepo',
    )
  })

  it('handles root path', async () => {
    assert.equal(encodeProjectPath('/'), '-')
  })

  it('handles path without leading slash', async () => {
    assert.equal(encodeProjectPath('foo/bar'), 'foo-bar')
  })

  // #7283 — the key must MATCH the directory Claude Code itself writes, so these
  // expectations are copied from real ~/.claude/projects names on disk, not
  // derived from the implementation. Every non-alphanumeric character becomes
  // `-`: 88 directories on a macOS host held nothing outside [A-Za-z0-9-], and
  // the Windows host's one directory was `A--tmp` for `A:\tmp`.
  it('flattens a dot, so a worktree under .claude/ gets the key Claude Code writes (#7283)', async () => {
    assert.equal(
      encodeProjectPath('/Users/blamechris/Projects/chroxy/.claude/worktrees/prime-directive-readiness-54b6c2'),
      '-Users-blamechris-Projects-chroxy--claude-worktrees-prime-directive-readiness-54b6c2',
    )
    assert.equal(encodeProjectPath('/Users/blamechris/.codex/sessions'), '-Users-blamechris--codex-sessions')
  })

  it('flattens spaces and underscores (#7283)', async () => {
    assert.equal(
      encodeProjectPath('/Users/x/Downloads/Mom Hospitalization Files'),
      '-Users-x-Downloads-Mom-Hospitalization-Files',
    )
    assert.equal(encodeProjectPath('/private/tmp/my.dotted_dir'), '-private-tmp-my-dotted-dir')
  })

  it('flattens a Windows drive letter and backslashes (#7283)', async () => {
    assert.equal(encodeProjectPath('A:\\tmp'), 'A--tmp')
    assert.equal(encodeProjectPath('C:\\Users\\chris\\proj'), 'C--Users-chris-proj')
  })

  it('throws on a non-string cwd rather than inventing a `null` key (#7283 review)', async () => {
    // session-manager-history-error.test.js depends on this: a null cwd must
    // reach getFullHistoryAsync's catch (and its log line), not read
    // ~/.claude/projects/null/<id>.jsonl and fall back silently.
    assert.throws(() => encodeProjectPath(null), TypeError)
    assert.throws(() => resolveJsonlPath(undefined, 'abc-123'), TypeError)
  })

  it('agrees with the transcript path transcript-tasks derives from a session file (#7283)', async () => {
    // The two call sites used to carry separate encoders that disagreed on any
    // cwd with a dot. Pin them to one answer.
    const dir = mkdtempSync(join(tmpdir(), 'chroxy-7283-'))
    try {
      const cwd = '/Users/x/Projects/repo/.claude/worktrees/wt_1'
      const sessionId = '34b3489f-d698-43af-a02e-b4be0c679e42'
      const sessFile = join(dir, '123.json')
      writeFileSync(sessFile, JSON.stringify({ pid: 123, sessionId, cwd }))
      assert.equal(transcriptPathForSessionFile(sessFile), resolveJsonlPath(cwd, sessionId))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('projectSlug — 8.3 short names (#8978)', () => {
  const SHORT = 'C:\\WINDOWS\\SERVIC~1\\proj'
  const LONG = 'C:\\WINDOWS\\ServiceProfiles\\proj'
  // Stand-in for the native realpath: expands the short form, passes the rest through.
  const fakeNative = (p) => (p === SHORT ? LONG : p)

  it('a short-form and a long-form cwd produce the same slug on win32', () => {
    const opts = { platform: 'win32', realpath: fakeNative }
    assert.equal(projectSlug(SHORT, opts), projectSlug(LONG, opts))
    assert.equal(projectSlug(SHORT, opts), encodeProjectPath(LONG))
    assert.notEqual(encodeProjectPath(SHORT), encodeProjectPath(LONG))
  })

  it('the default resolver is the native realpath, not the JS one', () => {
    assert.equal(PROJECT_CWD_REALPATH, realpathSync.native)
    assert.notEqual(PROJECT_CWD_REALPATH, realpathSync)
  })

  it('resolveJsonlPath: short and long cwd give the same transcript path', () => {
    const opts = { platform: 'win32', realpath: fakeNative }
    const env = { CLAUDE_CONFIG_DIR: join(tmpdir(), 'claude-cfg-8978') }
    assert.equal(resolveJsonlPath(SHORT, 'abc', env, opts), resolveJsonlPath(LONG, 'abc', env, opts))
    assert.ok(resolveJsonlPath(SHORT, 'abc', env, opts).includes(encodeProjectPath(LONG)))
  })

  it('hasPersistedTranscript derives its slug through the resolver', () => {
    const cfg = mkdtempSync(join(tmpdir(), 'claude-cfg-8978-'))
    try {
      const seen = []
      const realpath = (p) => { seen.push(p); return fakeNative(p) }
      hasPersistedTranscript(SHORT, 'abc', { CLAUDE_CONFIG_DIR: cfg }, { platform: 'win32', realpath })
      assert.deepEqual(seen, [SHORT])
    } finally {
      rmSync(cfg, { recursive: true, force: true })
    }
  })

  it('does not resolve on other platforms (behaviour unchanged)', () => {
    const opts = { platform: 'darwin', realpath: fakeNative }
    assert.equal(canonicalProjectCwd(SHORT, opts), SHORT)
    assert.equal(projectSlug('/a/b', opts), encodeProjectPath('/a/b'))
  })

  it('falls back to the given path when it cannot be resolved', () => {
    const boom = () => { throw Object.assign(new Error('x'), { code: 'ENOENT' }) }
    assert.equal(canonicalProjectCwd(SHORT, { platform: 'win32', realpath: boom }), SHORT)
  })

  it('still throws for a non-string cwd', () => {
    assert.throws(() => projectSlug(null, { platform: 'win32' }))
  })

  it('real Windows tmpdir: short and native forms share a slug', { skip: process.platform !== 'win32' }, () => {
    const native = realpathSync.native(tmpdir())
    assert.equal(projectSlug(tmpdir()), projectSlug(native))
    assert.equal(projectSlug(tmpdir()), encodeProjectPath(native))
  })
})

describe('decodeProjectPath', () => {
  it('decodes path that exists on disk', async () => {
    // /tmp always exists on macOS/Linux
    const result = decodeProjectPath('-tmp')
    assert.equal(result, '/tmp')
  })

  it('returns null for nonexistent path', async () => {
    const result = decodeProjectPath('-nonexistent-path-that-does-not-exist')
    assert.equal(result, null)
  })

  it('returns null for path that decodes to a file, not directory', async () => {
    // Even if the decoded path exists, it must be a directory
    assert.equal(decodeProjectPath('no-leading-slash'), null)
  })
})

describe('resolveJsonlPath', () => {
  it('builds correct path from cwd and conversation ID', async () => {
    const result = resolveJsonlPath('/Users/test/project', 'abc-123')
    const expected = join(
      homedir(),
      '.claude',
      'projects',
      '-Users-test-project',
      'abc-123.jsonl',
    )
    assert.equal(result, expected)
  })
})

describe('getJsonlMtime', () => {
  let tempDir

  it('returns mtime for existing file', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'chroxy-jsonl-test-'))
    const filePath = join(tempDir, 'test.jsonl')
    writeFileSync(filePath, '{}')
    const mtime = getJsonlMtime(filePath)
    assert.equal(typeof mtime, 'number')
    assert.ok(mtime > 0)
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('returns null for missing file', async () => {
    assert.equal(getJsonlMtime('/nonexistent/path/file.jsonl'), null)
  })
})

describe('readConversationHistoryWithMetaAsync — parsed message shapes (#7520: the sole reader)', () => {
  let tempDir

  function writeJsonl(filename, entries) {
    const filePath = join(tempDir, filename)
    const content = entries.map(e => JSON.stringify(e)).join('\n')
    writeFileSync(filePath, content)
    return filePath
  }

  // Create temp dir before each describe block
  function setup() {
    tempDir = mkdtempSync(join(tmpdir(), 'chroxy-jsonl-test-'))
  }

  function teardown() {
    rmSync(tempDir, { recursive: true, force: true })
  }

  describe('missing file', () => {
    it('returns empty array for nonexistent file', async () => {
      const result = (await readConversationHistoryWithMetaAsync('/nonexistent/path/file.jsonl')).messages
      assert.deepEqual(result, [])
    })
  })

  describe('user messages', () => {
    it('parses user text entries', async () => {
      setup()
      try {
        const filePath = writeJsonl('test.jsonl', [
          {
            type: 'user',
            uuid: 'u1',
            timestamp: '2026-01-15T10:00:00.000Z',
            message: {
              content: [{ type: 'text', text: 'Hello Claude' }],
            },
          },
        ])
        const result = (await readConversationHistoryWithMetaAsync(filePath)).messages
        assert.equal(result.length, 1)
        assert.equal(result[0].type, 'user_input')
        assert.equal(result[0].content, 'Hello Claude')
        assert.equal(result[0].messageId, 'u1')
        assert.equal(result[0].timestamp, new Date('2026-01-15T10:00:00.000Z').getTime())
      } finally {
        teardown()
      }
    })

    it('joins multiple text blocks with newlines', async () => {
      setup()
      try {
        const filePath = writeJsonl('test.jsonl', [
          {
            type: 'user',
            uuid: 'u2',
            timestamp: '2026-01-15T10:00:00.000Z',
            message: {
              content: [
                { type: 'text', text: 'Line 1' },
                { type: 'text', text: 'Line 2' },
              ],
            },
          },
        ])
        const result = (await readConversationHistoryWithMetaAsync(filePath)).messages
        assert.equal(result.length, 1)
        assert.equal(result[0].content, 'Line 1\nLine 2')
      } finally {
        teardown()
      }
    })

    it('skips user entries with tool_result content', async () => {
      setup()
      try {
        const filePath = writeJsonl('test.jsonl', [
          {
            type: 'user',
            uuid: 'u3',
            message: {
              content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'result' }],
            },
          },
        ])
        const result = (await readConversationHistoryWithMetaAsync(filePath)).messages
        assert.equal(result.length, 0)
      } finally {
        teardown()
      }
    })

    it('skips user entries with no content', async () => {
      setup()
      try {
        const filePath = writeJsonl('test.jsonl', [
          { type: 'user', uuid: 'u5', message: {} },
          { type: 'user', uuid: 'u6', message: { content: '   ' } },
          { type: 'user', uuid: 'u7', message: { content: 42 } },
        ])
        const result = (await readConversationHistoryWithMetaAsync(filePath)).messages
        assert.equal(result.length, 0)
      } finally {
        teardown()
      }
    })

    // #8951: claude-tui writes the prompt as a plain string, not a block array.
    describe('string-content user entries (claude-tui, #8951)', () => {
      const tui = (uuid, ts, content, extra = {}) => ({
        type: 'user', uuid, timestamp: ts, message: { role: 'user', content }, ...extra,
      })
      const reply = (uuid, ts, text) => ({
        type: 'assistant', uuid, timestamp: ts,
        message: { role: 'assistant', content: [{ type: 'text', text }] },
      })

      it('replays a claude-tui prompt and its reply, in order', async () => {
        setup()
        try {
          const filePath = writeJsonl('tui.jsonl', [
            tui('u1', '2026-01-01T00:00:00Z', 'ping'),
            reply('a1', '2026-01-01T00:00:01Z', 'pong'),
            tui('u2', '2026-01-01T00:00:02Z', 'ping again'),
            reply('a2', '2026-01-01T00:00:03Z', 'pong again'),
          ])
          const result = (await readConversationHistoryWithMetaAsync(filePath)).messages
          assert.deepEqual(result.map((m) => [m.type, m.content, m.messageId]), [
            ['user_input', 'ping', 'u1'],
            ['response', 'pong', 'a1'],
            ['user_input', 'ping again', 'u2'],
            ['response', 'pong again', 'a2'],
          ])
        } finally {
          teardown()
        }
      })

      it('still replays array-content prompts and hides tool_result-only entries', async () => {
        setup()
        try {
          const filePath = writeJsonl('sdk.jsonl', [
            tui('u1', '2026-01-01T00:00:00Z', [{ type: 'text', text: 'sdk prompt' }]),
            tui('u2', '2026-01-01T00:00:01Z', [{ type: 'tool_result', tool_use_id: 't1', content: 'out' }]),
            tui('u3', '2026-01-01T00:00:02Z', 'tui prompt'),
            // a tool_result entry that also carries text is still tool flow
            tui('u4', '2026-01-01T00:00:03Z', [
              { type: 'tool_result', tool_use_id: 't2', content: 'out' },
              { type: 'text', text: 'text beside a tool_result' },
            ]),
          ])
          const result = (await readConversationHistoryWithMetaAsync(filePath)).messages
          assert.deepEqual(result.map((m) => m.content), ['sdk prompt', 'tui prompt'])
        } finally {
          teardown()
        }
      })

      it('hides string entries the harness wrote rather than a person', async () => {
        setup()
        try {
          const noise = [
            tui('n1', '2026-01-01T00:00:00Z', 'Caveat: generated while running local commands', { isMeta: true }),
            tui('n2', '2026-01-01T00:00:01Z', 'This session is being continued from a previous conversation', { isCompactSummary: true }),
            tui('n3', '2026-01-01T00:00:02Z', '<command-name>/login</command-name>\n<command-message>login</command-message>'),
            tui('n4', '2026-01-01T00:00:03Z', '<local-command-stdout>Login successful</local-command-stdout>'),
            tui('n5', '2026-01-01T00:00:04Z', '<local-command-stderr>oops</local-command-stderr>'),
            tui('n6', '2026-01-01T00:00:05Z', '<local-command-caveat>Caveat: DO NOT respond</local-command-caveat>'),
            tui('n7', '2026-01-01T00:00:06Z', '<system-reminder>be brief</system-reminder>'),
            tui('n8', '2026-01-01T00:00:07Z', '<task-notification>\n<task-id>x</task-id>\n</task-notification>'),
            tui('n9', '2026-01-01T00:00:08Z', '<ci-monitor-event kind="x">done</ci-monitor-event>'),
            tui('n10', '2026-01-01T00:00:09Z', '\n  <system-reminder>leading whitespace</system-reminder>'),
            tui('n11', '2026-01-01T00:00:09Z', '<bash-input>ls -la</bash-input>'),
            tui('n12', '2026-01-01T00:00:09Z', '<bash-stdout>total 0</bash-stdout><bash-stderr></bash-stderr>'),
            tui('n13', '2026-01-01T00:00:09Z', '<bash-stderr>not found</bash-stderr>'),
            tui('n14', '2026-01-01T00:00:09Z', '<command-args>--verbose</command-args>'),
            // A subagent's Task prompt written into the same file (older Claude Code).
            tui('n15', '2026-01-01T00:00:09Z', 'Search the repo for the config loader', { isSidechain: true }),
          ]
          const filePath = writeJsonl('noise.jsonl', [
            ...noise,
            tui('u1', '2026-01-01T00:00:10Z', 'a real prompt that mentions <system-reminder> mid-text'),
          ])
          const result = (await readConversationHistoryWithMetaAsync(filePath)).messages
          assert.deepEqual(result.map((m) => m.messageId), ['u1'])
        } finally {
          teardown()
        }
      })
    })
  })

  describe('assistant messages', () => {
    it('parses assistant text responses', async () => {
      setup()
      try {
        const filePath = writeJsonl('test.jsonl', [
          {
            type: 'assistant',
            uuid: 'a1',
            timestamp: '2026-01-15T10:01:00.000Z',
            message: {
              content: [{ type: 'text', text: 'Here is my response.' }],
            },
          },
        ])
        const result = (await readConversationHistoryWithMetaAsync(filePath)).messages
        assert.equal(result.length, 1)
        assert.equal(result[0].type, 'response')
        assert.equal(result[0].content, 'Here is my response.')
        assert.equal(result[0].messageId, 'a1')
      } finally {
        teardown()
      }
    })

    it('parses assistant tool_use blocks', async () => {
      setup()
      try {
        const filePath = writeJsonl('test.jsonl', [
          {
            type: 'assistant',
            uuid: 'a2',
            timestamp: '2026-01-15T10:02:00.000Z',
            message: {
              content: [
                {
                  type: 'tool_use',
                  id: 'tool-1',
                  name: 'Read',
                  input: { file_path: '/tmp/test.js' },
                },
              ],
            },
          },
        ])
        const result = (await readConversationHistoryWithMetaAsync(filePath)).messages
        assert.equal(result.length, 1)
        assert.equal(result[0].type, 'tool_use')
        assert.equal(result[0].tool, 'Read')
        assert.equal(result[0].messageId, 'tool-1')
        assert.deepEqual(JSON.parse(result[0].content), { file_path: '/tmp/test.js' })
      } finally {
        teardown()
      }
    })

    it('handles mixed text and tool_use in one assistant entry', async () => {
      setup()
      try {
        const filePath = writeJsonl('test.jsonl', [
          {
            type: 'assistant',
            uuid: 'a3',
            timestamp: '2026-01-15T10:03:00.000Z',
            message: {
              content: [
                { type: 'text', text: 'Let me read that file.' },
                { type: 'tool_use', id: 'tool-2', name: 'Read', input: { file_path: '/tmp/foo' } },
              ],
            },
          },
        ])
        const result = (await readConversationHistoryWithMetaAsync(filePath)).messages
        assert.equal(result.length, 2)
        assert.equal(result[0].type, 'response')
        assert.equal(result[0].content, 'Let me read that file.')
        assert.equal(result[1].type, 'tool_use')
        assert.equal(result[1].tool, 'Read')
      } finally {
        teardown()
      }
    })

    it('uses "unknown" for tool_use without name', async () => {
      setup()
      try {
        const filePath = writeJsonl('test.jsonl', [
          {
            type: 'assistant',
            uuid: 'a4',
            message: {
              content: [{ type: 'tool_use', id: 'tool-3', input: {} }],
            },
          },
        ])
        const result = (await readConversationHistoryWithMetaAsync(filePath)).messages
        assert.equal(result[0].tool, 'unknown')
      } finally {
        teardown()
      }
    })
  })

  describe('skipped entries', () => {
    it('skips queue-operation entries', async () => {
      setup()
      try {
        const filePath = writeJsonl('test.jsonl', [
          { type: 'queue-operation', data: {} },
          {
            type: 'user',
            uuid: 'u10',
            message: { content: [{ type: 'text', text: 'kept' }] },
          },
        ])
        const result = (await readConversationHistoryWithMetaAsync(filePath)).messages
        assert.equal(result.length, 1)
        assert.equal(result[0].content, 'kept')
      } finally {
        teardown()
      }
    })

    it('skips file-history-snapshot entries', async () => {
      setup()
      try {
        const filePath = writeJsonl('test.jsonl', [
          { type: 'file-history-snapshot', data: {} },
          {
            type: 'assistant',
            uuid: 'a10',
            message: { content: [{ type: 'text', text: 'kept' }] },
          },
        ])
        const result = (await readConversationHistoryWithMetaAsync(filePath)).messages
        assert.equal(result.length, 1)
        assert.equal(result[0].content, 'kept')
      } finally {
        teardown()
      }
    })
  })

  describe('malformed data handling', () => {
    it('skips malformed JSON lines', async () => {
      setup()
      try {
        const filePath = join(tempDir, 'malformed.jsonl')
        writeFileSync(filePath, [
          '{"type":"user","uuid":"u20","message":{"content":[{"type":"text","text":"good"}]}}',
          'NOT VALID JSON',
          '{"type":"assistant","uuid":"a20","message":{"content":[{"type":"text","text":"also good"}]}}',
        ].join('\n'))
        const result = (await readConversationHistoryWithMetaAsync(filePath)).messages
        assert.equal(result.length, 2)
        assert.equal(result[0].content, 'good')
        assert.equal(result[1].content, 'also good')
      } finally {
        teardown()
      }
    })

    it('handles empty file', async () => {
      setup()
      try {
        const filePath = join(tempDir, 'empty.jsonl')
        writeFileSync(filePath, '')
        const result = (await readConversationHistoryWithMetaAsync(filePath)).messages
        assert.deepEqual(result, [])
      } finally {
        teardown()
      }
    })
  })

  describe('message cap', () => {
    it('caps at 500 most recent messages', async () => {
      setup()
      try {
        const entries = []
        for (let i = 0; i < 600; i++) {
          entries.push({
            type: 'user',
            uuid: `u-${i}`,
            timestamp: `2026-01-15T${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}:00.000Z`,
            message: { content: [{ type: 'text', text: `message ${i}` }] },
          })
        }
        const filePath = writeJsonl('large.jsonl', entries)
        const result = (await readConversationHistoryWithMetaAsync(filePath)).messages
        assert.equal(result.length, 500)
        // Should keep the most recent (last 500)
        assert.equal(result[0].content, 'message 100')
        assert.equal(result[499].content, 'message 599')
      } finally {
        teardown()
      }
    })

    it('returns all messages when under cap', async () => {
      setup()
      try {
        const entries = []
        for (let i = 0; i < 10; i++) {
          entries.push({
            type: 'user',
            uuid: `u-${i}`,
            message: { content: [{ type: 'text', text: `msg ${i}` }] },
          })
        }
        const filePath = writeJsonl('small.jsonl', entries)
        const result = (await readConversationHistoryWithMetaAsync(filePath)).messages
        assert.equal(result.length, 10)
      } finally {
        teardown()
      }
    })
  })

  describe('full conversation flow', () => {
    it('parses a realistic conversation', async () => {
      setup()
      try {
        const filePath = writeJsonl('conversation.jsonl', [
          // User message
          {
            type: 'user',
            uuid: 'u-1',
            timestamp: '2026-01-15T10:00:00.000Z',
            message: { content: [{ type: 'text', text: 'Read the file /tmp/test.js' }] },
          },
          // Assistant with text + tool_use
          {
            type: 'assistant',
            uuid: 'a-1',
            timestamp: '2026-01-15T10:00:01.000Z',
            message: {
              content: [
                { type: 'text', text: 'I\'ll read that file for you.' },
                { type: 'tool_use', id: 'tu-1', name: 'Read', input: { file_path: '/tmp/test.js' } },
              ],
            },
          },
          // Tool result (should be skipped)
          {
            type: 'user',
            uuid: 'u-2',
            timestamp: '2026-01-15T10:00:02.000Z',
            message: {
              content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'file contents here' }],
            },
          },
          // Queue operation (should be skipped)
          { type: 'queue-operation', data: 'something' },
          // Final assistant response
          {
            type: 'assistant',
            uuid: 'a-2',
            timestamp: '2026-01-15T10:00:03.000Z',
            message: {
              content: [{ type: 'text', text: 'Here are the file contents.' }],
            },
          },
        ])

        const result = (await readConversationHistoryWithMetaAsync(filePath)).messages
        assert.equal(result.length, 4)

        assert.equal(result[0].type, 'user_input')
        assert.equal(result[0].content, 'Read the file /tmp/test.js')

        assert.equal(result[1].type, 'response')
        assert.equal(result[1].content, 'I\'ll read that file for you.')

        assert.equal(result[2].type, 'tool_use')
        assert.equal(result[2].tool, 'Read')

        assert.equal(result[3].type, 'response')
        assert.equal(result[3].content, 'Here are the file contents.')
      } finally {
        teardown()
      }
    })
  })
})

describe('readConversationHistoryWithMetaAsync — read behaviour', () => {
  let tempDir

  function _writeJsonl(filename, entries) {
    const filePath = join(tempDir, filename)
    const content = entries.map(e => JSON.stringify(e)).join('\n')
    writeFileSync(filePath, content)
    return filePath
  }

  function setup() {
    tempDir = mkdtempSync(join(tmpdir(), 'chroxy-jsonl-async-'))
  }

  function teardown() {
    rmSync(tempDir, { recursive: true, force: true })
  }

  it('returns empty array for nonexistent file', async () => {
    const result = (await readConversationHistoryWithMetaAsync('/nonexistent/path/file.jsonl')).messages
    assert.deepEqual(result, [])
  })

  it('handles malformed JSON lines', async () => {
    setup()
    try {
      const filePath = join(tempDir, 'malformed.jsonl')
      writeFileSync(filePath, [
        '{"type":"user","uuid":"u1","message":{"content":[{"type":"text","text":"ok"}]}}',
        'NOT JSON',
        '{"type":"assistant","uuid":"a1","message":{"content":[{"type":"text","text":"also ok"}]}}',
      ].join('\n'))

      const result = (await readConversationHistoryWithMetaAsync(filePath)).messages
      assert.equal(result.length, 2)
    } finally {
      teardown()
    }
  })
})

// #6860 — DoS guard: a transcript larger than the byte ceiling is read from the
// TAIL only (bounded), never fully buffered. The maxBytes override lets these
// tests exercise the cap without writing a real 25MB file.
describe('transcript byte ceiling', () => {
  let tempDir

  function writeJsonl(filename, entries) {
    const filePath = join(tempDir, filename)
    const content = entries.map(e => JSON.stringify(e)).join('\n')
    writeFileSync(filePath, content)
    return filePath
  }

  function setup() {
    tempDir = mkdtempSync(join(tmpdir(), 'chroxy-jsonl-ceiling-'))
  }

  function teardown() {
    rmSync(tempDir, { recursive: true, force: true })
  }

  function manyEntries(n) {
    const entries = []
    for (let i = 0; i < n; i++) {
      entries.push({ type: 'user', uuid: `u-${i}`, message: { content: [{ type: 'text', text: `message-${i}` }] } })
    }
    return entries
  }

  it('exposes a sane default ceiling', async () => {
    assert.equal(typeof MAX_TRANSCRIPT_BYTES, 'number')
    assert.ok(MAX_TRANSCRIPT_BYTES >= 10 * 1024 * 1024 && MAX_TRANSCRIPT_BYTES <= 50 * 1024 * 1024,
      'ceiling should sit in the 10-50MB band')
  })

  it('async: caps an oversized transcript to a tail window instead of buffering the whole file', async () => {
    setup()
    try {
      const filePath = writeJsonl('big.jsonl', manyEntries(50))
      // Default (huge) ceiling returns everything.
      const full = (await readConversationHistoryWithMetaAsync(filePath)).messages
      assert.equal(full.length, 50)
      // Tiny override forces a tail read — earliest messages are dropped.
      const capped = (await readConversationHistoryWithMetaAsync(filePath, 200)).messages
      assert.ok(capped.length > 0 && capped.length < 50,
        'must return a truncated subset (tail), not the whole file')
      assert.equal(capped[capped.length - 1].content, 'message-49',
        'the most-recent message must be retained')
      assert.ok(!capped.some(m => m.content === 'message-0'),
        'the earliest message must be dropped by the tail cap')
    } finally {
      teardown()
    }
  })

  it('reads the whole file untruncated when under the ceiling', async () => {
    setup()
    try {
      const filePath = writeJsonl('small.jsonl', manyEntries(5))
      const result = (await readConversationHistoryWithMetaAsync(filePath, 10 * 1024 * 1024)).messages
      assert.equal(result.length, 5)
      assert.equal(result[0].content, 'message-0')
    } finally {
      teardown()
    }
  })
})

/**
 * #7484 — the transcript read has TWO of its own truncations, and a caller
 * holding only the returned array can infer neither: 500 messages back is
 * equally the shape of a 500-message transcript that lost nothing, and a tail
 * read looks exactly like a short file. `request_full_history` puts `truncated`
 * on the wire for this slice, so the reader has to say.
 */
describe('#7484 — the meta reader reports the slice\'s own truncation', () => {
  let tempDir

  function writeJsonl(filename, entries) {
    const filePath = join(tempDir, filename)
    writeFileSync(filePath, entries.map(e => JSON.stringify(e)).join('\n'))
    return filePath
  }

  function setup() {
    tempDir = mkdtempSync(join(tmpdir(), 'chroxy-jsonl-meta-'))
  }

  function teardown() {
    rmSync(tempDir, { recursive: true, force: true })
  }

  // A FIXED timestamp, not the parser's `Date.now()` fallback: two reads of the
  // same file must be comparable entry-for-entry.
  function userEntries(n) {
    return Array.from({ length: n }, (_, i) => ({
      type: 'user',
      uuid: `u-${i}`,
      timestamp: '2026-01-15T00:00:00.000Z',
      message: { content: [{ type: 'text', text: `message ${i}` }] },
    }))
  }

  it('exports the message cap rather than leaving callers to re-derive it', async () => {
    assert.equal(MAX_MESSAGES, 500)
  })

  it('flags truncated when the MAX_MESSAGES cap drops the head of the transcript', async () => {
    setup()
    try {
      const filePath = writeJsonl('over-cap.jsonl', userEntries(MAX_MESSAGES + 100))
      const { messages, truncated } = await readConversationHistoryWithMetaAsync(filePath)
      assert.equal(messages.length, MAX_MESSAGES)
      assert.equal(truncated, true, 'the 100 dropped messages are exactly what `truncated` exists to announce')
      assert.equal(messages[0].content, 'message 100', 'and the retained slice is the most recent')
    } finally {
      teardown()
    }
  })

  it('POSITIVE CONTROL: a transcript EXACTLY at the cap lost nothing and is not flagged', async () => {
    // The boundary is the whole point: `messages.length === 500` cannot be the
    // signal, because a complete 500-message transcript looks identical.
    setup()
    try {
      const filePath = writeJsonl('at-cap.jsonl', userEntries(MAX_MESSAGES))
      const { messages, truncated } = await readConversationHistoryWithMetaAsync(filePath)
      assert.equal(messages.length, MAX_MESSAGES)
      assert.equal(truncated, false)
      assert.equal(messages[0].content, 'message 0', 'nothing was dropped from the head')
    } finally {
      teardown()
    }
  })

  it('POSITIVE CONTROL: a short transcript is not flagged', async () => {
    setup()
    try {
      const filePath = writeJsonl('small.jsonl', userEntries(3))
      assert.deepEqual(
        (await readConversationHistoryWithMetaAsync(filePath)).truncated,
        false,
      )
    } finally {
      teardown()
    }
  })

  it('flags truncated when the BYTE ceiling forces a tail read', async () => {
    // The other truncation, and the one no message count can reveal.
    setup()
    try {
      const filePath = writeJsonl('big.jsonl', userEntries(50))
      const { messages, truncated } = await readConversationHistoryWithMetaAsync(filePath, 200)
      assert.ok(messages.length > 0 && messages.length < 50, 'a tail window, not the whole file')
      assert.equal(truncated, true, 'the head of the file was dropped before parsing ever started')
    } finally {
      teardown()
    }
  })

  it('an unreadable transcript is EMPTY, not truncated', async () => {
    // Nothing was dropped from a slice that does not exist. Flagging it would
    // put a permanent "history incomplete" banner on every session without a
    // transcript — the majority of them.
    const meta = await readConversationHistoryWithMetaAsync('/nonexistent/path/file.jsonl')
    assert.deepEqual(meta, { messages: [], truncated: false })
  })

  it('the async reader reports the same metadata as the sync one', async () => {
    setup()
    try {
      const over = writeJsonl('async-over.jsonl', userEntries(MAX_MESSAGES + 1))
      const under = writeJsonl('async-under.jsonl', userEntries(2))
      const overMeta = await readConversationHistoryWithMetaAsync(over)
      const underMeta = await readConversationHistoryWithMetaAsync(under)
      assert.equal(overMeta.truncated, true)
      assert.equal(overMeta.messages.length, MAX_MESSAGES)
      assert.equal(underMeta.truncated, false)
      assert.deepEqual(
        await readConversationHistoryWithMetaAsync('/nonexistent/path/file.jsonl'),
        { messages: [], truncated: false },
      )
    } finally {
      teardown()
    }
  })

  describe('promptPreview (#9363)', () => {
    const user = (content, extra = {}) => ({ type: 'user', message: { content }, ...extra })

    it('returns a typed string prompt cut to 200 characters', () => {
      assert.equal(promptPreview(user('x'.repeat(250))), 'x'.repeat(200))
    })

    it('returns null for wrapper, flagged and empty strings', () => {
      assert.equal(promptPreview(user('<system-reminder>x</system-reminder>')), null)
      assert.equal(promptPreview(user('hi', { isMeta: true })), null)
      assert.equal(promptPreview(user('')), null)
    })

    it('joins array text blocks with a newline and skips non-text blocks', () => {
      assert.equal(promptPreview(user([{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'text', text: 'b' }])), 'a\nb')
    })

    it('returns null for an array carrying a tool_result', () => {
      assert.equal(promptPreview(user([{ type: 'tool_result' }, { type: 'text', text: 'a' }])), null)
    })

    it('removes injected blocks and keeps what the person typed (#9546)', () => {
      assert.equal(promptPreview(user('<system-reminder>be brief</system-reminder>\nFix it')), 'Fix it')
      assert.equal(promptPreview(user('Fix it <system-reminder>x\ny</system-reminder> now')), 'Fix it  now')
      assert.equal(promptPreview(user([
        { type: 'text', text: '<system-reminder>x</system-reminder>' },
        { type: 'text', text: 'Typed after the reminder' },
      ])), 'Typed after the reminder')
      assert.equal(promptPreview(user('<ci-monitor-event name="a">green</ci-monitor-event>real')), 'real')
    })

    it('returns null for a turn of only injected blocks, array or string (#9546)', () => {
      assert.equal(promptPreview(user('<system-reminder>a</system-reminder>\n<task-notification>b</task-notification>')), null)
      assert.equal(promptPreview(user([{ type: 'text', text: '<system-reminder>a</system-reminder>' }])), null)
    })

    it('returns null when an injected block is never closed (#9546)', () => {
      assert.equal(promptPreview(user('<system-reminder>cut off here')), null)
    })

    it('only scans the first 64 KB: typed text past more than 64 KB of closed blocks is not found (#9546)', () => {
      const block = '<system-reminder>' + 'x'.repeat(1000) + '</system-reminder>'
      const lead = block.repeat(Math.ceil((64 * 1024) / block.length) + 1)
      assert.ok(lead.length > 64 * 1024)
      assert.equal(promptPreview(user(lead + 'typed text')), null)
    })

    it('returns null in bounded time for a 70 KB unclosed block (#9546)', () => {
      const t0 = Date.now()
      assert.equal(promptPreview(user('<system-reminder>' + 'y'.repeat(70 * 1024))), null)
      assert.ok(Date.now() - t0 < 1000, 'preview of an unclosed block must be bounded')
    })

    it('skips flagged array entries too (#9546)', () => {
      assert.equal(promptPreview(user([{ type: 'text', text: 'skill text' }], { isMeta: true })), null)
    })

    it('returns null for non-user entries and missing content', () => {
      assert.equal(promptPreview({ type: 'assistant', message: { content: 'hi' } }), null)
      assert.equal(promptPreview({ type: 'user' }), null)
      assert.equal(promptPreview(null), null)
    })

    describe('what the person typed, not wrappers or injected sections (#9923)', () => {
      const SKILLS = '# User skills\nThe following skills are available for use:\n- a: does a\n- b: does b'
      const cases = [
        // [name, content, expected]
        ['paste only: tags dropped, pasted text kept', '<pasted_content id="2ab6"> Review this diff</pasted_content>', 'Review this diff'],
        ['paste only, second issue example', '<pasted_content id="0e1a">Q: why?\nA: because</pasted_content>', 'Q: why?\nA: because'],
        ['typed text before a short lead is joined with the paste', 'Fix this: <pasted_content id="1">stack trace here</pasted_content>', 'Fix this: stack trace here'],
        ['short outside text is joined with the paste (review example)', 'fix <pasted_content id=1>Traceback: TypeError in parser.js line 4</pasted_content>', 'fix Traceback: TypeError in parser.js line 4'],
        ['outside of exactly 12 characters wins alone', '123456789012 <pasted_content id="1">PASTE</pasted_content>', '123456789012'],
        ['outside of 11 characters is joined', '12345678901 <pasted_content id="1">PASTE</pasted_content>', '12345678901 PASTE'],
        ['punctuation-only outside text is joined however long', '................ <pasted_content id="1">PASTE</pasted_content>', '................ PASTE'],
        ['long typed text around the paste wins', 'Please look <pasted_content id="1">TRACE</pasted_content> at this', 'Please look at this'],
        ['attributes in any order', '<pasted_content kind="text" id="9" >body</pasted_content>', 'body'],
        ['no attributes', '<pasted_content>body</pasted_content>', 'body'],
        ['multiple pastes only', '<pasted_content id="1">one</pasted_content>\n<pasted_content id="2">two</pasted_content>', 'one two'],
        ['nested pastes', '<pasted_content id="1">outer <pasted_content id="2">inner</pasted_content> tail</pasted_content>', 'outer inner tail'],
        ['an opener with no close loses only its token', '<pasted_content id="1">never closed', 'never closed'],
        ['prose mention in backticks keeps the surrounding words (review example)', 'why does `<pasted_content>` appear in my title?', 'why does ` ` appear in my title?'],
        ['prose mention keeps the words after it (review example)', 'explain <pasted_content> tag', 'explain tag'],
        ['a stray closing tag loses only its token', 'Hello</pasted_content> there', 'Hello there'],
        ['an unclosed opener beside a closed pair: its token is cut, the pair unwraps', '<pasted_content id="1">a <pasted_content id="2">inner</pasted_content>', 'a inner'],
        ['a close tag inside pasted text ends that paste', '<pasted_content id="1">one</pasted_content> then </pasted_content> more', 'then more one'],
        ['mixed-case tag is left untouched', '<Pasted_Content id="1">hi</Pasted_Content>', '<Pasted_Content id="1">hi</Pasted_Content>'],
        // Known limitation: an attribute value containing `>` ends the opener early.
        ['attribute value containing > ends the opener early (documented limitation)', '<pasted_content t="a>b">body</pasted_content>', 'b">body'],
        ['empty paste is nothing', '<pasted_content id="1"></pasted_content>', null],
        ['CRLF normalised', '<pasted_content id="1">a\r\nb</pasted_content>', 'a\nb'],
        ['paste inside an injected block is removed with it', '<system-reminder><pasted_content>x</pasted_content></system-reminder>', null],
        ['HTML-like text that is not the wrapper is left alone', 'use <pasted_contents> and <div id="x">hi</div>', 'use <pasted_contents> and <div id="x">hi</div>'],
        ['near-miss tag name is left alone', '<pasted_content_x id="1">hi</pasted_content_x>', '<pasted_content_x id="1">hi</pasted_content_x>'],
        ['tag-like text with no closing > is left alone', 'a <pasted_content id="1" b', 'a <pasted_content id="1" b'],
        ['skills listing is skipped', SKILLS, null],
        ['skills listing with CRLF is skipped', SKILLS.replace(/\n/g, '\r\n'), null],
        ['AGENTS.md section is skipped', '# AGENTS.md instructions for /x\n\nbe nice', null],
        ['skills section then the person\'s words in one turn', SKILLS + '\n\nPlease fix my login bug', 'Please fix my login bug'],
        ['skills listing with a blank line inside is skipped', '# User skills\nThe following skills are available:\n\n- a: does a\n- b: does b', null],
        ['skills listing with an indented continuation after a blank line is skipped', '# User skills\nThe following skills are available:\n- a: does a\n\n  more of a\n- b: does b', null],
        ['skills listing with nested headings and paragraphs is skipped', '# User skills\nThe following skills are available:\n\n## Skill: one\n\nDoes the first thing.\n\n## Skill: two\n\nDoes the second thing.\n\n1. step\n2. step', null],
        ['skills listing with a blank line, then typed words', '# User skills\nThe following skills are available:\n\n- a: does a\n- b: does b\n\nPlease fix my login bug', 'Please fix my login bug'],
        ['skills listing with headings, then typed words', '# User skills\nThe following skills are available:\n\n## Skill: one\n\nDoes the first thing.\n\nPlease fix my login bug', 'Please fix my login bug'],
        ['skills section then words, CRLF', (SKILLS + '\n\nPlease fix my login bug').replace(/\n/g, '\r\n'), 'Please fix my login bug'],
        ['skills section then a paste', SKILLS + '\n\n<pasted_content id="1">Traceback: boom in parser.js</pasted_content>', 'Traceback: boom in parser.js'],
        ['AGENTS.md section with words after a blank line is still skipped whole', '# AGENTS.md instructions for /x\n\nbe nice\n\nand then me', null],
        ['an injected block after the skills section is stripped first', SKILLS + '\n\n<system-reminder>x</system-reminder>', null],
        ['a user heading that merely starts similarly is kept', '# User skills matrix for my team', '# User skills matrix for my team'],
        ['an ordinary user heading is kept', '# My plan\nstep one', '# My plan\nstep one'],
        ['a skills heading mid-text is removed, keeping the prefix', 'see\n# User skills\nThe following', 'see'],
      ]
      for (const [name, content, expected] of cases) {
        it(name, () => assert.equal(promptPreview(user(content)), expected))
      }

      describe('remaining listing and paste shapes (#9962)', () => {
        const leads = [
          ['block quote', '> Apply this skill carefully.'],
          ['code fence', '```sh\n\necho skill\n\n```'],
          ['tilde code fence', '~~~text\n\nskill example\n\n~~~'],
          ['table row', '| Skill | Purpose |\n| --- | --- |\n| one | example |'],
          ['horizontal rule', '---'],
          ['underscore rule', '___'],
          ['equals rule', '==='],
          ['plus bullet', '+ skill: describes the workflow'],
          ['HTML details block', '<details>\n<summary>Skill guide</summary>\n</details>'],
          ['HTML div block', '<div>Skill guide</div>'],
          ['image lead', '![Skill guide](./guide.png)'],
          ['HTML comment', '<!--\n\nSkill implementation notes\n\n-->'],
          ['inline HTML comment', '- skill <!--\n\nSkill implementation notes\n\n-->', 'Skill implementation notes\n\n-->'],
          ['backtick lead', '`skill-name` describes the workflow.'],
          ['inline triple-backtick lead', '```skill-name``` describes the workflow.'],
          ['link lead', '[Skill guide](./guide.md) describes the workflow.'],
        ]
        for (const [name, body, expected = null] of leads) {
          it(`keeps a ${name} after a blank line inside the listing`, () => {
            const listing = `${SKILLS}\n\n${body}`
            assert.equal(promptPreview(user(listing)), expected)
            assert.equal(promptPreview(user(`${listing}\n\nPlease fix my login bug`)),
              expected ? `${expected}\n\nPlease fix my login bug` : 'Please fix my login bug')
          })
        }

        it('preserves a skills heading inside the person\'s fenced example', () => {
          const text = '```markdown\n# User skills\nThe following skills are available:\n- a: does a\n```\n\nPlease preserve this heading'
          assert.equal(typedTextOf(text), text)
        })

        it('does not treat inline triple-backtick code as an unclosed fence', () => {
          const text = `${SKILLS}\n\n\`\`\`skill-name\`\`\` describes the workflow.\n\nPlease fix my login bug`
          assert.equal(typedTextOf(text), 'Please fix my login bug')
        })

        for (const [name, open, close, opensContext = true] of [
          ['backtick fence', '```markdown', '```'],
          ['tilde fence', '~~~markdown', '~~~'],
          ['HTML comment', '<!--', '-->'],
          ['inline HTML comment', 'My example <!--', '-->', false],
          ['reopened HTML comment', '<!-- first --> <!--', '-->', false],
        ]) {
          it(`tracks a ${name} before and after a real listing`, () => {
            const example = `${open}\n${SKILLS}\n${close}\n\nPlease preserve this heading`
            const expected = opensContext ? example : `${open}\nPlease preserve this heading`
            assert.equal(typedTextOf(`${example}\n\n${SKILLS}`), expected)
            assert.equal(typedTextOf(`${SKILLS}\n\nReview this example:\n${example}`), `Review this example:\n${expected}`)
          })
          it(`${opensContext ? 'fails closed for' : 'does not open context for'} an unclosed ${name} inside a listing`, () => {
            assert.equal(typedTextOf(`${SKILLS}\n${open}\n\nPlease fix my login bug`),
              opensContext ? null : 'Please fix my login bug')
          })
        }

        it('keeps the request after literal comment syntax in a listing code span', () => {
          const text = `${SKILLS}\n- html: use \`<!--\` to start an HTML comment\n\nPlease fix my login bug`
          assert.equal(typedTextOf(text), 'Please fix my login bug')
        })

        it('removes a real listing after literal comment syntax in a prose code span', () => {
          const request = 'Please explain `<!--` in this parser'
          assert.equal(typedTextOf(`${request}\n\n${SKILLS}`), request)
        })

        for (const [name, indent] of [
          ['four spaces', '    '],
          ['tab', '\t'],
          ['space and tab', ' \t'],
          ['three spaces and tab', '   \t'],
        ]) {
          it(`does not open comment context before a listing with ${name}`, () => {
            const example = `${indent}<!-- literal comment syntax`
            assert.equal(typedTextOf(`${example}\n\n${SKILLS}`), example.trimStart())
          })
          it(`keeps the request after literal comment syntax indented by ${name} in a listing`, () => {
            assert.equal(typedTextOf(`${SKILLS}\n${indent}<!-- literal comment syntax\n\nPlease fix my login bug`),
              'Please fix my login bug')
          })
        }

        for (const indent of ['', ' ', '  ', '   ']) {
          it(`opens comment context with ${indent.length} leading spaces`, () => {
            const example = `${indent}<!--\n\n${SKILLS}\n-->`
            assert.equal(typedTextOf(example), example.trimStart())
            assert.equal(typedTextOf(`${SKILLS}\n${indent}<!--\n\nPlease fix my login bug`), null)
          })
        }

        for (const indent of ['', '   ']) {
          it(`closes <!--> immediately with ${indent.length} leading spaces`, () => {
            assert.equal(typedTextOf(`${indent}<!-->\n\n${SKILLS}`), '<!-->')
            assert.equal(typedTextOf(`${SKILLS}\n${indent}<!-->\n\nPlease fix my login bug`),
              'Please fix my login bug')
          })
        }

        it('preserves a tab-led AGENTS.md heading after a leading blank line as code', () => {
          const text = ' \n\t# AGENTS.md instructions for /x\n\nbe nice'
          assert.equal(isInjectedHeading(text), false)
          assert.equal(typedTextOf(text), text.trim())
          assert.equal(isInjectedHeading(' \n\t# My plan'), false)
        })

        it('recognizes a three-space AGENTS.md heading after a leading blank line', () => {
          const text = ' \n   # AGENTS.md instructions for /x\n\nbe nice'
          assert.equal(isInjectedHeading(text), true)
          assert.equal(typedTextOf(text), null)
        })

        for (const [indentName, indent, isHeading] of [
          ['zero spaces', '', true], ['one space', ' ', true],
          ['two spaces', '  ', true], ['three spaces', '   ', true],
          ['four spaces', '    ', false], ['tab', '\t', false],
          ['space and tab', ' \t', false],
        ]) {
          for (const [endingName, ending] of [['LF', '\n'], ['CRLF', '\r\n'], ['CR', '\r']]) {
            for (const [sectionName, section, request] of [
              ['skills', SKILLS, 'Please fix my login bug'],
              ['AGENTS', '# AGENTS.md instructions for /x\n\nbe nice', null],
            ]) {
              it(`applies heading indentation to ${sectionName} with ${indentName} (${endingName})`, () => {
                const sectionText = `${indent}${section}`
                const text = request ? `${sectionText}\n\n${request}` : sectionText
                const expected = isHeading ? request : text.trim()
                for (const prefix of ['', ' \n']) {
                  const input = `${prefix}${text}`.replace(/\n/g, ending)
                  assert.equal(typedTextOf(input), expected)
                  assert.equal(isInjectedHeading(input), isHeading)
                }
                if (sectionName === 'skills') {
                  const input = `Please review the parser\n\n${sectionText}`.replace(/\n/g, ending)
                  assert.equal(typedTextOf(input), isHeading ? 'Please review the parser' : input.replace(/\r\n?/g, '\n'))
                }
              })
            }

            it(`classifies a nested heading with ${indentName} (${endingName})`, () => {
              const text = `${SKILLS}\n\n${indent}## Skill: one\n\nDoes the first thing.\n\nPlease fix my login bug`
              assert.equal(typedTextOf(text.replace(/\n/g, ending)),
                isHeading ? 'Please fix my login bug' : 'Does the first thing.\n\nPlease fix my login bug')
            })
          }
        }

        for (const indent of ['', ' ', '  ', '   ', '    ', '\t']) {
          it(`keeps listing markers and indented continuations with ${JSON.stringify(indent)} indentation`, () => {
            for (const [, body, expected = null] of leads) {
              if (expected !== null) continue // inline comments do not open block context
              const indented = body.split('\n').map(line => line ? `${indent}${line}` : line).join('\n')
              const text = `${SKILLS}\n\n${indented}\n\nPlease fix my login bug`
              assert.equal(typedTextOf(text), 'Please fix my login bug')
            }
          })
        }

        for (const [name, ending] of [['LF', '\n'], ['CRLF', '\r\n'], ['CR', '\r']]) {
          it(`preserves leading indented code without hiding a real listing (${name})`, () => {
            const example = '    ```\n    sample\n    ```'
            const text = `${example}\n\n${SKILLS}`.replace(/\n/g, ending)
            assert.equal(typedTextOf(text), example.trim())
          })
        }

        for (const char of ['`', '~']) {
          it(`closes a ${char} fence only with matching, sufficiently long, unindented markers`, () => {
            const open = `   ${char.repeat(4)}markdown`
            const invalid = [char.repeat(3), (char === '`' ? '~' : '`').repeat(4),
              `    ${char.repeat(4)}`, `${char.repeat(4)} trailing text`]
            const body = invalid.map((line) => `${line}\n\nStill inside the listing`).join('\n')
            const text = `${SKILLS}\n${open}\n\nHidden paragraph\n${body}\n   ${char.repeat(5)} \t\n\nPlease fix my login bug`
            assert.equal(typedTextOf(text), 'Please fix my login bug')
          })
        }

        it('allows backticks in a tilde fence info string', () => {
          const example = `~~~example \`code\`\n${SKILLS}\n~~~`
          assert.equal(typedTextOf(`${example}\n\n${SKILLS}`), example)
        })

        for (const char of ['`', '~']) {
          for (const [name, suffix] of [['NBSP', '\u00a0'], ['em space', '\u2003'], ['line separator', '\u2028']]) {
            it(`does not close a ${char} fence with trailing ${name}`, () => {
              const marker = char.repeat(3)
              const text = `${SKILLS}\n${marker}text\n${marker}${suffix}\n\nStill part of the fenced example\n${marker}\n\nPlease fix my login bug`
              assert.equal(typedTextOf(text), 'Please fix my login bug')
            })
          }
        }

        it('ends a multiline comment at its first close without reopening on the same line', () => {
          const prefix = '   <!--\nComment text\n--> <!--'
          assert.equal(typedTextOf(`${prefix}\n${SKILLS}\n\nPlease fix my login bug`),
            `${prefix.trimStart()}\nPlease fix my login bug`)
        })

        for (const [name, shape] of [
          // A Unicode line separator defeats dot-based regex matching; the
          // backtick in the info string also makes this an invalid opener.
          ['fence opener', (n) => '`'.repeat(n) + ' info` \u2028trailing text'],
          ['comment detection', (n) => '<!-'.repeat(Math.ceil(n / 3))],
        ]) {
          it(`keeps ${name} linear on adversarial lines up to 1 MB`, () => {
            const best = (n) => {
              const line = shape(n)
              const input = `${line}\n\n${SKILLS}`
              let min = Infinity
              for (let r = 0; r < 9; r++) {
                const t0 = performance.now()
                const output = dropInjectedSection(input)
                min = Math.min(min, performance.now() - t0)
                assert.ok(output === line.trim(), 'the real listing must be removed')
              }
              return min
            }
            const small = best(16 * 1024)
            const large = best(64 * 1024)
            // Check the ratio before the 1 MB case so a quadratic regression
            // fails promptly. The floor and best of 9 allow scheduler noise.
            assert.ok(large / Math.max(small, 2) < 12, `16KB ${small}ms vs 64KB ${large}ms`)
            const big = best(1024 * 1024)
            assert.ok(big < 10000, `1 MB input took ${big}ms`)
          })
        }

        for (const lead of ['`login` needs fixing', '[Login](./login.md) needs fixing']) {
          it(`pins the fail-safe false-drop of typed text starting with ${lead[0]}`, () => {
            assert.equal(typedTextOf(`${SKILLS}\n\n${lead}`), null)
          })
        }

        it('pins the ambiguous plain paragraph: it has the same shape as typed words', () => {
          // Without a boundary from the producer, skipping this paragraph would
          // also skip the person's sentence in the existing mixed-turn cases.
          assert.equal(promptPreview(user(`${SKILLS}\n\nApply this skill carefully.`)), 'Apply this skill carefully.')
        })

        for (const [name, ending] of [['LF', '\n'], ['CRLF', '\r\n'], ['CR', '\r']]) {
          it(`finds a listing after typed words with ${name} line endings`, () => {
            const text = `Please review the parser\n\n${SKILLS}`.replace(/\n/g, ending)
            assert.equal(promptPreview(user(text)), 'Please review the parser')
          })
          it(`skips a leading listing with ${name} line endings`, () => {
            assert.equal(promptPreview(user(SKILLS.replace(/\n/g, ending))), null)
            const text = `${SKILLS}\n\nPlease fix my login bug`.replace(/\n/g, ending)
            assert.equal(promptPreview(user(text)), 'Please fix my login bug')
          })
        }

        it('removes a later listing while keeping typed text on both sides', () => {
          assert.equal(promptPreview(user(`Please review the parser\n\n${SKILLS}\n\nFocus on error handling`)),
            'Please review the parser\n\nFocus on error handling')
        })

        it('keeps a mid-turn heading without the machine-written preamble', () => {
          const text = 'Review this:\n# User skills\nMy own proposal'
          assert.equal(promptPreview(user(text)), text)
        })

        for (const token of ['<pasted_content>', '<pasted_content id="1">', '</pasted_content>']) {
          it(`removes a stray ${token} without a closed pair`, () => {
            assert.equal(promptPreview(user(token)), null)
            assert.equal(promptPreview(user(`Please review ${token} the parser`)), 'Please review the parser')
          })
        }
      })

      it('a stray closing tag next to a real pair never reaches the title', () => {
        const out = promptPreview(user('<pasted_content>a</pasted_content></pasted_content>b'))
        assert.ok(!out.includes('pasted_content'), out)
        assert.equal(out, 'b a')
      })

      it('unmatched tag tokens do not count toward the outside-text length', () => {
        // Outside text is 'explain tag and' once the unmatched opener is cut (15 chars): wins alone.
        assert.equal(promptPreview(user('explain <pasted_content> tag and <pasted_content>X</pasted_content>')), 'explain tag and')
        // 'ab <pasted_content id="1">' is 2 letters once the token is cut: joined with the paste.
        assert.equal(promptPreview(user('ab </pasted_content> <pasted_content>PASTE</pasted_content>')), 'ab PASTE')
      })

      it('counts the outside-text threshold in code points, not UTF-16 units', () => {
        // 6 astral letters = 12 UTF-16 units but 6 code points: still short, so joined.
        const astral = '\u{1D4D0}'.repeat(6)
        assert.equal(astral.length, 12)
        assert.equal(promptPreview(user(`${astral} <pasted_content>PASTE</pasted_content>`)), `${astral} PASTE`)
        // 12 astral letters is long enough on its own.
        const long = '\u{1D4D0}'.repeat(12)
        assert.equal(promptPreview(user(`${long} <pasted_content>PASTE</pasted_content>`)), long)
      })

      it('also unwraps text-block arrays', () => {
        assert.equal(promptPreview(user([{ type: 'text', text: '<pasted_content id="1">from a block</pasted_content>' }])), 'from a block')
      })

      it('cuts to 200 characters AFTER cleaning, so a tag at the cut cannot leak half-open', () => {
        const typed = 'w'.repeat(195)
        const out = promptPreview(user(`${typed} <pasted_content id="2ab6">${'p'.repeat(300)}</pasted_content>`))
        assert.equal(out, typed)
        const only = promptPreview(user(`<pasted_content id="2ab6">${'p'.repeat(300)}</pasted_content>`))
        assert.equal(only, 'p'.repeat(200))
        assert.ok(!only.includes('<'))
      })

      it('is linear on adversarial input: 4x the size costs about 4x, not 16x', () => {
        const shapes = [
          (n) => '<pasted_content '.repeat(n),
          (n) => '<pasted_content>'.repeat(n),
          (n) => '</pasted_content>'.repeat(n),
          (n) => '<pasted_content id="' + 'a'.repeat(n * 16),
          (n) => '<system-reminder '.repeat(n),
          (n) => '<system-reminder>'.repeat(n),
          (n) => '<system-reminder '.repeat(n) + '>',
          (n) => '<pasted_content a="<'.repeat(n),
        ]
        const best = (input) => {
          let min = Infinity
          for (let r = 0; r < 9; r++) {
            const t0 = performance.now()
            promptPreview(user(input))
            min = Math.min(min, performance.now() - t0)
          }
          return min
        }
        // 16 KB vs 64 KB (the scan cap for injected blocks): linear is 4x, quadratic 16x.
        for (const shape of shapes) {
          const small = best(shape(1024))
          const large = best(shape(4096))
          const big = best(shape(65536))
          assert.ok(big < 10000, `1 MB input took ${big}ms`)
          // Best of 9 and a 2 ms floor keep scheduler noise on a sub-millisecond run
          // from dominating the ratio on a loaded runner; a quadratic scan of the
          // 64 KB cap costs tens to hundreds of ms, far over 12x of the floor.
          assert.ok(large / Math.max(small, 2) < 12, `${shape(1).slice(0, 20)}: 16KB ${small}ms vs 64KB ${large}ms`)
        }
      })

      it('stripInjectedBlocks is linear: 8x the size costs about 8x, not ~57x', () => {
        const shapes = [
          (n) => '<system-reminder '.repeat(n),
          (n) => '<system-reminder>'.repeat(n),
          (n) => '<system-reminder '.repeat(n) + '>',
        ]
        const best = (input) => {
          let min = Infinity
          for (let r = 0; r < 9; r++) {
            const t0 = performance.now()
            stripInjectedBlocks(input)
            min = Math.min(min, performance.now() - t0)
          }
          return min
        }
        // 8 KB vs 64 KB (the scan cap): linear is 8x, the old quadratic scan ~57x.
        for (const shape of shapes) {
          const small = best(shape(Math.ceil((8 * 1024) / shape(1).length)))
          const large = best(shape(Math.ceil((64 * 1024) / shape(1).length)))
          assert.ok(large < 10000, `64 KB input took ${large}ms`)
          assert.ok(large / Math.max(small, 1) < 24, `${shape(1).slice(0, 20)}: 8KB ${small}ms vs 64KB ${large}ms`)
        }
      })

      for (const [name, input] of [
        ['missing >', '<system-reminder '.repeat(3800)],
        ['missing closing tag', '<system-reminder>'.repeat(3800)],
        // Keep the final > inside the 64 KB cap, so this exercises both caches.
        ['shared >', '<system-reminder '.repeat(3800) + '>'],
      ]) {
        it(`bounds searched characters for repeated reminders with ${name} (#9962)`, () => {
          const original = String.prototype.indexOf
          let searched = 0
          let output
          try {
            String.prototype.indexOf = function (needle, from = 0) {
              const result = original.call(this, needle, from)
              searched += (result < 0 ? this.length : result + needle.length) - from
              return result
            }
            output = stripInjectedBlocks(input)
          } finally {
            String.prototype.indexOf = original
          }
          assert.ok(output === input.slice(0, 64 * 1024).trim(), 'unclosed input is preserved up to the scan cap')
          // Count search spans rather than milliseconds: even the formerly thin
          // timing case must fail if each opener rescans the remaining suffix.
          assert.ok(searched <= input.length * 4, `searched ${searched} characters for ${input.length} input characters`)
        })
      }
    })
  })
})
