import { clock } from '../../shared/clock.ts';
import { DISPLAY_LIMITS } from '../../shared/contracts/session-displays.ts';
import type { AgentDisplayReply, AgentDisplayRequest, SessionDisplay } from '../../shared/contracts/session-displays.ts';

interface SessionDisplaysDependencies {
  broadcastControl: (message: Record<string, unknown>) => void;
  isSessionLive: (sessionId: string) => boolean;
  now?: () => number;
}


export function createSessionDisplays({ broadcastControl, isSessionLive, now = clock.nowMs }: SessionDisplaysDependencies) {
  const displaysBySessionId = new Map<string, SessionDisplay[]>();

  function announce(sessionId: string): void {
    broadcastControl({ type: 'session-displays-changed', id: sessionId, displays: displaysBySessionId.get(sessionId) ?? [] });
  }

  function clear(sessionId: string, displayId: string | undefined): AgentDisplayReply {
    const displays = displaysBySessionId.get(sessionId) ?? [];
    const kept = displayId === undefined ? [] : displays.filter((display) => display.id !== displayId);
    if (kept.length === displays.length) return { ok: true, note: displayId === undefined ? 'this session shows no displays' : `this session shows no display ${displayId}` };
    if (kept.length === 0) displaysBySessionId.delete(sessionId);
    if (kept.length > 0) displaysBySessionId.set(sessionId, kept);
    announce(sessionId);
    return { ok: true, note: displayId === undefined ? 'cleared every display of this session' : `cleared display ${displayId}` };
  }

  function handle(sessionId: string, request: AgentDisplayRequest): AgentDisplayReply {
    if (request.command === 'clear') return clear(sessionId, request.id);
    if (!isSessionLive(sessionId)) return { ok: true, note: 'this session was removed, so no display is shown' };
    const posted: SessionDisplay = { id: request.id, title: request.title, blocks: request.blocks, postedAt: now() };
    const previous = displaysBySessionId.get(sessionId) ?? [];
    const isReplacing = previous.some((display) => display.id === request.id);
    const others = previous.filter((display) => display.id !== request.id);
    const kept = [posted, ...others].slice(0, DISPLAY_LIMITS.displaysPerSession);
    const evictedIds = others.slice(DISPLAY_LIMITS.displaysPerSession - 1).map((display) => display.id);
    displaysBySessionId.set(sessionId, kept);
    announce(sessionId);
    const verb = isReplacing ? 'replaced' : 'showed';
    const evictionNote = evictedIds.length > 0 ? `; a session shows at most ${DISPLAY_LIMITS.displaysPerSession} displays, so the oldest, ${evictedIds.join(', ')}, was removed` : '';
    return { ok: true, note: `${verb} display ${request.id} in the Display pane beside this session in Focus${evictionNote}; show the same id again to replace it, or clear it when it no longer helps` };
  }

  function forget(sessionId: string): void {
    if (!displaysBySessionId.delete(sessionId)) return;
    announce(sessionId);
  }

  return {
    handle,
    forget,
    snapshotMessage: () => ({ type: 'session-displays-snapshot', sessions: Object.fromEntries(displaysBySessionId) }),
  };
}

export type SessionDisplays = ReturnType<typeof createSessionDisplays>;
