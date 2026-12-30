/** Refusals with client-specific wording. Shared with the file reader. */
export const FILE_READ_ERRORS = {
  NOT_FOUND: 'File not found',
  DIRECTORY: 'Cannot read a directory',
  OUTSIDE_PROJECT: 'Access denied: file reading is restricted to the project directory',
  ACCESS_DENIED_PREFIX: 'Access denied',
} as const

export type FileReadErrorCode = 'not_found' | 'is_directory' | 'outside_project' | 'access_denied'

/** Also recognises replies from servers predating errorCode. */
export function fileReadErrorCode(error: string | null): FileReadErrorCode | undefined {
  if (error === FILE_READ_ERRORS.NOT_FOUND) return 'not_found'
  if (error === FILE_READ_ERRORS.DIRECTORY) return 'is_directory'
  if (error === FILE_READ_ERRORS.OUTSIDE_PROJECT) return 'outside_project'
  if (error?.startsWith(FILE_READ_ERRORS.ACCESS_DENIED_PREFIX)) return 'access_denied'
  return undefined
}
