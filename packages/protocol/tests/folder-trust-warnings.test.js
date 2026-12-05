import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  FOLDER_TRUST_BLOCKING_WARNING,
  FOLDER_TRUST_WARNING_PREFIX,
  folderTrustMoreProblemsWarning,
} from '../src/folder-trust-warnings.ts'
import * as barrel from '../src/index.ts'

/**
 * #9516: the shared folder-trust warning wording. The daemon builds its strings from these
 * constants and store-core matches them, so the literals below pin what the daemon has always
 * emitted: moving the text into one module must not change a byte of it.
 */
describe('folder-trust warning wording (#9516)', () => {
  it('keeps the exact prefixes the daemon has always written', () => {
    assert.deepEqual({ ...FOLDER_TRUST_WARNING_PREFIX }, {
      cannotReview: 'Cannot review this folder',
      tooLarge: 'This folder is too large to review',
      couldNotReview: 'This folder could not be reviewed',
      notTrusted: 'This folder is not trusted',
    })
    assert.equal(folderTrustMoreProblemsWarning(3), '3 more problems not shown')
  })

  it('matches exactly the pattern store-core shipped before the move', () => {
    assert.equal(
      FOLDER_TRUST_BLOCKING_WARNING.source,
      /^(Cannot review this folder\b|This folder is too large to review\b|This folder could not be reviewed\b|This folder is not trusted\b|\d+ more problems not shown$)/.source,
    )
    assert.equal(FOLDER_TRUST_BLOCKING_WARNING.flags, '')
  })

  it('matches every warning built from the module and no ordinary note', () => {
    for (const p of Object.values(FOLDER_TRUST_WARNING_PREFIX)) {
      assert.ok(FOLDER_TRUST_BLOCKING_WARNING.test(p), p)
      assert.ok(FOLDER_TRUST_BLOCKING_WARNING.test(`${p}: /p/x: detail`), p)
    }
    assert.ok(FOLDER_TRUST_BLOCKING_WARNING.test(folderTrustMoreProblemsWarning(12)))
    for (const note of ['/p/.mcp.json: not valid JSON', '10 more MCP servers not shown', 'This folder is not trustedX', '3 more problems not shown.']) {
      assert.equal(FOLDER_TRUST_BLOCKING_WARNING.test(note), false, note)
    }
  })

  it('is exported from the package entry', () => {
    assert.equal(barrel.FOLDER_TRUST_BLOCKING_WARNING, FOLDER_TRUST_BLOCKING_WARNING)
    assert.equal(barrel.folderTrustMoreProblemsWarning, folderTrustMoreProblemsWarning)
  })
})
