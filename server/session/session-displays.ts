import { clock } from '../../shared/clock.ts';
import type { AgentDisplayReply, AgentDisplayRequest, SessionDisplay } from '../../shared/contracts/session-displays.ts';

interface SessionDisplaysDependencies {
  broadcastControl: (message: Record<string, unknown>) => void;
  isSessionLive: (sessionId: string) => boolean;
  now?: () => number;
}

export function createSessionDisplays({ broadcastControl, isSessionLive, now = clock.nowMs }: SessionDisplaysDependencies) {
  const displayBySessionId = new Map<string, SessionDisplay>();

  function announce(sessionId: string): void {
    broadcastControl({ type: 'session-displays-changed', id: sessionId, display: displayBySessionId.get(sessionId) ?? null });
  }

  function handle(sessionId: string, request: AgentDisplayRequest): AgentDisplayReply {
    if (request.command === 'clear') {
      if (!displayBySessionId.delete(sessionId)) return { ok: true, note: 'this session shows no display' };
      announce(sessionId);
      return { ok: true, note: 'cleared the display of this session' };
    }
    if (!isSessionLive(sessionId)) return { ok: true, note: 'this session was removed, so no display is shown' };
    const isReplacing = displayBySessionId.has(sessionId);
    displayBySessionId.set(sessionId, { title: request.title, root: request.root, elements: request.elements, postedAt: now() });
    announce(sessionId);
    const verb = isReplacing ? 'replaced the display' : 'showed the display';
    return { ok: true, note: `${verb} in the Display pane beside this session in Focus; show again to replace the whole view, or clear it when it no longer helps` };
  }

  function forget(sessionId: string): void {
    if (!displayBySessionId.delete(sessionId)) return;
    announce(sessionId);
  }

  return {
    handle,
    forget,
    snapshotMessage: () => ({ type: 'session-displays-snapshot', sessions: Object.fromEntries(displayBySessionId) }),
  };
}

export type SessionDisplays = ReturnType<typeof createSessionDisplays>;
