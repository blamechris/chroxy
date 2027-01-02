export const DAEMON_EXIT_LOCKED = 75
export const DAEMON_EXIT_UNSUPPORTED = 78
export const DAEMON_EXIT_LOCK_ERROR = 74
export const DAEMON_EXIT_LOCK_LOST = 70

export function formatStateLockRefusal(code, dir) {
  return {
    [DAEMON_EXIT_LOCKED]: `Another Chroxy server is already using this data folder (${dir}). Stop it, then start Chroxy again.`,
    [DAEMON_EXIT_UNSUPPORTED]: `Chroxy can't lock its data folder (${dir}) on this system, so it did not start. The server log has the reason.`,
    [DAEMON_EXIT_LOCK_ERROR]: `Chroxy couldn't open the lock file in ${dir}. Check the folder's permissions and free space.`,
  }[code]
}
