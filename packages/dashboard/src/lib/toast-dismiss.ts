/**
 * Which list a toast came from decides how its close control dismisses it.
 * A warning-severity entry lives in `serverErrors` (like an error one), so the
 * colour of the toast says nothing about where its id is stored.
 */
export function toastDismissList(
  id: string,
  serverErrors: ReadonlyArray<{ id: string }>,
): 'server-error' | 'info' {
  return serverErrors.some((e) => e.id === id) ? 'server-error' : 'info'
}
