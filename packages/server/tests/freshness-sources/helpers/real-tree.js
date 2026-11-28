/**
 * The real core and the real transcript sources, merged, as `loadTreeVariant`
 * returns for no edits. Kept out of the shared harness so the core's tests do
 * not load the transcript locator (and the daemon modules it imports) at top
 * level; only the transcript-source tests pay for it.
 */

import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { REAL, SRC } from '../../freshness-core/helpers/harness.js'

export const REAL_TREE = { ...REAL, ...(await import(pathToFileURL(path.join(SRC, 'freshness-sources/index.js')).href)) }
