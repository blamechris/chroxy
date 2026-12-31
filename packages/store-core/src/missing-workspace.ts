import type { ChatMessage } from './types'

/** A positional warning; older daemons' unmarked system messages keep their routing. */
export function isMissingWorkspaceNotice(message: ChatMessage): boolean {
  return message.type === 'system' && message.missingWorkspace === true
}

export const MISSING_WORKSPACE_NOTICE_TESTID = 'missing-workspace-notice'
