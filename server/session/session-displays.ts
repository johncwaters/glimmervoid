import { clock } from '../../shared/clock.ts';
import type { AgentDisplayReply, AgentDisplayRequest, SessionDisplayState } from '../../shared/contracts/session-displays.ts';

interface SessionDisplaysDependencies {
  broadcastControl: (message: Record<string, unknown>) => void;
  isSessionLive: (sessionId: string) => boolean;
  now?: () => number;
}

const EMPTY_STATE: SessionDisplayState = { display: null, closedAt: null };

export function createSessionDisplays({ broadcastControl, isSessionLive, now = clock.nowMs }: SessionDisplaysDependencies) {
  const stateBySessionId = new Map<string, SessionDisplayState>();

  function stateOf(sessionId: string): SessionDisplayState {
    return stateBySessionId.get(sessionId) ?? EMPTY_STATE;
  }

  function store(sessionId: string, state: SessionDisplayState): void {
    if (state.display === null && state.closedAt === null) stateBySessionId.delete(sessionId);
    if (state.display !== null || state.closedAt !== null) stateBySessionId.set(sessionId, state);
    broadcastControl({ type: 'session-displays-changed', id: sessionId, ...state });
  }

  function handle(sessionId: string, request: AgentDisplayRequest): AgentDisplayReply {
    const previous = stateOf(sessionId);
    if (request.command === 'clear') {
      if (previous.display === null) return { ok: true, note: 'this session shows no display' };
      store(sessionId, { ...previous, display: null });
      return { ok: true, note: 'cleared the display of this session' };
    }
    if (!isSessionLive(sessionId)) return { ok: true, note: 'this session was removed, so no display is shown' };
    store(sessionId, { ...previous, display: { title: request.title, root: request.root, elements: request.elements, postedAt: now() } });
    const verb = previous.display === null ? 'showed the display' : 'replaced the display';
    return { ok: true, note: `${verb} in the Display pane beside this session in Focus; show again to replace the whole view, or clear it when it no longer helps` };
  }

  function close(sessionId: string, shownAt: number): void {
    const previous = stateOf(sessionId);
    const closedAt = Math.max(Math.min(shownAt, now()), previous.closedAt ?? 0);
    const isDisplayNewer = previous.display !== null && previous.display.postedAt > closedAt;
    store(sessionId, { display: isDisplayNewer ? previous.display : null, closedAt });
  }

  function forget(sessionId: string): void {
    if (!stateBySessionId.has(sessionId)) return;
    store(sessionId, EMPTY_STATE);
  }

  return {
    handle,
    close,
    forget,
    snapshotMessage: () => ({ type: 'session-displays-snapshot', sessions: Object.fromEntries(stateBySessionId) }),
  };
}

export type SessionDisplays = ReturnType<typeof createSessionDisplays>;
