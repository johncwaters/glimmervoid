import { API_KEY_PROMPT_KIND, SIGN_IN_PROMPT_KIND, RATE_LIMIT_PROMPT_KIND, CHECK_TERMINAL_PROMPT_KIND } from '#shared/states.ts';
import { SIGNAL_TIER } from '../../signal-core.ts';
import type { Signal } from '../../signal-core.ts';

export const SHELL_LABEL = 'SHELL';
export const BOARD_LABEL = 'BOARD';

const STATUS_LABEL_BY_PROMPT_KIND: Readonly<Record<string, string>> = { plan: 'Plan ready', [SIGN_IN_PROMPT_KIND]: 'Needs sign-in', [API_KEY_PROMPT_KIND]: 'API key refused', [RATE_LIMIT_PROMPT_KIND]: 'Rate limited', [CHECK_TERMINAL_PROMPT_KIND]: 'Check Terminal' };

const MERGE_SIGNALS: Readonly<Record<string, Omit<Signal, 'key'>>> = {
  parked: { text: 'PARKED', look: { icon: 'failed', tone: 'danger' }, tier: SIGNAL_TIER.broken },
  merging: { text: 'MERGING', look: { icon: 'queued', tone: 'wait' }, tier: SIGNAL_TIER.waiting },
};

export function promptStatusLabel(pendingPromptKind: string | null, readLimitResetText: (() => string) | null): string | undefined {
  if (pendingPromptKind === null) return undefined;
  if (pendingPromptKind === RATE_LIMIT_PROMPT_KIND && readLimitResetText !== null) return `Limit until ${readLimitResetText()}`;
  return STATUS_LABEL_BY_PROMPT_KIND[pendingPromptKind];
}

export function mergeSignals(mergeStatus: string): Signal[] {
  const mergeSignal = MERGE_SIGNALS[mergeStatus];
  return mergeSignal ? [{ ...mergeSignal, key: 'merge' }] : [];
}

export function sessionRowNames(name: string, distinctTaskTitle: string | null, isSplit: boolean): { title: string; task: string } {
  const namesTerminalByTask = isSplit && distinctTaskTitle !== null;
  return { title: namesTerminalByTask ? distinctTaskTitle : name, task: namesTerminalByTask ? name : distinctTaskTitle ?? '' };
}

function attentionPositionText(attentionPosition: number | null): string | null {
  if (attentionPosition === null) return null;
  return attentionPosition === 1 ? 'next up' : `#${attentionPosition} in line`;
}

export function attentionTabText(attentionPosition: number | null): string {
  return attentionPosition === null ? '' : String(attentionPosition);
}

export function sessionRowAccessibleLabel(parts: { name: string; taskTitle: string | null | undefined; statusLabel: string; ownershipText: string | null; attentionPosition: number | null; hasUnseenAnswer: boolean }): string {
  return [parts.name, parts.taskTitle, parts.statusLabel, parts.ownershipText, attentionPositionText(parts.attentionPosition), parts.hasUnseenAnswer ? 'answered for you' : ''].filter(Boolean).join(', ');
}

export function boardRowAccessibleLabel(title: string, connectedSessionName: string | null): string {
  return [title, BOARD_LABEL, connectedSessionName].filter((part) => part !== null).join(', ');
}
