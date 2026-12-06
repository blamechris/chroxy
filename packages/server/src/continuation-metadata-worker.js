// Isolated metadata only: no seed body reads. Parent owns deadline and concurrency.
import { statSync } from 'node:fs'

let input = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => { input += chunk })
process.stdin.on('end', () => {
  const results = {}
  for (const { id, seedPath, cwd } of JSON.parse(input)) {
    try {
      // BigInt stat: dev/ino are exact 64-bit IDs (a Number rounds them, #9351), and
      // the nanosecond times keep the sub-millisecond resolution the Number `mtimeMs`
      // fraction gave. The key is only compared in memory against another probe, never
      // persisted, so its shape changing is a one-time miss at most.
      const seed = statSync(seedPath, { bigint: true })
      results[id] = seed.isFile() && statSync(cwd).isDirectory()
        ? `${seed.dev}:${seed.ino}:${seed.size}:${seed.mtimeNs}:${seed.ctimeNs}` : null
    } catch { results[id] = null }
  }
  process.stdout.write(JSON.stringify(results))
})
