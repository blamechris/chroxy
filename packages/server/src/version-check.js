/**
 * Node.js version gate.
 *
 * Imported as the first side-effect import in cli.js so it executes before
 * any other module initialisation. In ESM the module graph is resolved
 * top-down, so this body runs before Commander (or anything else) loads.
 */
import { satisfiesNodeRange, NODE_RANGE_TEXT } from './node-runtime-range.js'

if (!satisfiesNodeRange(process.versions.node)) {
  process.stderr.write(
    `Chroxy requires Node.js ${NODE_RANGE_TEXT}.\n` +
    `You are running Node.js ${process.versions.node}.\n` +
    `Install Node.js 22.13 or later in the 22 line, or 23.4 or later: https://nodejs.org/en/download/\n`
  )
  process.exit(1)
}
