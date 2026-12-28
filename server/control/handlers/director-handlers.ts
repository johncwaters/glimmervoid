import type { ClientMessageOf } from '../../../shared/contracts/control-messages.ts';
import type { ControlContext } from '../control-context.ts';
import type { ControlHandlerGroup, ControlHandlerTable } from '../core/control-dispatch-core.ts';
import type { DirectorWiring } from '../../director/director-wiring.ts';

type ControlSocket = Parameters<ControlContext['replyApplied']>[0];

interface DirectorHandlerDeps {
  director?: Pick<DirectorWiring, 'getSnapshot' | 'decideProposal' | 'scanLessons' | 'mutateLesson' | 'resetSession'> | null;
}

function createDirectorHandlers(context: ControlContext, deps: DirectorHandlerDeps): ControlHandlerGroup {
  const { replyApplied } = context;
  const director = deps.director ?? null;

  function unavailableReply(ws: ControlSocket, message: Parameters<ControlContext['replyApplied']>[1]) {
    replyApplied(ws, message, 'director-action-result', { ok: false, error: 'Director is unavailable.' });
  }

  const handlers = {
    'director-decide-proposal': async (message: ClientMessageOf<'director-decide-proposal'>, ws: ControlSocket) => {
      if (!director) return unavailableReply(ws, message);
      const outcome = await director.decideProposal({
        proposalId: message.proposalId,
        decision: message.decision,
        editedPrompt: message.editedPrompt,
        lessonNote: message.lessonNote,
      });
      replyApplied(ws, message, 'director-action-result', { ...outcome });
    },
    'director-scan-lessons': async (message: ClientMessageOf<'director-scan-lessons'>, ws: ControlSocket) => {
      if (!director) return unavailableReply(ws, message);
      const outcome = await director.scanLessons(message.sessionIds);
      replyApplied(ws, message, 'director-action-result', { ...outcome });
    },
    'director-lesson': async (message: ClientMessageOf<'director-lesson'>, ws: ControlSocket) => {
      if (!director) return unavailableReply(ws, message);
      const outcome = await director.mutateLesson({
        action: message.action,
        id: message.id,
        scope: message.scope,
        projectPath: message.projectPath,
        text: message.text,
        enabled: message.enabled,
      });
      replyApplied(ws, message, 'director-action-result', { ...outcome });
    },
    'director-reset-session': async (message: ClientMessageOf<'director-reset-session'>, ws: ControlSocket) => {
      if (!director) return unavailableReply(ws, message);
      const outcome = await director.resetSession(message.sessionId);
      replyApplied(ws, message, 'director-action-result', { ...outcome });
    },
  } satisfies ControlHandlerTable;

  return {
    connectFrames: director ? () => [{ type: 'director-state', snapshot: director.getSnapshot() }] : undefined,
    handlers,
  };
}

export { createDirectorHandlers };
