import { SHELL_AGENT_ID } from '../session-card/agent-core.ts';
import { sessionRowDisplay } from '../session-row/core/session-row-core.ts';
import type { stateChip } from '../dom-helpers.ts';
import { isLastKnown } from './machines-core.ts';
import type { RemoteRowView } from './machines-core.ts';

export function remoteRowDisplay({ session, mark, isOwned }: RemoteRowView, chip: ReturnType<typeof stateChip>) {
  const display = sessionRowDisplay({
    variant: 'session',
    name: session.name,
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
  const isStale = isLastKnown(mark);
  const spokenState = isStale ? `${display.title}, last known` : display.accessibleLabel;
  return {
    agent: session.agent,
    title: display.title,
    glyphIcon: display.glyphIcon === 'board' ? chip.icon : display.glyphIcon,
    state: isStale ? undefined : display.state,
    isMonitoring: !isStale && display.isMonitoring,
    lastKnown: isStale ? '' : undefined,
    statusLabel: isStale ? '' : display.statusLabel,
    accessibleLabel: [spokenState, `on ${mark.name}`, mark.stateText].filter(Boolean).join(', '),
    needsOperator: !isStale && session.needsOperator ? '' : undefined,
    owned: isOwned ? '' : undefined,
  };
}
