import { useState, useCallback, useRef, useEffect, useId } from 'react'
import { conversationInUseLabel } from '@chroxy/store-core'
import type { ConversationSummary, SearchResult } from '../store/types'
import { findConversation } from '../utils/findConversation'
import { outsideConversationAction } from '../utils/outsideConversationAction'

export interface ConversationSearchProps {
  searchResults: SearchResult[]
  /** Full listing, including hits outside the sidebar's capped recent rows. */
  conversationHistory?: ConversationSummary[]
  searchLoading: boolean
  searchQuery: string
  searchConversations: (query: string) => void
  clearSearchResults: () => void
  onResumeSession: (conversationId: string, cwd: string) => void
  /**
   * #6863 (epic #6765) — open a read-only transcript viewer for this
   * conversation instead of resuming it. NEVER calls `createSession` /
   * spawns a provider — reading is the entire contract, unlike
   * `onResumeSession`. Held results also use this for their primary action.
   */
  onViewConversation: (conversationId: string, cwd: string) => void
}

const DEBOUNCE_MS = 300

export function ConversationSearch({
  searchResults,
  conversationHistory = [],
  searchLoading,
  searchQuery,
  searchConversations,
  clearSearchResults,
  onResumeSession,
  onViewConversation,
}: ConversationSearchProps) {
  const [inputValue, setInputValue] = useState('')
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLUListElement>(null)
  const listboxId = useId()

  const actionFor = useCallback((result: SearchResult) => {
    // Search is Claude-only. Do not borrow a same-id Codex thread's holder;
    // retain support for legacy listings without a provider (#9651).
    const conversation = findConversation(
      conversationHistory.filter(c => !c.provider || c.provider === 'claude'),
      result.conversationId,
    )
    return outsideConversationAction({
      inUseLabel: conversation ? conversationInUseLabel(conversation) : null,
    })
  }, [conversationHistory])

  const openResult = useCallback((result: SearchResult) => {
    const open = actionFor(result) === 'view' ? onViewConversation : onResumeSession
    open(result.conversationId, result.cwd ?? '')
  }, [actionFor, onViewConversation, onResumeSession])

  const handleChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const value = e.target.value
    setInputValue(value)

    if (timerRef.current) clearTimeout(timerRef.current)

    timerRef.current = setTimeout(() => {
      const trimmed = value.trim()
      if (trimmed) {
        searchConversations(trimmed)
      } else {
        clearSearchResults()
      }
    }, DEBOUNCE_MS)
  }, [searchConversations, clearSearchResults])

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current)
    }
  }, [])

  const handleInputKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown' && searchResults.length > 0) {
      e.preventDefault()
      const options = listRef.current?.querySelectorAll<HTMLElement>('[role="option"]')
      if (options && options.length > 0) options[0]!.focus()
    }
  }, [searchResults.length])

  const handleOptionKeyDown = useCallback((e: React.KeyboardEvent, index: number, result: SearchResult) => {
    // #6863 — handle only keys that originated on the row ITSELF. The row's
    // action buttons (View / Resume) are tabbable children and keydown
    // bubbles, so without this guard Enter/Space on the *View* button fell
    // into the Enter case below and dispatched a RESUME — a real provider
    // spawn — and its `preventDefault()` additionally suppressed the button's
    // own native Enter → click activation, so View never fired at all.
    // A native <button> already implements its own keyboard activation (Enter
    // on keydown, Space on keyup, both dispatching a click that runs the
    // button's onClick), so bowing out here is all that's needed — there is
    // nothing to hand-roll.
    if (e.target !== e.currentTarget) return
    switch (e.key) {
      case 'ArrowDown': {
        e.preventDefault()
        const options = listRef.current?.querySelectorAll<HTMLElement>('[role="option"]')
        if (options && index + 1 < options.length) options[index + 1]!.focus()
        break
      }
      case 'ArrowUp': {
        e.preventDefault()
        if (index === 0) {
          inputRef.current?.focus()
        } else {
          const options = listRef.current?.querySelectorAll<HTMLElement>('[role="option"]')
          if (options) options[index - 1]!.focus()
        }
        break
      }
      case 'Enter':
      case ' ': {
        e.preventDefault()
        openResult(result)
        break
      }
    }
  }, [openResult])

  const hasQuery = searchQuery.length > 0
  const showNoResults = hasQuery && !searchLoading && searchResults.length === 0

  return (
    <div className="conversation-search">
      <input
        ref={inputRef}
        type="text"
        className="conversation-search-input"
        placeholder="Search conversations..."
        data-unsaved-ignore
        value={inputValue}
        onChange={handleChange}
        onKeyDown={handleInputKeyDown}
        role="combobox"
        aria-expanded={searchResults.length > 0}
        aria-controls={listboxId}
        aria-autocomplete="list"
      />

      {searchLoading && (
        <div className="conversation-search-status">Searching...</div>
      )}

      {showNoResults && (
        <div className="conversation-search-status">No results found</div>
      )}

      {searchResults.length > 0 && (
        <ul className="conversation-search-results" role="listbox" id={listboxId} ref={listRef}>
          {searchResults.map((result, index) => (
            <li
              key={result.conversationId}
              className="conversation-search-result"
              role="option"
              tabIndex={-1}
              aria-selected={false}
              onClick={() => openResult(result)}
              onKeyDown={e => handleOptionKeyDown(e, index, result)}
            >
              <div className="conversation-search-result-title">
                {result.preview || 'Untitled conversation'}
              </div>
              <div className="conversation-search-result-snippet">
                {result.snippet}
              </div>
              <div className="conversation-search-result-meta">
                {result.projectName} &middot; {result.matchCount} match{result.matchCount !== 1 ? 'es' : ''}
              </div>
              {/* View and the primary action share the row's routing. stopPropagation
                  on both so a button click doesn't ALSO fire the row's onClick
                  (which would double-dispatch a resume). */}
              <div className="conversation-search-result-actions">
                <button
                  type="button"
                  className="conversation-search-result-action conversation-search-result-action-view"
                  data-testid={`conversation-search-view-${result.conversationId}`}
                  onClick={(e) => {
                    e.stopPropagation()
                    onViewConversation(result.conversationId, result.cwd ?? '')
                  }}
                >
                  View transcript
                </button>
                <button
                  type="button"
                  className="conversation-search-result-action conversation-search-result-action-resume"
                  data-testid={`conversation-search-resume-${result.conversationId}`}
                  onClick={(e) => {
                    e.stopPropagation()
                    openResult(result)
                  }}
                >
                  {actionFor(result) === 'view' ? 'Open read-only' : 'Resume'}
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
