import React, { useState, useRef, useCallback, useEffect } from 'react';
import { useStore } from 'zustand';
import { createStore } from 'zustand/vanilla';
import renderer, { act } from 'react-test-renderer';
import { View, Text, TouchableOpacity } from 'react-native';
import { InputBar, type InputBarHandle } from '../../components/InputBar';
import { useDictationComposer } from '../../hooks/useDictationComposer';
import { ComposerRecoveryQueue, recoverRejectedComposer, awaitsQueuedOutcome, formatPasteMarker, expandPasteMarkers, parseMemoryAppend, nextMessageId, applyInputAcknowledgement, beginInputDelivery, cancelInputDelivery } from '@chroxy/store-core';
import { toWireAttachments, MAX_ATTACHMENTS, type Attachment } from '../../utils/attachments';
const noop = () => { };
const styles: any = {};
let api: any;
let subscribers = new Set<(s: any) => void>();
const ackStore = createStore<any>(() => ({ activeSessionId: 's1', sessionStates: { s1: { inputDeliveries: {}, messages: [] } } }));
const appendMemory = jest.fn(() => true);
const useConnectionStore = { getState: () => ({ appendMemory, addMessage: noop, activeSessionId: ackStore.getState().activeSessionId }), subscribe: (cb: any) => { subscribers.add(cb); const un = ackStore.subscribe(cb); return () => { subscribers.delete(cb); un(); }; } };
let deliveryState: any;
let sent: any[] = [];
const stopListeningSpy = jest.fn();
// Default recogniser stub; a test can swap in the real hook before mounting.
function stubSpeech() { const [isRecognizing, setIsRecognizing] = useState(false), [transcript, setTranscript] = useState(''); return { isRecognizing, transcript, setTranscript, startListening: () => setIsRecognizing(true), stopListening: (...a: any[]) => stopListeningSpy(...a) }; }
let speechHook: () => any = stubSpeech;
// Mirrors the store's sendInput: the destination is the store's current active session (#9950).
const sendInput = (text: any, attachments: any, options: any) => { const sessionId = ackStore.getState().activeSessionId; sent.push({ text, attachments, options, sessionId }); const st = deliveryState.sessionStates[sessionId]; st.inputDeliveries = beginInputDelivery(st.inputDeliveries, options.clientMessageId, undefined, Date.now(), sessionId); return 'sent'; };
const baseProps = { onSend: noop, onInterrupt: noop, onKeyPress: noop, onClearTerminal: noop, enterToSend: true, onToggleEnterMode: noop, isStreaming: false, claudeReady: true, viewMode: 'chat' as const, hasTerminal: false, bottomPadding: 0 };
import * as fs from 'fs';
import * as path from 'path';
import ts from 'typescript';
import { Alert } from 'react-native';
import { useSpeechRecognition } from '../../hooks/useSpeechRecognition';
const SpeechModule = require('expo-speech-recognition').ExpoSpeechRecognitionModule;
jest.mock('expo-secure-store', () => ({ getItemAsync: jest.fn(() => Promise.resolve(null)), setItemAsync: jest.fn(() => Promise.resolve()), deleteItemAsync: jest.fn(() => Promise.resolve()) }));
const launchWebTask = jest.fn();
// Focused native caller render: real InputBar, dictation hook, Zustand subscriptions
// and acknowledgement reducer. Only unrelated SessionScreen UI/network dependencies
// are replaced. Execute production callback bodies, never copies that can drift.
const source = fs.readFileSync(path.resolve(__dirname, '../../screens/SessionScreen.tsx'), 'utf8');
function section(start: string, end: string): string {
    const a = source.indexOf(start), b = source.indexOf(end, a);
    if (a < 0 || b <= a)
        throw new Error(`Missing production caller section: ${start}`);
    return source.slice(a, b);
}
const body = `
  const composerReadiness={canSend:true};
  const streamingMessageId=null,isIdle=true,hasTerminal=false,webFeatures={available:true},sessionCwd='/tmp',viewMode='chat',isPlanPending=false;
  const addUserMessage=noop,clearPlanState=noop;
  const inputRef=useRef(null);
  useStore(ackStore,s=>s.sessionStates.s1.messages);
  const [sessions,setSessions]=useState([{sessionId:'s1'}]);
  const [activeSessionId,setActiveSessionId]=useState('s1');
  const {isRecognizing,transcript,setTranscript,startListening,stopListening}=useSpeech();
  ${section('  const [pendingAttachments,', '  const [showAttachSheet,')}
  ${section('  type PastedTextBlock =', '  const handleInspectPastedText =')}
  ${section('  const handleRemoveAttachment =', '  const handleKeyPress =')}
  ${section('  const addAttachment =', '  const handleCamera =')}
  ${section('  const handleSendImpl =', '  // Refresh the live implementation')}
  publishApi({setActiveSessionId,setTranscript,handleMicPress,addAttachment,handleSendImpl,setPendingAttachments,inputRef,pendingAttachments,pastedTextBlocks,pendingComposerSubmissionsRef,recoveredComposersRef,setSessions});
`;
const ui = `  return <View>      {composerRecovery && (
        <View style={styles.composerRecovery} testID="composer-recovery" accessibilityRole="alert">
          <Text style={styles.composerRecoveryText}>
            {composerRecoveryOriginalExists
              ? 'Message was not sent; the draft was kept for its original session.'
              : 'Message was not sent and its session closed; restore the kept draft here.'}
          </Text>
          <TouchableOpacity
            style={styles.composerRecoveryButton}
            onPress={restoreComposerRecovery}
            disabled={!activeSessionId
              || (composerRecoveryOriginalExists && activeSessionId !== composerRecovery.sessionId)
              || recoveryComposerOccupied || pendingAttachments.length > 0}
            accessibilityRole="button"
            accessibilityLabel={composerRecoveryOriginalExists ? 'Restore unsent draft' : 'Restore draft here'}
          >
            <Text style={styles.composerRecoveryButtonText}>
              {composerRecoveryOriginalExists ? 'Restore' : 'Restore here'}
            </Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={styles.composerRecoveryButton}
            onPress={() => {
              recoveredComposersRef.current.dismiss(composerRecovery.clientMessageId);
              setComposerRecovery(recoveredComposersRef.current.offer);
            }}
            accessibilityRole="button"
            accessibilityLabel="Dismiss unsent draft"
          >
            <Text style={styles.composerRecoveryButtonText}>Dismiss</Text>
          </TouchableOpacity>
        </View>
      )}

<InputBar ref={inputRef} {...baseProps} onChangeText={handleChangeText} onValueChange={handleComposerValueChange} attachments={pendingAttachments as any} onRemoveAttachment={handleRemoveAttachment} pastedTextBlocks={pastedTextBlocks} onRemovePastedText={handleRemovePastedText}/></View>;`;
const javascript = ts.transpileModule(`function Host(){${body}${ui}}`, {
    compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.None },
}).outputText;
const Host = new Function('React', 'useState', 'useRef', 'useCallback', 'useEffect', 'useStore', 'ackStore', 'View', 'Text', 'TouchableOpacity', 'InputBar', 'useDictationComposer', 'ComposerRecoveryQueue', 'recoverRejectedComposer', 'awaitsQueuedOutcome', 'formatPasteMarker', 'expandPasteMarkers', 'parseMemoryAppend', 'nextMessageId', 'toWireAttachments', 'useConnectionStore', 'sendInput', 'noop', 'styles', 'publishApi', 'launchWebTask', 'Alert', 'baseProps', 'MAX_ATTACHMENTS', 'useSpeech', javascript + '; return Host;')(React, useState, useRef, useCallback, useEffect, useStore, ackStore, View, Text, TouchableOpacity, InputBar, useDictationComposer, ComposerRecoveryQueue, recoverRejectedComposer, awaitsQueuedOutcome, formatPasteMarker, expandPasteMarkers, parseMemoryAppend, nextMessageId, toWireAttachments, useConnectionStore, sendInput, noop, styles, (value: any) => { api = value; }, launchWebTask, Alert, baseProps, MAX_ATTACHMENTS, () => speechHook());
const switchTo = (id: string) => act(() => { ackStore.setState({ activeSessionId: id }); deliveryState.activeSessionId = id; api.setActiveSessionId(id); });
function mount() { speechHook = stubSpeech; subscribers.clear(); sent = []; deliveryState = { activeSessionId: 's1', serverCapabilities: {}, sessionStates: { s1: { inputDeliveries: {}, messages: [] }, s2: { inputDeliveries: {}, messages: [] } } }; let tree: any; act(() => { ackStore.setState(deliveryState); tree = renderer.create(<Host />); }); return tree; }
function reject(id: string, status = 'rejected', retrySafe = true, sid = 's1') {
    const msg = { type: 'input_ack', clientMessageId: id, sessionId: sid, status, delivery: 'not_dispatched', retrySafe, dedupScope: 'process' };
    deliveryState = { ...deliveryState, sessionStates: { ...deliveryState.sessionStates, [sid]: { messages: [], inputDeliveries: applyInputAcknowledgement(deliveryState.sessionStates[sid].inputDeliveries, msg) } } };
    expect(deliveryState.sessionStates[sid].inputDeliveries[id]?.status).toBe(status);
    ackStore.setState(deliveryState);
}
const att = (id: string): Attachment => ({ id, type: 'image', name: id + '.png', uri: 'file:///tmp/' + id + '.png', mediaType: 'image/png', data: 'aGVsbG8=', size: 5 });
function submitAttachment(id: string) { act(() => api.setPendingAttachments([att(id)])); act(() => { if (api.handleSendImpl() !== true)
    throw new Error('Attachment-only caller refused real submission'); }); return sent[sent.length - 1].options.clientMessageId; }
const snapshot = (id: string, attachments: any[] = [], draft = 'rejected original') => ({ clientMessageId: id, sessionId: 's1', draft, attachments, pastedBlocks: [], isVoice: false });
const draft = (tree: any, text: string) => act(() => tree.root.findByProps({ testID: 'chat-message-input' }).props.onChangeText(text));
// Checks intentionally assert observed behavior; risk scenarios are followed by controls.
it('real chip button silent chip removal enables recovery without an extra text edit', () => {
    const t = mount();
    draft(t, 'original');
    act(() => api.handleSendImpl());
    const id = sent[0].options.clientMessageId;
    draft(t, 'PASTE\n'.repeat(30));
    act(() => reject(id));
    expect(t.root.findByProps({ accessibilityLabel: 'Restore unsent draft' }).props.disabled).toBe(true);
    act(() => t.root.findByProps({ testID: 'pasted-text-chip-remove-1' }).props.onPress());
    expect(api.inputRef.current.getValue()).toBe('');
    expect(api.pastedTextBlocks).toHaveLength(0);
    expect(t.root.findByProps({ accessibilityLabel: 'Restore unsent draft' }).props.disabled).toBe(false);
    draft(t, 'x');
    draft(t, '');
    expect(t.root.findByProps({ accessibilityLabel: 'Restore unsent draft' }).props.disabled).toBe(false);
    act(() => t.root.findByProps({ accessibilityLabel: 'Restore unsent draft' }).props.onPress());
    expect(api.inputRef.current.getValue()).toBe('original');
    expect(sent).toHaveLength(1);
    act(() => t.unmount());
});
it('batched correlated production-reducer rejection keeps A restored and B offered through a roster refresh', () => {
    const t = mount();
    const a = submitAttachment('A'), b = submitAttachment('B');
    expect(sent.map(x => x.text)).toEqual(['', '']);
    expect(sent.map(x => x.attachments[0].name)).toEqual(['A.png', 'B.png']);
    act(() => { reject(a); reject(b); });
    expect(api.pendingAttachments.map((x: any) => x.id)).toEqual(['A']);
    expect(api.recoveredComposersRef.current.offer.clientMessageId).toBe(b);
    expect(api.pendingComposerSubmissionsRef.current.size).toBe(0);
    // Only A owns the composer; B remains an actionable offer.
    const entries = Array.from((api.recoveredComposersRef.current as any).entries.values()) as any[];
    expect(entries.map(x => [x.snapshot.attachments[0].id, x.restored])).toEqual([['A', true], ['B', false]]);
    expect(t.root.findAllByProps({ testID: 'composer-recovery' }).length > 0).toBe(true);
    // A normal session_list replaces the roster array (identical IDs); production
    // effect must preserve A and B independently.
    act(() => api.setSessions([{ sessionId: 's1' }]));
    const refreshed = Array.from((api.recoveredComposersRef.current as any).entries.values()) as any[];
    expect(refreshed.map(x => x.snapshot.attachments[0].id)).toEqual(['A', 'B']);
    act(() => api.setSessions([]));
    expect(api.recoveredComposersRef.current.offer.clientMessageId).toBe(a);
    expect(api.recoveredComposersRef.current.offer.attachments[0].id).toBe('A');
    expect(sent).toHaveLength(2);
    act(() => t.unmount());
});
it('split commits control restores A and offers B without replacement', () => {
    const t = mount();
    const a = submitAttachment('A'), b = submitAttachment('B');
    act(() => reject(a));
    act(() => reject(b));
    expect(api.pendingAttachments.map((x: any) => x.id)).toEqual(['A']);
    expect(api.recoveredComposersRef.current.offer.clientMessageId).toBe(b);
    expect(api.recoveredComposersRef.current.offer.attachments[0].id).toBe('B');
    act(() => t.unmount());
});
it('same-batch nonempty draft control guards first restoration synchronously', () => {
    const t = mount();
    draft(t, 'A text');
    act(() => api.handleSendImpl());
    const a = sent[0].options.clientMessageId;
    draft(t, 'B text');
    act(() => api.handleSendImpl());
    const b = sent[1].options.clientMessageId;
    act(() => { reject(a); reject(b); });
    expect(api.inputRef.current.getValue()).toBe('A text');
    expect(api.recoveredComposersRef.current.offer.clientMessageId).toBe(b);
    act(() => t.unmount());
});
it('attachment burst through separate timer callbacks before React commit preserves both submissions', async () => {
    const t = mount();
    const a = submitAttachment('A'), b = submitAttachment('B');
    await act(async () => {
        await new Promise<void>(resolve => {
            setTimeout(() => reject(a), 0);
            setTimeout(() => { reject(b); resolve(); }, 0);
        });
    });
    expect(api.pendingAttachments.map((x: any) => x.id)).toEqual(['A']);
    expect(api.recoveredComposersRef.current.offer.clientMessageId).toBe(b);
    act(() => t.unmount());
});
it('sync external-store notification commits preserve two callbacks batched before commit', () => {
    const t = mount();
    const a = submitAttachment('A'), b = submitAttachment('B');
    act(() => { reject(a); reject(b); });
    expect(api.pendingAttachments.map((x: any) => x.id)).toEqual(['A']);
    expect(api.recoveredComposersRef.current.offer.clientMessageId).toBe(b);
    act(() => t.unmount());
});
// Direct ownership release paths: silent writes deliberately do not enter the
// real-user change handler, and must not leave an empty retained draft behind.
it.each(['paste', 'attachment', 'memory', 'web'])('releases an intentionally cleared restored %s owner before pruning', (kind) => {
    const tree = mount();
    let id: string;
    if (kind === 'attachment')
        id = submitAttachment('keep');
    else {
        draft(tree, kind === 'paste' ? 'PASTE\n'.repeat(30) : 'original');
        act(() => api.handleSendImpl());
        id = sent[0].options.clientMessageId;
    }
    act(() => reject(id));
    expect(api.recoveredComposersRef.current.hasWork).toBe(true);
    if (kind === 'paste')
        act(() => tree.root.findByProps({ testID: 'pasted-text-chip-remove-1' }).props.onPress());
    if (kind === 'attachment')
        act(() => tree.root.findByType(InputBar).props.onRemoveAttachment('keep'));
    if (kind === 'memory' || kind === 'web') {
        draft(tree, kind === 'memory' ? '# saved note' : '& cloud task');
        act(() => expect(api.handleSendImpl()).toBe(true));
    }
    expect(api.inputRef.current.getValue()).toBe('');
    expect(api.recoveredComposersRef.current.hasWork).toBe(false);
    act(() => api.setSessions([]));
    expect(api.recoveredComposersRef.current.offer).toBeNull();
    expect(sent).toHaveLength(1);
    act(() => tree.unmount());
});
it.each([['accepted', true], ['uncertain', true], ['rejected', false]])('never recovers %s with retrySafe=%s', (status, retrySafe) => {
    const tree = mount();
    const id = submitAttachment('keep');
    act(() => reject(id, status as string, retrySafe as boolean));
    expect(api.pendingAttachments).toHaveLength(0);
    expect(api.recoveredComposersRef.current.hasWork).toBe(false);
    expect(sent).toHaveLength(1);
    act(() => tree.unmount());
});
function ackAs(id: string, status: string, delivery: string, retrySafe = false, sid = 's1') {
    const msg = { type: 'input_ack', clientMessageId: id, sessionId: sid, status, delivery, retrySafe, dedupScope: 'process' };
    deliveryState = { ...deliveryState, sessionStates: { ...deliveryState.sessionStates, [sid]: { messages: [], inputDeliveries: applyInputAcknowledgement(deliveryState.sessionStates[sid].inputDeliveries, msg) } } };
    ackStore.setState(deliveryState);
}
// #10088: a queued send keeps its snapshot until its final outcome, against a server that sends one.
const advertiseQueuedOutcome = () => act(() => { deliveryState = { ...deliveryState, serverCapabilities: { queuedOutcomeV1: true } }; ackStore.setState(deliveryState); });
it('a queued send later rejected as not dispatched has its text offered back', () => {
    const tree = mount();
    advertiseQueuedOutcome();
    draft(tree, 'queued original');
    act(() => api.handleSendImpl());
    const id = sent[0].options.clientMessageId;
    act(() => ackAs(id, 'queued', 'queued'));
    expect(api.inputRef.current.getValue()).toBe('');
    expect(api.recoveredComposersRef.current.hasWork).toBe(false);
    act(() => ackAs(id, 'rejected', 'not_dispatched', true));
    expect(api.inputRef.current.getValue()).toBe('queued original');
    expect(sent).toHaveLength(1);
    act(() => tree.unmount());
});
it('a queued send cancelled out of the queue releases its snapshot and offers nothing (#10088)', () => {
    const tree = mount();
    advertiseQueuedOutcome();
    draft(tree, 'queued original');
    act(() => api.handleSendImpl());
    const id = sent[0].options.clientMessageId;
    act(() => ackAs(id, 'queued', 'queued'));
    act(() => { deliveryState = { ...deliveryState, sessionStates: { ...deliveryState.sessionStates, s1: { messages: [], inputDeliveries: cancelInputDelivery(deliveryState.sessionStates.s1.inputDeliveries, id) } } }; ackStore.setState(deliveryState); });
    expect(api.inputRef.current.getValue()).toBe('');
    expect(api.recoveredComposersRef.current.hasWork).toBe(false);
    act(() => ackAs(id, 'rejected', 'not_dispatched', true));
    expect(api.inputRef.current.getValue()).toBe('');
    act(() => tree.unmount());
});
it('against a server that does not advertise queued outcomes, queued releases the snapshot as before', () => {
    const tree = mount();
    draft(tree, 'queued original');
    act(() => api.handleSendImpl());
    const id = sent[0].options.clientMessageId;
    act(() => ackAs(id, 'queued', 'queued'));
    act(() => ackAs(id, 'rejected', 'not_dispatched', true));
    expect(api.inputRef.current.getValue()).toBe('');
    expect(api.recoveredComposersRef.current.hasWork).toBe(false);
    act(() => tree.unmount());
});
it('queued, then a duplicate of the queued send, then rejected: the text is offered back', () => {
    const tree = mount();
    advertiseQueuedOutcome();
    draft(tree, 'queued original');
    act(() => api.handleSendImpl());
    const id = sent[0].options.clientMessageId;
    act(() => ackAs(id, 'queued', 'queued'));
    act(() => ackAs(id, 'duplicate', 'queued'));
    expect(api.recoveredComposersRef.current.hasWork).toBe(false);
    act(() => ackAs(id, 'rejected', 'not_dispatched', true));
    expect(api.inputRef.current.getValue()).toBe('queued original');
    act(() => tree.unmount());
});
it('a queued send that ran is never offered back, even for a stray later rejection', () => {
    const tree = mount();
    advertiseQueuedOutcome();
    draft(tree, 'queued original');
    act(() => api.handleSendImpl());
    const id = sent[0].options.clientMessageId;
    act(() => ackAs(id, 'queued', 'queued'));
    act(() => ackAs(id, 'accepted', 'dispatch_started'));
    act(() => ackAs(id, 'rejected', 'not_dispatched', true));
    expect(api.inputRef.current.getValue()).toBe('');
    expect(api.recoveredComposersRef.current.hasWork).toBe(false);
    act(() => tree.unmount());
});
it('protects a newer asynchronous picker attachment before React commits', async () => {
    const tree = mount();
    draft(tree, 'original');
    act(() => api.handleSendImpl());
    const id = sent[0].options.clientMessageId;
    await act(async () => {
        await api.addAttachment(async () => att('newer'));
        reject(id);
    });
    expect(api.pendingAttachments.map((a: Attachment) => a.id)).toEqual(['newer']);
    expect(api.inputRef.current.getValue()).toBe('');
    expect(api.recoveredComposersRef.current.offer.draft).toBe('original');
    act(() => tree.root.findByType(InputBar).props.onRemoveAttachment('newer'));
    expect(tree.root.findByProps({ accessibilityLabel: 'Restore unsent draft' }).props.disabled).toBe(false);
    act(() => tree.root.findByProps({ accessibilityLabel: 'Restore unsent draft' }).props.onPress());
    expect(api.inputRef.current.getValue()).toBe('original');
    expect(sent).toHaveLength(1);
    act(() => tree.unmount());
});
it('clearing restored A leaves B actionable and never resends automatically', () => {
    const tree = mount();
    const a = submitAttachment('A'), b = submitAttachment('B');
    act(() => { reject(a); reject(b); });
    act(() => tree.root.findByType(InputBar).props.onRemoveAttachment('A'));
    expect(api.recoveredComposersRef.current.offer.clientMessageId).toBe(b);
    expect(tree.root.findByProps({ accessibilityLabel: 'Restore unsent draft' }).props.disabled).toBe(false);
    act(() => tree.root.findByProps({ accessibilityLabel: 'Restore unsent draft' }).props.onPress());
    expect(api.pendingAttachments.map((a: Attachment) => a.id)).toEqual(['B']);
    expect(api.recoveredComposersRef.current.offer).toBeNull();
    expect(sent).toHaveLength(2);
    act(() => tree.unmount());
});
it('removing the visible owner after origin pruning removes its empty offer', () => {
    const tree = mount();
    const id = submitAttachment('A');
    act(() => reject(id));
    act(() => api.setSessions([]));
    expect(api.recoveredComposersRef.current.offer.clientMessageId).toBe(id);
    act(() => tree.root.findByType(InputBar).props.onRemoveAttachment('A'));
    expect(api.recoveredComposersRef.current.hasWork).toBe(false);
    expect(tree.root.findAllByProps({ testID: 'composer-recovery' })).toHaveLength(0);
    act(() => tree.unmount());
});

// #9950 — unsent composer material belongs to the session it was typed in.
describe('per-session composer drafts (#9950)', () => {
    const both = () => act(() => api.setSessions([{ sessionId: 's1' }, { sessionId: 's2' }]));
    const shown = () => api.inputRef.current.getValue();
    it('switching A -> B shows a blank composer, and switching back restores A text, chips and attachments', () => {
        const t = mount();
        both();
        const paste = 'PASTE\n'.repeat(30);
        draft(t, 'draft for A');
        draft(t, 'draft for A ' + paste);
        act(() => api.setPendingAttachments([att('a1')]));
        const blocksA = api.pastedTextBlocks;
        expect(blocksA).toHaveLength(1);
        const textA = shown();
        switchTo('s2');
        expect(shown()).toBe('');
        expect(api.pendingAttachments).toHaveLength(0);
        expect(api.pastedTextBlocks).toHaveLength(0);
        draft(t, 'draft for B');
        act(() => api.setPendingAttachments([att('b1')]));
        switchTo('s1');
        expect(shown()).toBe(textA);
        expect(api.pendingAttachments.map((x: any) => x.id)).toEqual(['a1']);
        expect(api.pastedTextBlocks).toEqual(blocksA);
        switchTo('s2');
        expect(shown()).toBe('draft for B');
        expect(api.pendingAttachments.map((x: any) => x.id)).toEqual(['b1']);
        expect(sent).toHaveLength(0);
        act(() => t.unmount());
    });
    it('Send from B sends only B material to B, and A stays intact', () => {
        const t = mount();
        both();
        draft(t, 'text for A');
        act(() => api.setPendingAttachments([att('a1')]));
        switchTo('s2');
        draft(t, 'text for B');
        act(() => { expect(api.handleSendImpl()).toBe(true); });
        expect(sent).toHaveLength(1);
        expect(sent[0].sessionId).toBe('s2');
        expect(sent[0].text).toBe('text for B');
        expect(sent[0].attachments).toBeUndefined();
        expect(shown()).toBe('');
        switchTo('s1');
        expect(shown()).toBe('text for A');
        expect(api.pendingAttachments.map((x: any) => x.id)).toEqual(['a1']);
        expect(sent).toHaveLength(1);
        act(() => t.unmount());
    });
    it('a sent draft is not resurrected when switching away and back', () => {
        const t = mount();
        both();
        draft(t, 'sent from A');
        act(() => { expect(api.handleSendImpl()).toBe(true); });
        switchTo('s2');
        switchTo('s1');
        expect(shown()).toBe('');
        act(() => t.unmount());
    });
    it('a first switch into a newly created session starts blank and keeps the origin draft', () => {
        const t = mount();
        draft(t, 'draft for A');
        act(() => api.setSessions([{ sessionId: 's1' }, { sessionId: 's2' }]));
        switchTo('s2');
        expect(shown()).toBe('');
        switchTo('s1');
        expect(shown()).toBe('draft for A');
        act(() => t.unmount());
    });
    it('drops the stashed draft of a destroyed session', () => {
        const t = mount();
        both();
        draft(t, 'draft for A');
        switchTo('s2');
        act(() => api.setSessions([{ sessionId: 's2' }]));
        act(() => api.setSessions([{ sessionId: 's1' }, { sessionId: 's2' }]));
        switchTo('s1');
        expect(shown()).toBe('');
        act(() => t.unmount());
    });
    it('rejected send for A while editing B is offered, not forced into B, and restores on A', () => {
        const t = mount();
        both();
        draft(t, 'original A');
        act(() => api.handleSendImpl());
        const id = sent[0].options.clientMessageId;
        switchTo('s2');
        draft(t, 'typing in B');
        act(() => reject(id));
        expect(shown()).toBe('typing in B');
        expect(api.recoveredComposersRef.current.offer.clientMessageId).toBe(id);
        expect(t.root.findByProps({ accessibilityLabel: 'Restore unsent draft' }).props.disabled).toBe(true);
        switchTo('s1');
        expect(shown()).toBe('');
        expect(t.root.findByProps({ accessibilityLabel: 'Restore unsent draft' }).props.disabled).toBe(false);
        act(() => t.root.findByProps({ accessibilityLabel: 'Restore unsent draft' }).props.onPress());
        expect(shown()).toBe('original A');
        switchTo('s2');
        expect(shown()).toBe('typing in B');
        expect(api.recoveredComposersRef.current.offer).toBeNull();
        switchTo('s1');
        expect(shown()).toBe('original A');
        expect(sent).toHaveLength(1);
        act(() => t.unmount());
    });
    it('a recovery-restored draft stays with its session and does not overwrite the other session draft', () => {
        const t = mount();
        both();
        draft(t, 'original A');
        act(() => api.handleSendImpl());
        const id = sent[0].options.clientMessageId;
        act(() => reject(id));
        expect(shown()).toBe('original A');
        switchTo('s2');
        expect(shown()).toBe('');
        draft(t, 'B own');
        switchTo('s1');
        expect(shown()).toBe('original A');
        act(() => api.inputRef.current.clear());
        expect(api.recoveredComposersRef.current.hasWork).toBe(false);
        switchTo('s2');
        expect(shown()).toBe('B own');
        act(() => t.unmount());
    });
    it('a submit after the store switched to B but before the switch effect ran sends nothing', () => {
        const t = mount();
        both();
        draft(t, 'text for A');
        act(() => api.setPendingAttachments([att('a1')]));
        // Store flips to B; this component has not committed the switch yet.
        ackStore.setState({ activeSessionId: 's2' });
        let result: any;
        act(() => { result = api.handleSendImpl(); });
        expect(result).toBe(false);
        expect(sent).toHaveLength(0);
        expect(shown()).toBe('text for A');
        expect(api.pendingAttachments.map((x: any) => x.id)).toEqual(['a1']);
        act(() => t.unmount());
    });
    it('dictation started in A cannot merge into B after a switch', () => {
        const t = mount();
        both();
        draft(t, 'typed in A');
        act(() => api.handleMicPress());
        switchTo('s2');
        draft(t, 'B own');
        expect(stopListeningSpy).toHaveBeenCalled();
        act(() => api.setTranscript('late words from A'));
        expect(shown()).toBe('B own');
        act(() => { expect(api.handleSendImpl()).toBe(true); });
        expect(sent).toHaveLength(1);
        expect(sent[0].sessionId).toBe('s2');
        expect(sent[0].text).toBe('B own');
        expect(sent[0].options.isVoice).toBe(false);
        act(() => t.unmount());
    });
    it('a picker that resolves after a switch lands in the session that opened it', async () => {
        const t = mount();
        both();
        let resolvePicker: (a: Attachment) => void = () => { };
        const pending = new Promise<Attachment>(r => { resolvePicker = r; });
        let done: Promise<void> = Promise.resolve();
        act(() => { done = api.addAttachment(() => pending); });
        switchTo('s2');
        draft(t, 'B own');
        await act(async () => { resolvePicker(att('late')); await done; });
        expect(api.pendingAttachments).toHaveLength(0);
        expect(shown()).toBe('B own');
        switchTo('s1');
        expect(api.pendingAttachments.map((x: any) => x.id)).toEqual(['late']);
        act(() => t.unmount());
    });
    it('a picker that resolves for a destroyed session is discarded', async () => {
        const t = mount();
        both();
        let resolvePicker: (a: Attachment) => void = () => { };
        const pending = new Promise<Attachment>(r => { resolvePicker = r; });
        let done: Promise<void> = Promise.resolve();
        act(() => { done = api.addAttachment(() => pending); });
        switchTo('s2');
        act(() => api.setSessions([{ sessionId: 's2' }]));
        await act(async () => { resolvePicker(att('late')); await done; });
        act(() => api.setSessions([{ sessionId: 's1' }, { sessionId: 's2' }]));
        switchTo('s1');
        expect(api.pendingAttachments).toHaveLength(0);
        act(() => t.unmount());
    });
    it('a removed session is not re-stashed when another session activates later', () => {
        const t = mount();
        both();
        draft(t, 'draft for A');
        act(() => api.setSessions([{ sessionId: 's2' }]));
        switchTo('s2');
        expect(shown()).toBe('');
        act(() => api.setSessions([{ sessionId: 's1' }, { sessionId: 's2' }]));
        switchTo('s1');
        expect(shown()).toBe('');
        act(() => t.unmount());
    });
    it('a speech start still awaiting permission when the session switches never opens the mic', async () => {
        speechHook = () => useSpeechRecognition();
        subscribers.clear(); sent = [];
        deliveryState = { activeSessionId: 's1', sessionStates: { s1: { inputDeliveries: {}, messages: [] }, s2: { inputDeliveries: {}, messages: [] } } };
        let t: any;
        act(() => { ackStore.setState(deliveryState); t = renderer.create(<Host />); });
        both();
        let grant: (v: any) => void = () => { };
        SpeechModule.requestPermissionsAsync.mockReset();
        SpeechModule.start.mockClear();
        SpeechModule.requestPermissionsAsync.mockReturnValue(new Promise(r => { grant = r; }));
        await act(async () => { api.handleMicPress(); });
        switchTo('s2');
        await act(async () => { grant({ granted: true }); await Promise.resolve(); await Promise.resolve(); });
        expect(SpeechModule.start).not.toHaveBeenCalled();
        act(() => t.unmount());
    });
    describe('a start cancelled by a session switch stays cancelled after the next session starts (#9950)', () => {
        const mountReal = () => {
            speechHook = () => useSpeechRecognition();
            subscribers.clear(); sent = [];
            deliveryState = { activeSessionId: 's1', sessionStates: { s1: { inputDeliveries: {}, messages: [] }, s2: { inputDeliveries: {}, messages: [] } } };
            let t: any;
            act(() => { ackStore.setState(deliveryState); t = renderer.create(<Host />); });
            both();
            SpeechModule.requestPermissionsAsync.mockReset();
            SpeechModule.start.mockClear();
            SpeechModule.abort.mockClear();
            return t;
        };
        it('deferred permission: A cancelled, B started, A resolves -> one native start', async () => {
            const t = mountReal();
            let grantA: (v: any) => void = () => { };
            SpeechModule.requestPermissionsAsync
                .mockReturnValueOnce(new Promise(r => { grantA = r; }))
                .mockResolvedValueOnce({ granted: true });
            await act(async () => { api.handleMicPress(); });
            switchTo('s2');
            await act(async () => { api.handleMicPress(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
            expect(SpeechModule.start).toHaveBeenCalledTimes(1);
            await act(async () => { grantA({ granted: true }); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
            expect(SpeechModule.start).toHaveBeenCalledTimes(1);
            expect(SpeechModule.abort).not.toHaveBeenCalled();
            act(() => t.unmount());
        });
        it('deferred language: A cancelled, B started, A resolves -> one native start', async () => {
            const SecureStore = require('expo-secure-store');
            const t = mountReal();
            let langA: (v: any) => void = () => { };
            SpeechModule.requestPermissionsAsync.mockResolvedValue({ granted: true });
            SecureStore.getItemAsync
                .mockImplementationOnce(() => new Promise(r => { langA = r; }))
                .mockImplementationOnce(() => Promise.resolve('fr-FR'));
            await act(async () => { api.handleMicPress(); await Promise.resolve(); await Promise.resolve(); });
            switchTo('s2');
            await act(async () => { api.handleMicPress(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
            expect(SpeechModule.start).toHaveBeenCalledTimes(1);
            await act(async () => { langA('de-DE'); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
            expect(SpeechModule.start).toHaveBeenCalledTimes(1);
            expect(SpeechModule.start.mock.calls[0][0].lang).toBe('fr-FR');
            act(() => t.unmount());
        });
    });
    describe('late native events of the previous session never reach the next one (#9950)', () => {
        const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };
        it('A final result and end after B pressed its mic do not write into B or restart the mic', async () => {
            const handlers: Record<string, (e: any) => void> = {};
            const events = require('expo-speech-recognition').useSpeechRecognitionEvent as jest.Mock;
            events.mockImplementation((name: string, fn: (e: any) => void) => { handlers[name] = fn; });
            speechHook = () => useSpeechRecognition();
            subscribers.clear(); sent = [];
            deliveryState = { activeSessionId: 's1', sessionStates: { s1: { inputDeliveries: {}, messages: [] }, s2: { inputDeliveries: {}, messages: [] } } };
            let t: any;
            act(() => { ackStore.setState(deliveryState); t = renderer.create(<Host />); });
            both();
            SpeechModule.requestPermissionsAsync.mockReset();
            SpeechModule.requestPermissionsAsync.mockResolvedValue({ granted: true });
            SpeechModule.start.mockClear();
            SpeechModule.abort.mockClear();
            await act(async () => { api.handleMicPress(); await flush(); });
            expect(SpeechModule.start).toHaveBeenCalledTimes(1);
            switchTo('s2');
            // The engine reports the stop as an aborted error before its end.
            act(() => handlers.error({ error: 'aborted', message: 'aborted' }));
            await act(async () => { api.handleMicPress(); await flush(); });
            // B waits for A's native end before it starts.
            expect(SpeechModule.start).toHaveBeenCalledTimes(1);
            act(() => handlers.result({ results: [{ transcript: 'A late words' }] }));
            expect(shown()).toBe('');
            await act(async () => { handlers.end({}); await flush(); });
            expect(SpeechModule.start).toHaveBeenCalledTimes(2);
            act(() => handlers.result({ results: [{ transcript: 'B words' }] }));
            expect(shown()).toBe('B words');
            act(() => handlers.end({}));
            act(() => t.unmount());
        });
    });
    it('switching away and back before A end arrives never leaves the mic stuck (#9950)', async () => {
        const handlers: Record<string, (e: any) => void> = {};
        const events = require('expo-speech-recognition').useSpeechRecognitionEvent as jest.Mock;
        events.mockImplementation((name: string, fn: (e: any) => void) => { handlers[name] = fn; });
        speechHook = () => useSpeechRecognition();
        subscribers.clear(); sent = [];
        deliveryState = { activeSessionId: 's1', sessionStates: { s1: { inputDeliveries: {}, messages: [] }, s2: { inputDeliveries: {}, messages: [] } } };
        let t: any;
        act(() => { ackStore.setState(deliveryState); t = renderer.create(<Host />); });
        both();
        SpeechModule.requestPermissionsAsync.mockReset();
        SpeechModule.requestPermissionsAsync.mockResolvedValue({ granted: true });
        SpeechModule.start.mockClear();
        await act(async () => { api.handleMicPress(); for (let i = 0; i < 6; i++) await Promise.resolve(); });
        expect(SpeechModule.start).toHaveBeenCalledTimes(1);
        switchTo('s2');
        act(() => handlers.error({ error: 'aborted', message: 'aborted' }));
        // B asks for the mic, then the user leaves B before A's end arrives.
        await act(async () => { api.handleMicPress(); for (let i = 0; i < 6; i++) await Promise.resolve(); });
        switchTo('s1');
        await act(async () => { handlers.error({ error: 'aborted', message: 'aborted' }); handlers.end({}); for (let i = 0; i < 6; i++) await Promise.resolve(); });
        expect(SpeechModule.start).toHaveBeenCalledTimes(1);
        // The mic is idle: the next press starts rather than stopping.
        await act(async () => { api.handleMicPress(); for (let i = 0; i < 6; i++) await Promise.resolve(); });
        expect(SpeechModule.start).toHaveBeenCalledTimes(2);
        act(() => t.unmount());
    });
    it('a picker result for a stash already at the limit alerts instead of dropping silently', async () => {
        const t = mount();
        both();
        const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => { });
        act(() => api.setPendingAttachments(Array.from({ length: MAX_ATTACHMENTS - 1 }, (_, i) => att('f' + i))));
        let resolvePicker: (a: Attachment) => void = () => { };
        const pending = new Promise<Attachment>(r => { resolvePicker = r; });
        let done: Promise<void> = Promise.resolve();
        act(() => { done = api.addAttachment(() => pending); });
        // A fills up while the picker is still open, then the user leaves A.
        act(() => api.setPendingAttachments(Array.from({ length: MAX_ATTACHMENTS }, (_, i) => att('f' + i))));
        switchTo('s2');
        alert.mockClear();
        await act(async () => { resolvePicker(att('over')); await done; });
        expect(alert).toHaveBeenCalledWith('Limit reached', expect.any(String));
        alert.mockRestore();
        act(() => t.unmount());
    });
    it('a dictated draft keeps its voice flag across A -> B -> A', () => {
        const t = mount();
        both();
        act(() => api.handleMicPress());
        act(() => api.setTranscript('spoken words'));
        expect(shown()).toBe('spoken words');
        switchTo('s2');
        switchTo('s1');
        expect(shown()).toBe('spoken words');
        act(() => { expect(api.handleSendImpl()).toBe(true); });
        expect(sent[0].options.isVoice).toBe(true);
        act(() => t.unmount());
    });
    it('a picker started in A and resolved after A -> B -> A lands once in the live composer', async () => {
        const t = mount();
        both();
        let resolvePicker: (a: Attachment) => void = () => { };
        const pending = new Promise<Attachment>(r => { resolvePicker = r; });
        let done: Promise<void> = Promise.resolve();
        act(() => { done = api.addAttachment(() => pending); });
        switchTo('s2');
        switchTo('s1');
        await act(async () => { resolvePicker(att('late')); await done; });
        expect(api.pendingAttachments.map((x: any) => x.id)).toEqual(['late']);
        switchTo('s2');
        expect(api.pendingAttachments).toHaveLength(0);
        switchTo('s1');
        expect(api.pendingAttachments.map((x: any) => x.id)).toEqual(['late']);
        act(() => t.unmount());
    });
});
