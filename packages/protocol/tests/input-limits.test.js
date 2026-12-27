import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { SESSION_NAME_MAX_LENGTH, FOLDER_PATH_MAX_LENGTH, isFolderPathWithinLimit } from '../src/index.ts'
import {
  CreateSessionSchema,
  RenameSessionSchema,
  ListDirectorySchema,
  CheckGitRepoSchema,
  SessionPresetGetSchema,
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
    ]
    for (const parse of forms) {
      assert.equal(parse(pathAt(FOLDER_PATH_MAX_LENGTH)).success, true)
      assert.equal(parse(pathAt(FOLDER_PATH_MAX_LENGTH + 1)).success, false)
    }
  })
})
