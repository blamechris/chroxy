/**
 * #9519 — a `node:module` `registerHooks` resolve hook that makes `zod` and the ROOT
 * `@chroxy/protocol` specifier (whose index loads Zod and every schema) fail to resolve,
 * while every `@chroxy/protocol/<subpath>` still resolves. Loaded via `--import` ahead of
 * the folder-trust scan worker's module graph (folder-trust-zod-free.test.js), so a Zod
 * edge anywhere in that graph throws a message naming the rejected specifier.
 */
import { registerHooks } from 'node:module'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'zod' || specifier.startsWith('zod/') || specifier === '@chroxy/protocol') {
      throw new Error(`ZOD_GRAPH_REJECTED: '${specifier}' is not allowed in the folder-trust scan worker's import graph`)
    }
    return nextResolve(specifier, context)
  },
})
