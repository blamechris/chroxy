/**
 * Input length limits the daemon enforces on client messages. Defined once here:
 * the client schemas use them, and the dashboard and mobile inputs apply them,
 * so a field cannot accept more than the daemon will take (#9797).
 */

/** Longest session name (`create_session` / `rename_session` `name`). */
export const SESSION_NAME_MAX_LENGTH = 200

/** Longest folder path (`cwd` and the `path` of directory lookups). */
export const FOLDER_PATH_MAX_LENGTH = 4096

/** True when a folder path is short enough for the daemon to accept. */
export function isFolderPathWithinLimit(path: string): boolean {
  return path.length <= FOLDER_PATH_MAX_LENGTH
}
