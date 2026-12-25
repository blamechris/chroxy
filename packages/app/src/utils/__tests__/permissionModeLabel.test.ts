/**
 * How the app names a permission mode (settings bar summary and the #9906 notices bar).
 */
import { nonDefaultPermissionModeLabel, permissionModeLabel } from '../permissionModeLabel';

const MODES = [
  { id: 'approve', label: 'Approve' },
  { id: 'acceptEdits', label: 'Accept Edits' },
  { id: 'auto', label: 'Auto' },
  { id: 'plan', label: 'Plan' },
];

describe('permissionModeLabel', () => {
  it("uses the server's label, falls back to the id, and is null without a mode", () => {
    expect(permissionModeLabel(MODES, 'acceptEdits')).toBe('Accept Edits');
    expect(permissionModeLabel(MODES, 'bypassPermissions')).toBe('bypassPermissions');
    expect(permissionModeLabel([], 'auto')).toBe('auto');
    expect(permissionModeLabel(MODES, null)).toBeNull();
    expect(permissionModeLabel(MODES, '')).toBeNull();
  });
});

describe('nonDefaultPermissionModeLabel', () => {
  it('is null for the conservative default and for no mode', () => {
    expect(nonDefaultPermissionModeLabel(MODES, 'approve')).toBeNull();
    expect(nonDefaultPermissionModeLabel(MODES, null)).toBeNull();
    expect(nonDefaultPermissionModeLabel(MODES, undefined)).toBeNull();
  });

  it('names every other mode, known or not', () => {
    expect(nonDefaultPermissionModeLabel(MODES, 'auto')).toBe('Auto');
    expect(nonDefaultPermissionModeLabel(MODES, 'acceptEdits')).toBe('Accept Edits');
    expect(nonDefaultPermissionModeLabel(MODES, 'plan')).toBe('Plan');
    expect(nonDefaultPermissionModeLabel(MODES, 'bypassPermissions')).toBe('bypassPermissions');
  });
});
