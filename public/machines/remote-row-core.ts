import { SHELL_AGENT_ID } from '../session-card/agent-core.ts';
import { sessionRowDisplay } from '../session-row/core/session-row-core.ts';
import type { stateChip } from '../dom-helpers.ts';
import type { RemoteRowModel } from './machines-core.ts';

export function remoteRowDisplay({ session, isLastKnown, isOwned }: RemoteRowModel, chip: ReturnType<typeof stateChip>) {
  const display = sessionRowDisplay({
    variant: 'session',
    name: session.name,
    taskTitle: session.taskTitle,
    isShell: session.agent === SHELL_AGENT_ID,
    state: session.state,
    chip,
    promptLabel: undefined,
    pendingPromptKind: null,
    ownershipText: null,
    attentionPosition: null,
    removalReason: null,
    closeStartedAt: null,
  });
  return {
    agent: session.agent,
    title: display.title,
    glyphIcon: display.glyphIcon === 'board' ? chip.icon : display.glyphIcon,
    state: isLastKnown ? undefined : display.state,
    lastKnownState: isLastKnown ? display.state : undefined,
    statusLabel: isLastKnown ? '' : display.statusLabel,
    accessibleLabel: isLastKnown ? `${display.title}, last known` : display.accessibleLabel,
    needsOperator: !isLastKnown && session.needsOperator ? '' : undefined,
    owned: isOwned ? '' : undefined,
  };
}
