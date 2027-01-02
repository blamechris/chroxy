import { it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

it('the Watch guide and protocol comment describe the grant implementation', () => {
  const read = path => readFileSync(new URL(path, import.meta.url), 'utf8')
  const contract = read('../../../docs/security/agent-principals.md')
  const guide = read('../../../docs/guides/agent-read-only-access.md')
  const protocol = read('../src/ws-server.js')
  assert.ok(contract.includes('5. Record the success outcome, reply with the token-file path, granted folders and'), 'creation order records outcome before reply')
  assert.ok(contract.includes('Publish with an exclusive hard link'), 'publication is exclusive')
  assert.ok(guide.includes('only what was recorded after it\nwas created, or after agents were last turned back on'), 'guide states the observation window')
  const comment = protocol.split('\n').find(line => line.includes("{ type: 'principal_admin_result'"))
  for (const code of ['FOLDER_CHANGED', 'SESSION_NOT_FOUND', 'AUTH_DISABLED', 'STORE_WRITE_FAILED', 'PERSIST_UNCONFIRMED']) assert.ok(comment.includes(code), `protocol comment includes ${code}`)
  assert.equal(comment.includes('PRINCIPALS_NOT_ENABLED'), false)
})
