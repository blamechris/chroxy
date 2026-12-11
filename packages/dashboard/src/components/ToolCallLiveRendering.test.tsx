/**
 * #9667 pin: a LIVE tool call renders exactly as before the read-only viewer
 * learned that results can be "not recorded". The viewer-only prop must change
 * nothing when it is absent: tick, pulse and RESULT section stay as they were.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'
import type { ChatMessage } from '@chroxy/store-core'
import { ToolBubble } from './ToolBubble'
import { ToolGroup } from './ToolGroup'

afterEach(cleanup)

const tool = (id: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id, type: 'tool_use', content: '', timestamp: 0, tool: 'Bash', toolUseId: id,
  toolInput: { command: `run ${id}` }, ...extra,
})

describe('live tool calls (#9667 pin)', () => {
  it('a bubble with a result has no pulse and shows the result; a running one pulses', () => {
    const { container } = render(
      <>
        <ToolBubble toolName="Bash" toolUseId="done" input={{ command: 'a' }} result="out" isTail />
        <ToolBubble toolName="Bash" toolUseId="run" input={{ command: 'b' }} />
      </>,
    )
    expect(screen.queryByTestId('tool-bubble-pulse-done')).toBeNull()
    expect(screen.getByTestId('tool-bubble-pulse-run')).toBeInTheDocument()
    expect(container.querySelector('#tool-result-done pre')?.textContent).toBe('out')
  })

  it('a group row ticks when it has a result, shows RESULT and "(no result)" for an empty one, and is pending while running', () => {
    const { container } = render(
      <ToolGroup
        isActive={false}
        messages={[
          tool('a', { toolResult: 'out' }),
          tool('b', { toolResult: '' }),
          tool('c'),
        ]}
      />,
    )
    fireEvent.click(screen.getByTestId('tool-group-header'))
    const marker = (id: string) => screen.getByTestId(`tool-group-entry-row-${id}`).querySelector('.tool-group-entry-marker')
    expect(marker('a')?.className).toContain('--complete')
    expect(marker('a')?.textContent).toBe('✓')
    expect(marker('b')?.className).toContain('--complete')
    expect(marker('c')?.className).toContain('--pending')
    expect(marker('c')?.textContent).toBe('›')
    fireEvent.click(screen.getByTestId('tool-group-entry-row-a'))
    fireEvent.click(screen.getByTestId('tool-group-entry-row-b'))
    fireEvent.click(screen.getByTestId('tool-group-entry-row-c'))
    const detail = (id: string) => screen.getByTestId(`tool-group-entry-detail-${id}`)
    const labels = (id: string) => Array.from(detail(id).querySelectorAll('.tool-group-entry-detail-label')).map((n) => n.textContent)
    expect(labels('a')).toEqual(['Input', 'Result'])
    expect(detail('a').textContent).toContain('out')
    expect(detail('b').textContent).toContain('(no result)')
    expect(labels('c')).toEqual(['Input', 'Result'])
    expect(detail('c').textContent).toContain('(no result yet)')
    expect(container.querySelector('.tool-group-entry-marker--unrecorded')).toBeNull()
  })
})
