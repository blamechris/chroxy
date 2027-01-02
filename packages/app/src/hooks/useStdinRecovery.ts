import { useEffect, useRef, useState } from 'react';
import { SESSION_NAME_MAX_LENGTH } from '@chroxy/protocol';
import { utf16Prefix } from '@chroxy/store-core';
import type { SessionInfo } from '../store/types';

type Request = { sessionId: string; label: string; pending: boolean };

// A create send has no correlated reply on mobile. Give each attempt a
// recognizable prefix even when a one-line tab truncates the original name.
export function useStdinRecovery(sessions: SessionInfo[], session?: SessionInfo) {
  const [requests, setRequests] = useState<Request[]>([]);
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const nextNumber = useRef(1);
  const request = requests.find(r => r.sessionId === session?.sessionId);
  const folder = session?.worktree ? session.repoCwd : session?.cwd;
  const cwd = folder?.trim() && !(session?.worktree && folder === session.cwd) ? folder : undefined;

  useEffect(() => {
    const pending = timers.current;
    return () => {
      pending.forEach(timer => clearTimeout(timer));
      pending.clear();
    };
  }, []);

  function start(send: (name: string, cwd: string) => boolean) {
    if (!session || !cwd || timers.current.has(session.sessionId)) return;
    const { sessionId } = session;
    let label: string;
    do {
      label = `New ${nextNumber.current++}`;
    } while (sessions.some(s => s.name.trim().toLowerCase().startsWith(label.toLowerCase())));
    const name = utf16Prefix(`${label} — ${session.name.trim() || 'Session'}`, SESSION_NAME_MAX_LENGTH);

    // Lock before sending, including a second tap in the same render. Only
    // this source's inline notice can change when the retry window expires.
    const timer = setTimeout(() => {
      timers.current.delete(sessionId);
      setRequests(prev => prev.map(r => r.sessionId === sessionId ? { ...r, pending: false } : r));
    }, 15_000);
    timers.current.set(sessionId, timer);
    if (send(name, cwd) === false) {
      clearTimeout(timer);
      timers.current.delete(sessionId);
      return false;
    }
    setRequests(prev => [
      ...prev.filter(r => r.sessionId !== sessionId && sessions.some(s => s.sessionId === r.sessionId)),
      { sessionId, label, pending: true },
    ]);
  }

  return { available: !!cwd, request, start };
}
