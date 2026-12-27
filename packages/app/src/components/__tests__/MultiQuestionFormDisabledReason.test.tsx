/** #9689 — Submit says why it is disabled: unanswered questions, or no connection. */
import React from 'react';
import renderer, { act } from 'react-test-renderer';
import { SUBMIT_DISCONNECTED_REASON, type ChatMessageQuestion } from '@chroxy/store-core';
import { MultiQuestionForm } from '../chat/MultiQuestionForm';

const questions: ChatMessageQuestion[] = [
  { question: 'Q1', options: [{ label: 'a', value: 'a' }, { label: 'b', value: 'b' }] },
  { question: 'Q2', options: [{ label: 'c', value: 'c' }, { label: 'd', value: 'd' }] },
];
let tree: renderer.ReactTestRenderer;
afterEach(() => { act(() => { tree.unmount(); }); });
const mount = (disabled = false) => { act(() => { tree = renderer.create(<MultiQuestionForm questions={questions} onSubmit={jest.fn()} disabled={disabled} />); }); };
const reasonNodes = () => tree.root.findAll((n) => typeof n.type === 'string' && n.props?.testID === 'question-multi-submit-reason');
const submit = () => tree.root.find((n) => typeof n.type === 'string' && n.props?.testID === 'question-multi-submit');
const pick = (id: string) => act(() => { tree.root.findByProps({ testID: id }).props.onPress(); });

describe('MultiQuestionForm Submit reason (#9689)', () => {
  it('counts unanswered questions while Submit is disabled and drops the line when enabled', () => {
    mount();
    expect(reasonNodes()[0].props.children).toBe('Choose an answer for 2 more questions to submit.');
    expect(submit().props.accessibilityHint).toBe('Choose an answer for 2 more questions to submit.');
    pick('question-multi-option-0-a');
    expect(reasonNodes()[0].props.children).toBe('Choose an answer for 1 more question to submit.');
    pick('question-multi-option-1-c');
    expect(reasonNodes()).toHaveLength(0);
    expect(submit().props.accessibilityHint).toBeUndefined();
  });

  it('says it is disconnected, even with every question answered', () => {
    mount(true);
    expect(reasonNodes()[0].props.children).toBe(SUBMIT_DISCONNECTED_REASON);
    expect(submit().props.accessibilityHint).toBe(SUBMIT_DISCONNECTED_REASON);
  });
});
