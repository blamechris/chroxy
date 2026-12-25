/**
 * How a session's permission mode is named in the app: the label from the server's
 * PERMISSION_MODES table (`available_permission_modes`), or the raw id when the server
 * did not send one. The settings bar's summary and the phone's notices bar (#9906) both
 * read it from here, so they cannot name the same mode differently.
 */
import type { PermissionMode } from '../store/connection';

/** The conservative default every provider starts in: each approval request prompts. */
export const DEFAULT_PERMISSION_MODE_ID = 'approve';

export function permissionModeLabel(
  modes: readonly Pick<PermissionMode, 'id' | 'label'>[],
  mode: string | null | undefined,
): string | null {
  if (!mode) return null;
  return modes.find((m) => m.id === mode)?.label || mode;
}

/**
 * The mode's label when it is not the conservative default (Auto, Accept Edits, Plan,
 * or a mode this build does not know), else null. #9906: the notices bar keeps it in
 * view while the settings bar is folded away.
 */
export function nonDefaultPermissionModeLabel(
  modes: readonly Pick<PermissionMode, 'id' | 'label'>[],
  mode: string | null | undefined,
): string | null {
  if (!mode || mode === DEFAULT_PERMISSION_MODE_ID) return null;
  return permissionModeLabel(modes, mode);
}
