import { useEffect, useRef, useState } from 'react';
import { SESSION_NAME_MAX_LENGTH } from '@chroxy/protocol';
import { nextMessageId, utf16Prefix } from '@chroxy/store-core';
import { useConnectionLifecycleStore } from '../store/connection-lifecycle';
import { watchCreateReply } from '../store/imperative-callbacks';
import type { SessionInfo } from '../store/types';

type Outcome = 'created' | 'declined' | 'listed' | 'unknown';
export type StdinRecoveryRequest = { label: string; status: 'pending' | Outcome };
type Pending = { cancel: () => void; checkList?: (list: SessionInfo[]) => void };

// Give each attempt a recognizable prefix even when a tab truncates the name.
export function useStdinRecovery(sessions: SessionInfo[], session?: SessionInfo) {
  const [requests, setRequests] = useState<(StdinRecoveryRequest & { sessionId: string })[]>([]);
  const pending = useRef(new Map<string, Pending>());
  const nextNumber = useRef(1);
  const request = requests.find(r => r.sessionId === session?.sessionId);
  const folder = session?.worktree ? session.repoCwd : session?.cwd;
  const cwd = folder?.trim() && !(session?.worktree && folder === session.cwd) ? folder : undefined;

  useEffect(() => {
    const attempts = pending.current;
    return () => attempts.forEach(attempt => attempt.cancel());
  }, []);

  useEffect(() => {
    for (const [id, attempt] of pending.current) {
      if (!sessions.some(s => s.sessionId === id)) attempt.cancel();
      else attempt.checkList?.(sessions);
    }
    setRequests(prev => {
      const current = prev.filter(r => sessions.some(s => s.sessionId === r.sessionId));
      return current.length === prev.length ? prev : current;
    });
  }, [sessions]);

  function start(send: (name: string, cwd: string, requestId: string) => boolean) {
    if (!session || !cwd || pending.current.has(session.sessionId)) return;
    const { sessionId } = session;
    let label: string;
    do {
      label = `New ${nextNumber.current++}`;
    } while (sessions.some(s => s.name.trim().toLowerCase().startsWith(label.toLowerCase())));
    const name = utf16Prefix(`${label} — ${session.name.trim() || 'Session'}`, SESSION_NAME_MAX_LENGTH);

    // Register before sending so even an immediate reply or double tap is safe.
    const requestId = nextMessageId('recovery');
    const finish = (status: Outcome) => {
      if (pending.current.get(sessionId) !== attempt) return;
      attempt.cancel();
      setRequests(prev => prev.map(r => r.sessionId === sessionId ? { ...r, status } : r));
    };
    const unsubscribe = watchCreateReply(requestId, finish);
    const timer = setTimeout(() => finish('unknown'), 15_000);
    const attempt: Pending = {
      cancel: () => {
        clearTimeout(timer);
        unsubscribe();
        pending.current.delete(sessionId);
      },
    };
    // Older servers ignore the ID. A switch alone can be an unrelated re-home.
    if (!useConnectionLifecycleStore.getState().serverCapabilities.createRequestIdV1) {
      const seen = new Set(sessions.map(s => s.sessionId));
      attempt.checkList = list => {
        for (const s of list) {
          if (s.sessionId && !seen.has(s.sessionId) && s.name === name) return finish('listed');
          seen.add(s.sessionId);
        }
      };
    }
    pending.current.set(sessionId, attempt);
    setRequests(prev => [
      ...prev.filter(r => r.sessionId !== sessionId),
      { sessionId, label, status: 'pending' },
    ]);
    if (send(name, cwd, requestId) === false) {
      attempt.cancel();
      setRequests(prev => prev.filter(r => r.sessionId !== sessionId));
      return false;
    }
  }

  return { available: !!cwd, request, start };
}
