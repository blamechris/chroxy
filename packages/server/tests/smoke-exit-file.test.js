import { it } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { exitPrompt } from './helpers/smoke-scripted-turns.mjs'

for (const kind of ['plain', 'space', 'Windows drive']) {
  it(`round-trips the exit-file path through the smoke prompt and agent: ${kind}`, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'chroxy-exit-file-'))
    // On POSIX the Windows path is a filename relative to the child's cwd. This
    // exercises the drive colon and backslashes without requiring a Windows host.
    const windowsFile = process.platform === 'win32' ? join(dir, 'Smoke Dir', 'exit-now') : 'C:\\Smoke Dir\\exit-now'
    const file = kind === 'Windows drive' ? windowsFile : join(dir, kind === 'space' ? 'exit now' : 'exit-now')
    const child = spawn(process.execPath, [fileURLToPath(new URL('./fixtures/fake-acp-agent.js', import.meta.url))], {
      cwd: dir, stdio: ['pipe', 'pipe', 'pipe'],
    })
    const closed = once(child, 'close')
    const lines = createInterface({ input: child.stdout })
    t.after(async () => {
      child.kill('SIGKILL')
      await closed
      lines.close()
      rmSync(dir, { recursive: true, force: true })
    })
    const firstLine = once(lines, 'line', { signal: AbortSignal.timeout(3000) })
    child.stdin.write(JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'session/prompt',
      params: { sessionId: 's', prompt: [{ type: 'text', text: `${exitPrompt(file)}:7` }] },
    }) + '\n')
    const [line] = await firstLine
    assert.equal(JSON.parse(line).params.update.content.text, 'Partial answer')
    assert.equal(child.exitCode, null, 'agent must wait for the exit file')
    const target = resolve(dir, file)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, 'exit')
    const exited = await Promise.race([
      closed,
      new Promise(resolve => {
        const timer = setTimeout(() => resolve(null), 3000)
        closed.then(() => clearTimeout(timer))
      }),
    ])
    assert.ok(exited, 'agent did not observe the complete exit-file path within 3 seconds')
    assert.deepEqual(exited, [7, null], 'agent must use the requested exit code, not the safety timer')
  })
}
