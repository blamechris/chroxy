import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { scanConversations, clearScanCache, groupConversationsByRepo } from '../src/conversation-scanner.js'

const NOISE_STRINGS = [
  '<task-notification>background task finished</task-notification>',
  '<ci-monitor-event name="x">green</ci-monitor-event>',
  '<system-reminder>be brief</system-reminder>',
  '<command-name>/clear</command-name>',
  '<command-message>clear</command-message>',
  '<command-args>now</command-args>',
  '<local-command-stdout>ok</local-command-stdout>',
  '<local-command-stderr>oops</local-command-stderr>',
  '<local-command-caveat>caveat</local-command-caveat>',
  '<bash-input>ls</bash-input>',
  '<bash-stdout>out</bash-stdout>',
  '<bash-stderr>err</bash-stderr>',
]

describe('scanConversations', () => {
  let tempDir

  function makeProject(encodedName, files) {
    const projectDir = join(tempDir, encodedName)
    mkdirSync(projectDir, { recursive: true })
    for (const [filename, content] of Object.entries(files)) {
      writeFileSync(join(projectDir, filename), content)
    }
    return projectDir
  }

  function jsonlLines(...entries) {
    return entries.map((e) => JSON.stringify(e)).join('\n')
  }

  function userEntry(text, opts = {}) {
    return {
      type: 'user',
      uuid: opts.uuid || 'u1',
      cwd: opts.cwd || '/tmp/project',
      timestamp: opts.timestamp || '2026-02-25T10:00:00.000Z',
      message: { content: [{ type: 'text', text }] },
    }
  }

  function assistantEntry(text, opts = {}) {
    return {
      type: 'assistant',
      uuid: opts.uuid || 'a1',
      timestamp: opts.timestamp || '2026-02-25T10:01:00.000Z',
      message: { content: [{ type: 'text', text }] },
    }
  }

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'chroxy-scanner-test-'))
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true })
    clearScanCache()
  })

  it('returns empty array when projects directory does not exist', async () => {
    const result = await scanConversations({ projectsDir: '/nonexistent/path' })
    assert.deepEqual(result, [])
  })

  it('returns empty array when projects directory is empty', async () => {
    const result = await scanConversations({ projectsDir: tempDir })
    assert.deepEqual(result, [])
  })

  it('scans a single conversation file', async () => {
    makeProject('test-project', {
      'abc-123.jsonl': jsonlLines(
        userEntry('Hello Claude'),
        assistantEntry('Hi there!'),
      ),
    })

    const result = await scanConversations({ projectsDir: tempDir })
    assert.equal(result.length, 1)
    assert.equal(result[0].conversationId, 'abc-123')
    assert.equal(result[0].preview, 'Hello Claude')
    assert.equal(result[0].cwd, '/tmp/project')
    assert.equal(typeof result[0].modifiedAt, 'string')
    assert.equal(typeof result[0].sizeBytes, 'number')
    assert.ok(result[0].sizeBytes > 0)
  })

  it('scans multiple conversations across projects', async () => {
    makeProject('project-a', {
      'conv-1.jsonl': jsonlLines(userEntry('First question', { cwd: '/tmp/a' })),
      'conv-2.jsonl': jsonlLines(userEntry('Second question', { cwd: '/tmp/a' })),
    })
    makeProject('project-b', {
      'conv-3.jsonl': jsonlLines(userEntry('Third question', { cwd: '/tmp/b' })),
    })

    const result = await scanConversations({ projectsDir: tempDir })
    assert.equal(result.length, 3)
  })

  it('extracts preview from first user message', async () => {
    makeProject('test-project', {
      'conv.jsonl': jsonlLines(
        { type: 'file-history-snapshot', snapshot: {} },
        userEntry('This is the actual first message'),
        assistantEntry('Response here'),
      ),
    })

    const result = await scanConversations({ projectsDir: tempDir })
    assert.equal(result[0].preview, 'This is the actual first message')
  })

  it('previews the typed text of a turn that opens with an injected <system-reminder> block (#9546)', async () => {
    makeProject('test-project', {
      'conv.jsonl': jsonlLines(
        userEntry('<system-reminder>be brief</system-reminder>\nFix the login bug'),
        assistantEntry('ok'),
      ),
    })
    const result = await scanConversations({ projectsDir: tempDir })
    assert.equal(result[0].preview, 'Fix the login bug')
  })

  it('previews what the person typed, not a <pasted_content> wrapper or an injected skills listing (#9923)', async () => {
    makeProject('paste-only', {
      'a.jsonl': jsonlLines(userEntry('<pasted_content id="2ab6"> Review the diff below</pasted_content>'), assistantEntry('ok')),
    })
    makeProject('paste-around', {
      'b.jsonl': jsonlLines(userEntry('Why does this fail? <pasted_content id="0e1a">Error: boom</pasted_content>'), assistantEntry('ok')),
    })
    makeProject('skills-first', {
      'c.jsonl': jsonlLines(
        userEntry('# User skills\nThe following skills are available:\n- a: does a'),
        userEntry('Plan the migration'),
        assistantEntry('ok'),
      ),
    })
    const result = await scanConversations({ projectsDir: tempDir })
    const byProject = Object.fromEntries(result.map((r) => [r.project, r.preview]))
    const previews = result.map((r) => r.preview).sort()
    assert.deepEqual(previews, ['Plan the migration', 'Review the diff below', 'Why does this fail?'])
    assert.ok(!previews.some((p) => p.includes('pasted_content')), JSON.stringify(byProject))
  })

  it('falls through to the next turn when the first is only injected blocks (#9546)', async () => {
    makeProject('test-project', {
      'conv.jsonl': jsonlLines(
        userEntry('<system-reminder>a</system-reminder>\n<system-reminder>b</system-reminder>'),
        { type: 'user', uuid: 'u-arr', cwd: '/tmp/project', message: { content: [{ type: 'text', text: '<system-reminder>c</system-reminder>' }] } },
        userEntry('The real first prompt'),
      ),
    })
    const result = await scanConversations({ projectsDir: tempDir })
    assert.equal(result[0].preview, 'The real first prompt')
  })

  it('skips tool_result user entries for preview', async () => {
    makeProject('test-project', {
      'conv.jsonl': jsonlLines(
        {
          type: 'user',
          uuid: 'u-tool',
          cwd: '/tmp/project',
          message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'result' }] },
        },
        userEntry('Real user message'),
      ),
    })

    const result = await scanConversations({ projectsDir: tempDir })
    assert.equal(result[0].preview, 'Real user message')
  })

  it('truncates preview to 200 characters', async () => {
    const longMessage = 'A'.repeat(300)
    makeProject('test-project', {
      'conv.jsonl': jsonlLines(userEntry(longMessage)),
    })

    const result = await scanConversations({ projectsDir: tempDir })
    assert.equal(result[0].preview.length, 200)
  })

  it('extracts CWD from JSONL entries', async () => {
    makeProject('test-project', {
      'conv.jsonl': jsonlLines(
        userEntry('Hello', { cwd: '/Users/test/my-project' }),
      ),
    })

    const result = await scanConversations({ projectsDir: tempDir })
    assert.equal(result[0].cwd, '/Users/test/my-project')
    assert.equal(result[0].project, '/Users/test/my-project')
    assert.equal(result[0].projectName, 'my-project')
  })

  it('sorts by most recently modified first', async () => {
    const projectDir = join(tempDir, 'test-project')
    mkdirSync(projectDir, { recursive: true })

    writeFileSync(
      join(projectDir, 'old.jsonl'),
      jsonlLines(userEntry('Old conversation')),
    )

    // Touch the old file to set an older mtime
    const { utimesSync } = await import('fs')
    const pastDate = new Date('2020-01-01')
    utimesSync(join(projectDir, 'old.jsonl'), pastDate, pastDate)

    writeFileSync(
      join(projectDir, 'new.jsonl'),
      jsonlLines(userEntry('New conversation')),
    )

    const result = await scanConversations({ projectsDir: tempDir })
    assert.equal(result.length, 2)
    assert.equal(result[0].conversationId, 'new')
    assert.equal(result[1].conversationId, 'old')
  })

  it('skips files smaller than 100 bytes', async () => {
    makeProject('test-project', {
      'tiny.jsonl': '{}',
      'normal.jsonl': jsonlLines(userEntry('Normal conversation')),
    })

    const result = await scanConversations({ projectsDir: tempDir })
    assert.equal(result.length, 1)
    assert.equal(result[0].conversationId, 'normal')
  })

  it('skips non-jsonl files', async () => {
    makeProject('test-project', {
      'conv.jsonl': jsonlLines(userEntry('Valid')),
      'notes.txt': 'not a conversation',
      'data.json': '{"foo": "bar"}',
    })

    const result = await scanConversations({ projectsDir: tempDir })
    assert.equal(result.length, 1)
  })

  it('skips non-directory entries in projects dir', async () => {
    // Create a file (not a directory) in the projects dir
    writeFileSync(join(tempDir, 'stray-file.txt'), 'not a project')
    makeProject('test-project', {
      'conv.jsonl': jsonlLines(userEntry('Valid')),
    })

    const result = await scanConversations({ projectsDir: tempDir })
    assert.equal(result.length, 1)
  })

  it('handles malformed JSONL lines gracefully', async () => {
    makeProject('test-project', {
      'conv.jsonl': [
        'NOT VALID JSON',
        JSON.stringify(userEntry('Valid message')),
        '{truncated json...',
      ].join('\n'),
    })

    const result = await scanConversations({ projectsDir: tempDir })
    assert.equal(result.length, 1)
    assert.equal(result[0].preview, 'Valid message')
  })

  it('returns null preview when no user message exists', async () => {
    makeProject('test-project', {
      'conv.jsonl': jsonlLines(
        { type: 'file-history-snapshot', snapshot: {} },
        assistantEntry('Only assistant messages here'),
        // Pad to meet minimum file size
        assistantEntry('More text to increase file size beyond 100 bytes threshold'),
      ),
    })

    const result = await scanConversations({ projectsDir: tempDir })
    assert.equal(result.length, 1)
    assert.equal(result[0].preview, null)
  })

  it('handles string message content (older format)', async () => {
    makeProject('test-project', {
      'conv.jsonl': jsonlLines(
        {
          type: 'user',
          uuid: 'u1',
          cwd: '/tmp/project',
          message: { content: 'Plain string message' },
        },
        assistantEntry('Padding to ensure file exceeds 100 bytes minimum threshold for scanner'),
      ),
    })

    const result = await scanConversations({ projectsDir: tempDir })
    assert.equal(result[0].preview, 'Plain string message')
  })

  it('handles multi-byte UTF-8 characters near the 32KB read boundary', async () => {
    // Build a JSONL file where multi-byte characters straddle the 32KB boundary.
    // The user message (preview source) is early in the file, padding fills to 32KB+.
    const userLine = JSON.stringify(userEntry('Preview with emoji 🎉'))
    // Pad with assistant entries containing multi-byte characters (3-byte CJK chars)
    const paddingLines = []
    let totalBytes = Buffer.byteLength(userLine, 'utf-8') + 1 // +1 for newline
    const target = 32 * 1024 + 512 // exceed 32KB to ensure boundary is crossed
    while (totalBytes < target) {
      // Use 3-byte CJK characters (日本語) to maximize chance of boundary split
      const line = JSON.stringify(assistantEntry('日本語テスト'.repeat(30)))
      paddingLines.push(line)
      totalBytes += Buffer.byteLength(line, 'utf-8') + 1
    }

    const content = [userLine, ...paddingLines].join('\n')
    makeProject('test-project', { 'conv.jsonl': content })

    const result = await scanConversations({ projectsDir: tempDir })
    assert.equal(result.length, 1)
    assert.equal(result[0].preview, 'Preview with emoji 🎉')

    // Verify that decoding the 32KB boundary chunk with TextDecoder (stream: true)
    // does not produce U+FFFD replacement characters
    const fileBuffer = Buffer.from(content, 'utf-8')
    const boundaryChunk = fileBuffer.subarray(0, 32 * 1024)
    const decoder = new TextDecoder('utf-8')
    const decoded = decoder.decode(boundaryChunk, { stream: true })
    assert.ok(!decoded.includes('\uFFFD'), 'Decoded boundary chunk should not contain replacement characters')
  })

  it('does not produce replacement characters when buffer splits multi-byte char', async () => {
    // Directly verify that TextDecoder with stream: true handles partial
    // multi-byte sequences at the 32KB boundary — the same approach used
    // in extractMetadata(). Construct a buffer where the 32KB boundary
    // splits a 4-byte emoji (🎉 = F0 9F 8E 89).
    const BOUNDARY = 32 * 1024
    const emoji = '🎉'
    const emojiBytes = Buffer.from(emoji, 'utf-8') // 4 bytes: F0 9F 8E 89

    // Build a buffer of exactly BOUNDARY bytes where the last bytes are
    // the first 2 bytes of the emoji (a partial multi-byte sequence)
    const filler = Buffer.alloc(BOUNDARY - 2, 0x61) // 'a' bytes
    const partialEmoji = emojiBytes.subarray(0, 2)   // F0 9F (incomplete)
    const testBuffer = Buffer.concat([filler, partialEmoji])

    // Without stream: true, Buffer.toString produces U+FFFD
    const naiveResult = testBuffer.toString('utf-8')
    assert.ok(naiveResult.includes('\uFFFD'), 'Buffer.toString should produce replacement char')

    // With TextDecoder stream: true, incomplete bytes are buffered (not emitted)
    const decoder = new TextDecoder('utf-8', { fatal: false })
    const streamResult = decoder.decode(testBuffer, { stream: true })
    assert.ok(!streamResult.includes('\uFFFD'), 'TextDecoder stream should not produce replacement char')

    // Also verify via scanConversations with a real JSONL file
    const userLine = JSON.stringify(userEntry('Hello'))
    const padding = 'a'.repeat(BOUNDARY - Buffer.byteLength(userLine, 'utf-8') - 5)
    const content = userLine + '\n' + padding + emoji.repeat(10)
    makeProject('test-project', { 'conv.jsonl': content })

    const result = await scanConversations({ projectsDir: tempDir })
    assert.equal(result.length, 1)
    assert.equal(result[0].preview, 'Hello')
  })

  it('uses encoded directory name as projectName when CWD not available', async () => {
    makeProject('unknown-project', {
      'conv.jsonl': jsonlLines({
        type: 'assistant',
        uuid: 'a1',
        message: { content: [{ type: 'text', text: 'No CWD here' }] },
      }, {
        // Pad to meet minimum size
        type: 'assistant',
        uuid: 'a2',
        message: { content: [{ type: 'text', text: 'More padding text to reach 100 bytes' }] },
      }),
    })

    const result = await scanConversations({ projectsDir: tempDir })
    assert.equal(result.length, 1)
    assert.equal(result[0].cwd, null)
    assert.equal(result[0].projectName, 'unknown-project')
  })

  it('respects maxResults parameter', async () => {
    makeProject('test-project', {
      'conv-1.jsonl': jsonlLines(userEntry('First', { cwd: '/tmp/a' })),
      'conv-2.jsonl': jsonlLines(userEntry('Second', { cwd: '/tmp/a' })),
      'conv-3.jsonl': jsonlLines(userEntry('Third', { cwd: '/tmp/a' })),
    })

    const result = await scanConversations({ projectsDir: tempDir, maxResults: 2 })
    assert.equal(result.length, 2)
  })

  it('returns cached results on rapid successive calls', async () => {
    makeProject('test-project', {
      'conv.jsonl': jsonlLines(userEntry('Cached test')),
    })

    const result1 = await scanConversations({ projectsDir: tempDir })
    assert.equal(result1.length, 1)

    // Delete the project directory — if cached, second call still returns data
    rmSync(join(tempDir, 'test-project'), { recursive: true, force: true })

    const result2 = await scanConversations({ projectsDir: tempDir })
    assert.equal(result2.length, 1, 'Second call should return cached results')
    assert.deepEqual(result2, result1)
  })

  it('cache handles different maxResults values across calls', async () => {
    const files = {}
    for (let i = 0; i < 10; i++) {
      files[`conv-${i}.jsonl`] = jsonlLines(
        userEntry(`Conversation ${i}`, { cwd: '/tmp/cache-max-results' }),
      )
    }

    makeProject('test-project', files)

    const limitedResults = await scanConversations({
      projectsDir: tempDir,
      maxResults: 5,
    })
    assert.equal(
      limitedResults.length,
      5,
      'First call should respect maxResults and return 5 results',
    )

    const allResults = await scanConversations({ projectsDir: tempDir })
    assert.equal(
      allResults.length,
      10,
      'Second call without maxResults should return all results, not the cached limited subset',
    )
  })

  it('clearScanCache forces fresh scan', async () => {
    makeProject('test-project', {
      'conv.jsonl': jsonlLines(userEntry('Before clear')),
    })

    await scanConversations({ projectsDir: tempDir })

    // Delete project, clear cache, re-scan
    rmSync(join(tempDir, 'test-project'), { recursive: true, force: true })
    clearScanCache()

    const result = await scanConversations({ projectsDir: tempDir })
    assert.equal(result.length, 0, 'After cache clear, should re-scan and find nothing')
  })

  it('processes many files across projects efficiently', async () => {
    // Create 5 projects with 4 files each = 20 files (tests parallel processing)
    for (let p = 0; p < 5; p++) {
      const files = {}
      for (let f = 0; f < 4; f++) {
        files[`conv-${f}.jsonl`] = jsonlLines(
          userEntry(`Project ${p} conv ${f}`, { cwd: `/tmp/p${p}` }),
        )
      }
      makeProject(`project-${p}`, files)
    }

    const result = await scanConversations({ projectsDir: tempDir })
    assert.equal(result.length, 20)
  })

  describe('first-prompt preview ignores strings no person typed (#9363)', () => {
    function strUser(content, extra = {}) {
      return { type: 'user', cwd: '/tmp/project', timestamp: '2026-02-25T10:00:00.000Z', message: { content }, ...extra }
    }

    async function previewOf(...entries) {
      makeProject('noise-project', { 'c.jsonl': jsonlLines(...entries) })
      const result = await scanConversations({ projectsDir: tempDir })
      return result[0].preview
    }

    for (const noise of NOISE_STRINGS) {
      it(`hides ${noise.slice(0, 22)} and previews the next real prompt`, async () => {
        assert.equal(await previewOf(strUser(noise), strUser('fix the login bug')), 'fix the login bug')
      })
    }

    for (const flag of ['isMeta', 'isCompactSummary', 'isSidechain']) {
      it(`hides a string entry flagged ${flag}`, async () => {
        assert.equal(
          await previewOf(strUser('plain looking text', { [flag]: true }), strUser('the real prompt')),
          'the real prompt',
        )
      })
    }

    it('hides an empty string entry', async () => {
      assert.equal(await previewOf(strUser('   '), strUser('the real prompt')), 'the real prompt')
    })

    it('previews a string prompt that only mentions a tag mid-text', async () => {
      const text = 'why does <system-reminder> show up in my output?'
      assert.equal(await previewOf(strUser(text)), text)
    })

    it('hides an array entry that is only an injected wrapper block and previews the next real prompt (#9546)', async () => {
      const text = '<system-reminder>injected in a block</system-reminder>'
      assert.equal(await previewOf(userEntry(text), userEntry('the real prompt')), 'the real prompt')
    })
  })
})

describe('groupConversationsByRepo', () => {
  it('returns empty array for empty input', () => {
    assert.deepEqual(groupConversationsByRepo([]), [])
  })

  it('returns empty array when all conversations have null project', () => {
    const conversations = [
      { project: null, projectName: 'unknown', modifiedAtMs: 1000 },
    ]
    assert.deepEqual(groupConversationsByRepo(conversations), [])
  })

  it('groups conversations by project path', () => {
    const conversations = [
      { project: '/home/user/repo-a', projectName: 'repo-a', modifiedAtMs: 3000 },
      { project: '/home/user/repo-a', projectName: 'repo-a', modifiedAtMs: 1000 },
      { project: '/home/user/repo-b', projectName: 'repo-b', modifiedAtMs: 2000 },
    ]
    const result = groupConversationsByRepo(conversations)
    assert.equal(result.length, 2)
    assert.equal(result[0].path, '/home/user/repo-a')
    assert.equal(result[0].lastActivityAt, 3000)
    assert.equal(result[1].path, '/home/user/repo-b')
    assert.equal(result[1].lastActivityAt, 2000)
  })

  it('sorts by most recent activity first', () => {
    const conversations = [
      { project: '/old', projectName: 'old', modifiedAtMs: 1000 },
      { project: '/new', projectName: 'new', modifiedAtMs: 5000 },
      { project: '/mid', projectName: 'mid', modifiedAtMs: 3000 },
    ]
    const result = groupConversationsByRepo(conversations)
    assert.equal(result[0].path, '/new')
    assert.equal(result[1].path, '/mid')
    assert.equal(result[2].path, '/old')
  })

  it('uses most recent modifiedAtMs for each repo', () => {
    const conversations = [
      { project: '/repo', projectName: 'repo', modifiedAtMs: 100 },
      { project: '/repo', projectName: 'repo', modifiedAtMs: 500 },
      { project: '/repo', projectName: 'repo', modifiedAtMs: 300 },
    ]
    const result = groupConversationsByRepo(conversations)
    assert.equal(result.length, 1)
    assert.equal(result[0].lastActivityAt, 500)
  })

  it('skips null projects but includes valid ones', () => {
    const conversations = [
      { project: null, projectName: 'unknown', modifiedAtMs: 9000 },
      { project: '/valid', projectName: 'valid', modifiedAtMs: 1000 },
    ]
    const result = groupConversationsByRepo(conversations)
    assert.equal(result.length, 1)
    assert.equal(result[0].path, '/valid')
  })
})
