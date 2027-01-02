import { isExplicitNoDecision } from '@chroxy/protocol'
import type { ActivityState, SessionActivityState } from './activity-state'
import { AWAITING_PERMISSION_GRACE_MS, scanQuestionCards } from './ask-user-question-permission'
import { isExpiredUnansweredPermissionPrompt, isLivePermissionPrompt } from './pending-permissions'
import { isReplayInProgress, wasPromptLiveDuringReplay } from './replay-reconcile'
import type { BaseSessionState, ChatMessage, SessionInfo } from './types'

export function pendingSessionDecision(session?: SessionActivityState) {
  const decision = session?.byId['decision:session']
  return decision?.kind === 'decision' && decision.status === 'blocked' && !isExplicitNoDecision(decision.label)
    ? decision
    : undefined
}

interface Inputs {
  sessions: readonly Pick<SessionInfo, 'sessionId' | 'name' | 'starting'>[]
  sessionStates: Record<string, Partial<Pick<BaseSessionState, 'messages' | 'isPlanPending' | 'health'>>>
  activity?: ActivityState
  resolvedPermissions?: Record<string, string>
}

interface Shortcut {
  sessionId: string
  name: string
  reason: string
}

// isPlanPending is local UI state and can outlive acceptance on another device.
const reasonOrder = ['Permission', 'Question', 'Decision']

// The two stores replace message arrays on update. Keep only a prompt index
// per array so a streaming session doesn't rescan every other transcript.
const prompts = new WeakMap<ChatMessage[], ChatMessage[]>()
export function selectPromptCards(messages?: ChatMessage[]) {
  if (!messages?.length) return []
  let cards = prompts.get(messages)
  if (!cards) {
    cards = messages.filter(m => m.type === 'prompt')
    prompts.set(messages, cards)
  }
  return cards
}

// One shortcut per open session, in caller order. A terminal activity entry
// can retire a stale card. Generic blocked/failed activity and notification
// history alone can't establish that a user can still answer something.
export function createNeedsYouSelector() {
  let previous: { rows: Shortcut[]; nextChangeAt: number | null } = { rows: [], nextChangeAt: null }
  return ({ sessions = [], sessionStates = {}, activity, resolvedPermissions }: Inputs, now = Date.now()) => {
    const rows: Shortcut[] = []
    const seen = new Set<string>()
    let next = Infinity
    for (const { sessionId, name: title, starting } of sessions) {
      if (starting || seen.has(sessionId)) continue
      seen.add(sessionId)
      const name = title?.trim() || 'Unnamed session'
      const state = sessionStates[sessionId]
      const events = activity?.bySession[sessionId]
      if (state?.health === 'crashed') {
        rows.push({ sessionId, name, reason: 'Crashed' })
        continue
      }
      const reasons = new Set<string>()
      const cards = selectPromptCards(state?.messages)
      if (cards.length) {
        const { gated, waiting } = scanQuestionCards(cards, resolvedPermissions, now)
        // A terminal copy wins over an older duplicate. Request and tool IDs
        // belong to separate namespaces even when their strings coincide.
        const endedPermissions = new Set<string>()
        const endedQuestions = new Set<string>()
        for (const m of cards) {
          if (m.requestId && (m.answered || m.permissionOutcome || isExpiredUnansweredPermissionPrompt(m, now))) endedPermissions.add(m.requestId)
          if (!m.requestId && m.toolUseId && (m.answered != null || m.answerConfirmed)) endedQuestions.add(m.toolUseId)
        }
        for (const m of cards) {
          const id = m.requestId || m.toolUseId
          if (!id) continue
          if (events?.endedPrompts) {
            if (events.endedPrompts.has(m)) continue
          } else {
            // Activity supplied without the corresponding session transcript.
            const entry = events?.byId['blocked:' + id]
            if (entry?.kind === 'tool' && (entry.status === 'done' || entry.status === 'failed')) continue
          }
          if (m.requestId) {
            if (endedPermissions.has(id) || resolvedPermissions?.[id] || !isLivePermissionPrompt(m, now)) continue
            next = Math.min(next, m.expiresAt!)
            reasons.add('Permission')
          } else {
            if (endedQuestions.has(id) || gated.has(m.id)) continue
            if (isReplayInProgress(sessionId) && !wasPromptLiveDuringReplay(sessionId, m.id)) continue
            if (m.expiresAt != null) {
              if (m.expiresAt <= now) continue
              next = Math.min(next, m.expiresAt)
            }
            if (waiting.has(m.id)) {
              next = Math.min(next, m.timestamp + AWAITING_PERMISSION_GRACE_MS)
              continue
            }
            reasons.add('Question')
          }
        }
      }
      if (pendingSessionDecision(events)) reasons.add('Decision')
      if (reasons.size) rows.push({ sessionId, name, reason: reasonOrder.filter(r => reasons.has(r)).join(', ') })
    }
    // Zustand requires a stable snapshot, including during unrelated stream updates.
    const nextChangeAt = Number.isFinite(next) ? next : null
    if (previous.nextChangeAt === nextChangeAt && previous.rows.length === rows.length &&
        rows.every(({ sessionId, name, reason }, i) => {
          const old = previous.rows[i]!
          return old.sessionId === sessionId && old.name === name && old.reason === reason
        })) return previous
    previous = { rows, nextChangeAt }
    return previous
  }
}
