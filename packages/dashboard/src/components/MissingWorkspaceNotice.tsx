import { MISSING_WORKSPACE_NOTICE_TESTID } from '@chroxy/store-core'

export function MissingWorkspaceNotice({ text }: { text: string }) {
  return (
    <div className="missing-workspace-notice" data-testid={MISSING_WORKSPACE_NOTICE_TESTID} role="note" aria-label="Workspace warning">
      <strong>Workspace warning</strong>
      <div>{text}</div>
    </div>
  )
}
