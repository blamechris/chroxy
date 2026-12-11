/**
 * useMentionAgent (#6777) — put `@name ` into the active session's composer.
 *
 * It does nothing when no composer is mounted. It inserts at the textarea's caret (appending when there is none), never sends,
 * and never replaces what is already typed. The write goes through the same
 * controlled-draft route the composer's other outside writes use, so the `@`
 * file picker (opened only by a typing event inside the composer) stays closed.
 * After the draft has committed it focuses the composer and parks the caret
 * right after the mention.
 */
import { useCallback, useLayoutEffect, useRef } from 'react'
import { insertMention } from '../lib/agent-mention'

const COMPOSER_SELECTOR = '.input-bar textarea'

export interface UseMentionAgentOptions {
  /** The composer's current draft for the active session ('' when none). */
  getDraft: () => string
  /** Replace the active session's draft. */
  setDraft: (next: string) => void
  /** The committed draft value, so the caret can be placed once it renders. */
  draftValue: string
}

export function useMentionAgent({ getDraft, setDraft, draftValue }: UseMentionAgentOptions): (name: string) => void {
  const pendingRef = useRef<{ text: string; caret: number } | null>(null)

  const mention = useCallback((name: string) => {
    // No composer on screen (the Control Room, say): nothing to put text in, so
    // write nothing and leave nothing pending.
    const textarea = document.querySelector<HTMLTextAreaElement>(COMPOSER_SELECTOR)
    if (!textarea) return
    const draft = getDraft()
    // Only trust the caret of a textarea that shows this very draft.
    const caret = textarea.value === draft ? textarea.selectionStart : null
    const next = insertMention(draft, caret, name)
    pendingRef.current = next
    setDraft(next.text)
  }, [getDraft, setDraft])

  useLayoutEffect(() => {
    const pending = pendingRef.current
    if (!pending || pending.text !== draftValue) return
    pendingRef.current = null
    const textarea = document.querySelector<HTMLTextAreaElement>(COMPOSER_SELECTOR)
    if (!textarea) return
    textarea.focus()
    textarea.setSelectionRange(pending.caret, pending.caret)
  }, [draftValue])

  return mention
}
