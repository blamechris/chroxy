export function sessionDeleteWarning(worktree?: boolean): string {
  return worktree
    ? '\n\nOn older servers, deleting this session can remove its working folder, including saved files. Before deleting, copy any files you want to keep to a location outside that folder.'
    : '';
}
