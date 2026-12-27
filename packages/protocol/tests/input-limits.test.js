import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { SESSION_NAME_MAX_LENGTH, FOLDER_PATH_MAX_LENGTH, isFolderPathWithinLimit } from '../src/index.ts'
import {
  CreateSessionSchema,
  RenameSessionSchema,
  ListDirectorySchema,
  CheckGitRepoSchema,
  SessionPresetGetSchema,
  SessionPresetSetSchema,
  SessionPresetApproveSchema,
  SessionPresetRevokeSchema,
  ResumeConversationSchema,
  RequestConversationTranscriptSchema,
  LaunchWebTaskSchema,
  CreateEnvironmentSchema,
  BrowseFilesSchema,
  ListSymbolsSchema,
  SearchContentSchema,
  AddRepoSchema,
  RemoveRepoSchema,
  IntegrationActionSchema,
  ScheduledTaskInputSchema,
} from '../src/schemas/client.ts'

/**
 * #9797 — the daemon's session-name and folder-path limits have ONE definition,
 * exported from the package. Clients apply the export to their inputs; these
 * tests pin the schemas to the same value, so the two cannot drift apart.
 */
describe('input limits (#9797)', () => {
  it('exports the daemon limits', () => {
    assert.equal(SESSION_NAME_MAX_LENGTH, 200)
    assert.equal(FOLDER_PATH_MAX_LENGTH, 4096)
  })

  it('isFolderPathWithinLimit is true up to the limit and false past it', () => {
    assert.equal(isFolderPathWithinLimit('a'.repeat(FOLDER_PATH_MAX_LENGTH)), true)
    assert.equal(isFolderPathWithinLimit('a'.repeat(FOLDER_PATH_MAX_LENGTH + 1)), false)
  })

  const nameAt = (n) => 'n'.repeat(n)
  const pathAt = (n) => '/' + 'p'.repeat(n - 1)

  it('every name field accepts exactly the exported limit and rejects one more', () => {
    const forms = [
      (name) => CreateSessionSchema.safeParse({ type: 'create_session', name }),
      (name) => RenameSessionSchema.safeParse({ type: 'rename_session', sessionId: 's', name }),
      (name) => ResumeConversationSchema.safeParse({ type: 'resume_conversation', conversationId: 'c', name }),
    ]
    for (const parse of forms) {
      assert.equal(parse(nameAt(SESSION_NAME_MAX_LENGTH)).success, true)
      assert.equal(parse(nameAt(SESSION_NAME_MAX_LENGTH + 1)).success, false)
    }
  })

  it('every folder field accepts exactly the exported limit and rejects one more', () => {
    const forms = [
      (p) => CreateSessionSchema.safeParse({ type: 'create_session', cwd: p }),
      (p) => ListDirectorySchema.safeParse({ type: 'list_directory', path: p }),
      (p) => CheckGitRepoSchema.safeParse({ type: 'check_git_repo', path: p }),
      (p) => SessionPresetGetSchema.safeParse({ type: 'session_preset_get', cwd: p }),
      (p) => SessionPresetSetSchema.safeParse({ type: 'session_preset_set', cwd: p, preset: {} }),
      (p) => SessionPresetApproveSchema.safeParse({ type: 'session_preset_approve', cwd: p }),
      (p) => SessionPresetRevokeSchema.safeParse({ type: 'session_preset_revoke', cwd: p }),
      (p) => ResumeConversationSchema.safeParse({ type: 'resume_conversation', conversationId: 'c', cwd: p }),
      (p) => RequestConversationTranscriptSchema.safeParse({ type: 'request_conversation_transcript', conversationId: '123e4567-e89b-12d3-a456-426614174000', cwd: p }),
      (p) => LaunchWebTaskSchema.safeParse({ type: 'launch_web_task', prompt: 'x', cwd: p }),
      (p) => CreateEnvironmentSchema.safeParse({ type: 'create_environment', name: 'e', cwd: p }),
      (p) => BrowseFilesSchema.safeParse({ type: 'browse_files', path: p }),
      (p) => ListSymbolsSchema.safeParse({ type: 'list_symbols', path: p }),
      (p) => SearchContentSchema.safeParse({ type: 'search_content', query: 'x', path: p }),
      (p) => AddRepoSchema.safeParse({ type: 'add_repo', path: p }),
      (p) => RemoveRepoSchema.safeParse({ type: 'remove_repo', path: p }),
      (p) => IntegrationActionSchema.safeParse({ type: 'integration_action', action: 'repo_memory_reindex', repoPath: p }),
      (p) => ScheduledTaskInputSchema.safeParse({ target: { cwd: p } }),
    ]
    for (const [i, parse] of forms.entries()) {
      assert.equal(parse(pathAt(FOLDER_PATH_MAX_LENGTH)).success, true, `form ${i} at the limit`)
      assert.equal(parse(pathAt(FOLDER_PATH_MAX_LENGTH + 1)).success, false, `form ${i} over the limit`)
    }
  })
})
