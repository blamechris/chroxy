/**
 * Multi-question Submit: while it is disabled the card says how many questions
 * are answered, counted by the same rule as computeCanSubmit (#8222).
 */
import { describe, it, expect, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'
import { computeCanSubmit, countAnsweredQuestions, type ChatMessageQuestion } from '@chroxy/store-core'
import { MultiQuestionForm } from './QuestionPrompt'

afterEach(cleanup)

const single = (question: string): ChatMessageQuestion => ({ question, options: [{ label: 'A', value: 'A' }, { label: 'B', value: 'B' }] })
const multi = (question: string): ChatMessageQuestion => ({ question, multiSelect: true, options: [{ label: 'X', value: 'X' }, { label: 'Y', value: 'Y' }] })

function submit() { return screen.getByTestId('question-multi-submit') as HTMLButtonElement }
function reasonEl() { return screen.queryByTestId('question-multi-submit-reason') }

describe('MultiQuestionForm submit reason (#8222)', () => {
  it('says N of M answered while disabled and ties Submit to it', () => {
    render(<MultiQuestionForm questions={[single('Q1'), single('Q2'), single('Q3')]} onSelect={() => {}} />)
    expect(submit().disabled).toBe(true)
    expect(reasonEl()?.textContent).toBe('Answer every question to submit — 0 of 3 answered.')
    expect(document.getElementById(submit().getAttribute('aria-describedby') ?? '')).toBe(reasonEl())

    fireEvent.click(screen.getByTestId('question-multi-option-0-A').querySelector('input')!)
    fireEvent.click(screen.getByTestId('question-multi-option-2-B').querySelector('input')!)
    expect(reasonEl()?.textContent).toBe('Answer every question to submit — 2 of 3 answered.')
  })

  it('disappears, with the describedby, once every question is answered', () => {
    render(<MultiQuestionForm questions={[single('Q1'), single('Q2')]} onSelect={() => {}} />)
    fireEvent.click(screen.getByTestId('question-multi-option-0-A').querySelector('input')!)
    fireEvent.click(screen.getByTestId('question-multi-option-1-B').querySelector('input')!)
    expect(submit().disabled).toBe(false)
    expect(reasonEl()).toBeNull()
    expect(submit().hasAttribute('aria-describedby')).toBe(false)
  })

  it('counts a multi-select with nothing ticked as answered, as computeCanSubmit does', () => {
    const questions = [single('Q1'), multi('Q2')]
    render(<MultiQuestionForm questions={questions} onSelect={() => {}} />)
    expect(computeCanSubmit(questions, { singleSelectByIdx: {}, multiSelectByIdx: {} })).toBe(false)
    expect(countAnsweredQuestions(questions, { singleSelectByIdx: {}, multiSelectByIdx: {} })).toBe(1)
    expect(reasonEl()?.textContent).toBe('Answer every question to submit — 1 of 2 answered.')
  })

  it('shows no reason and no describedby when only multi-selects are asked (Submit enabled at once)', () => {
    render(<MultiQuestionForm questions={[multi('Q1'), multi('Q2')]} onSelect={() => {}} />)
    expect(submit().disabled).toBe(false)
    expect(reasonEl()).toBeNull()
    expect(submit().hasAttribute('aria-describedby')).toBe(false)
  })

  it('the line and the disabled state never disagree across a click-through', () => {
    const questions = [single('Q1'), multi('Q2'), single('Q3')]
    render(<MultiQuestionForm questions={questions} onSelect={() => {}} />)
    const steps = [null, 'question-multi-option-1-X', 'question-multi-option-0-A', 'question-multi-option-2-B']
    for (const step of steps) {
      if (step) fireEvent.click(screen.getByTestId(step).querySelector('input')!)
      expect(reasonEl() === null).toBe(!submit().disabled)
    }
  })
})
