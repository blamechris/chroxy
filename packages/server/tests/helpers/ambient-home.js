// Put the developer's ambient HOME / USERPROFILE back for the rest of THIS test
// process (#9922).
//
// `_setup.mjs` makes an isolated temp dir every test process's home, so a child
// that inherits `process.env` is isolated without the child_process / node-pty
// launcher sandboxes doing anything. The tests of those sandboxes call this
// first, so an inherited env carries the real home again and every case still
// proves the launcher redirect. Nothing else should call it: it undoes the
// isolation for the whole file. The in-process fs write sandbox still blocks
// writes into the real ~/.chroxy and ~/.claude.
import { AMBIENT_HOME_ENV } from '../_setup.mjs'

export function useAmbientHome() {
  for (const key of ['HOME', 'USERPROFILE']) {
    // Unset stays unset: assigning undefined to process.env stores 'undefined'.
    if (AMBIENT_HOME_ENV[key] === undefined) delete process.env[key]
    else process.env[key] = AMBIENT_HOME_ENV[key]
  }
}
