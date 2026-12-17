// The chroxy-owned daemon credential names and the helper that removes them
// from an environment object. This module has no imports, so any module can
// use it (including the ones that start a process while the module graph is
// loading) without joining another module's dependency graph.

export const CHROXY_SECRET_DENYLIST = [
  'API_TOKEN',
  'CHROXY_INGEST_SECRET',
]

// Upper-cases ASCII letters only; every other character is left as it is.
function asciiUpper(name) {
  return name.replace(/[a-z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 32))
}

/**
 * True when `name`, with ASCII letters upper-cased, equals a denylist name.
 * @param {string} name
 * @returns {boolean}
 */
export function isChroxySecretName(name) {
  return CHROXY_SECRET_DENYLIST.includes(asciiUpper(name))
}

/**
 * Remove every CHROXY_SECRET_DENYLIST name from an environment object, IN
 * PLACE. A key matches when the key, with ASCII letters upper-cased, equals a
 * denylist name: the names in any ASCII letter case, and nothing else. The
 * exact-case `delete` is kept as well, so a non-enumerable or proxy-backed
 * environment is still covered.
 *
 * @param {Record<string, string|undefined>} [env=process.env] - mutated in place
 * @returns {Record<string, string|undefined>} the same object, for chaining
 */
export function removeChroxySecretsFromEnv(env = process.env) {
  for (const key of Reflect.ownKeys(env)) {
    if (typeof key === 'string' && isChroxySecretName(key)) delete env[key]
  }
  for (const key of CHROXY_SECRET_DENYLIST) {
    delete env[key]
  }
  return env
}
