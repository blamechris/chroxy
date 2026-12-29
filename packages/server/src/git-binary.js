import { resolveBinary } from './utils/resolve-binary.js'

let gitBinary

/** Resolve once, when git is needed, including under launchd's minimal PATH. */
export function getGitBinary() {
  gitBinary ||= resolveBinary('git', [
    '/opt/homebrew/bin/git',
    '/usr/local/bin/git',
    '/usr/bin/git',
  ])
  return gitBinary
}
