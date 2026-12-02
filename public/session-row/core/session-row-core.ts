import { API_KEY_PROMPT_KIND, SIGN_IN_PROMPT_KIND, RATE_LIMIT_PROMPT_KIND, CHECK_TERMINAL_PROMPT_KIND } from '#shared/states.ts';
import type { StatusIcon } from '#shared/state-icons.ts';
import { SIGNAL_TIER } from '../../signal-core.ts';
import type { Signal } from '../../signal-core.ts';

const SHELL_LABEL = 'SHELL';
const BOARD_LABEL = 'BOARD';

const STATUS_LABEL_BY_PROMPT_KIND: Readonly<Record<string, string>> = { plan: 'Plan ready', [SIGN_IN_PROMPT_KIND]: 'Needs sign-in', [API_KEY_PROMPT_KIND]: 'API key refused', [RATE_LIMIT_PROMPT_KIND]: 'Rate limited', [CHECK_TERMINAL_PROMPT_KIND]: 'Check Terminal' };

const MERGE_SIGNALS: Readonly<Record<string, Omit<Signal, 'key'>>> = {
  parked: { text: 'PARKED', look: { icon: 'failed', tone: 'danger' }, tier: SIGNAL_TIER.broken },
  merging: { text: 'MERGING', look: { icon: 'queued', tone: 'wait' }, tier: SIGNAL_TIER.waiting },
};

export function promptStatusLabel(pendingPromptKind: string | null, readLimitResetText: (() => string) | null): string | undefined {
  if (pendingPromptKind === null) return undefined;
  if (pendingPromptKind === RATE_LIMIT_PROMPT_KIND && readLimitResetText !== null) return `Limit until ${readLimitResetText()}`;
  return Object.hasOwn(STATUS_LABEL_BY_PROMPT_KIND, pendingPromptKind) ? STATUS_LABEL_BY_PROMPT_KIND[pendingPromptKind] : undefined;
}

export function mergeSignals(mergeStatus: string): Signal[] {
  const mergeSignal = MERGE_SIGNALS[mergeStatus];
  return mergeSignal ? [{ ...mergeSignal, key: 'merge' }] : [];
}

function sessionRowNames(name: string, distinctTaskTitle: string | null, isSplit: boolean): { title: string; task: string } {
  const namesTerminalByTask = isSplit && distinctTaskTitle !== null;
  return { title: namesTerminalByTask ? distinctTaskTitle : name, task: namesTerminalByTask ? name : distinctTaskTitle ?? '' };
}

function attentionPositionText(attentionPosition: number | null): string | null {
  if (attentionPosition === null) return null;
  return attentionPosition === 1 ? 'next up' : `#${attentionPosition} in line`;
}

function attentionTabText(attentionPosition: number | null): string {
  return attentionPosition === null ? '' : String(attentionPosition);
}

function sessionRowAccessibleLabel(parts: { name: string; taskTitle: string | null | undefined; statusLabel: string; ownershipText: string | null; attentionPosition: number | null }): string {
  return [parts.name, parts.taskTitle, parts.statusLabel, parts.ownershipText, attentionPositionText(parts.attentionPosition)].filter(Boolean).join(', ');
}

function boardRowAccessibleLabel(title: string, connectedSessionName: string | null): string {
  return [title, BOARD_LABEL, connectedSessionName].filter((part) => part !== null).join(', ');
}

export type SessionRowGlyphIcon = StatusIcon | 'board';

interface SessionRowStatusChip {
  icon: StatusIcon;
  label: string;
  isMonitoring: boolean;
}

export type SessionRowFacts =
  | {
    variant: 'session';
    name: string;
    taskTitle: string | null;
    isSplit: boolean;
    isShell: boolean;
    state: string;
    chip: SessionRowStatusChip;
    promptLabel: string | undefined;
    pendingPromptKind: string | null;
    ownershipText: string | null;
    attentionPosition: number | null;
    removalReason: string | null;
    closeStartedAt: number | null;
  }
  | { variant: 'board'; title: string; connectedSessionName: string | null; deleteStartedAt: number | null }
  | { variant: 'pill'; name: string; state: string; chip: SessionRowStatusChip; promptLabel: string | undefined; pendingPromptKind: string | null };

interface SessionRowDisplay {
  state: string;
  prompt: string;
  isMonitoring: boolean;
  glyphIcon: SessionRowGlyphIcon;
  statusLabel: string;
  title: string;
  task: string;
  isTaskHidden: boolean;
  accessibleLabel: string;
  attentionTab: string;
  isAttentionTabHidden: boolean;
  isAttentionHead: boolean;
  confirmName: string;
  confirmReason: string;
  isRemovalArmed: boolean;
  closeStartedAt: number | null;
}

const QUIET_ROW_DISPLAY = { attentionTab: '', isAttentionTabHidden: true, isAttentionHead: false, confirmName: '', confirmReason: '', isRemovalArmed: false } as const;

function distinctTaskTitleOf(taskTitle: string | null | undefined, name: string): string | null {
  return taskTitle && taskTitle !== name ? taskTitle : null;
}

function sessionPillAccessibleLabel(name: string, statusLabel: string): string {
  return `Focus session ${name}, ${statusLabel}`;
}

function sessionVariantDisplay(facts: Extract<SessionRowFacts, { variant: 'session' }>): SessionRowDisplay {
  const status = facts.isShell
    ? { state: '', prompt: '', isMonitoring: false, glyphIcon: 'shell' as const, statusLabel: SHELL_LABEL }
    : { state: facts.state, prompt: facts.pendingPromptKind ?? '', isMonitoring: facts.chip.isMonitoring, glyphIcon: facts.chip.icon, statusLabel: facts.promptLabel ?? facts.chip.label };
  const distinctTaskTitle = distinctTaskTitleOf(facts.taskTitle, facts.name);
  const { title, task } = sessionRowNames(facts.name, distinctTaskTitle, facts.isSplit);
  return {
    ...status,
    title,
    task,
    isTaskHidden: distinctTaskTitle === null,
    accessibleLabel: sessionRowAccessibleLabel({ name: facts.name, taskTitle: facts.taskTitle, statusLabel: status.statusLabel, ownershipText: facts.ownershipText, attentionPosition: facts.attentionPosition }),
    attentionTab: attentionTabText(facts.attentionPosition),
    isAttentionTabHidden: facts.attentionPosition === null,
    isAttentionHead: facts.attentionPosition === 1,
    confirmName: facts.removalReason === null ? '' : facts.name,
    confirmReason: facts.removalReason ?? '',
    isRemovalArmed: facts.removalReason !== null,
    closeStartedAt: facts.closeStartedAt,
  };
}

function boardVariantDisplay(facts: Extract<SessionRowFacts, { variant: 'board' }>): SessionRowDisplay {
  return {
    ...QUIET_ROW_DISPLAY,
    state: '',
    prompt: '',
    isMonitoring: false,
    glyphIcon: 'board',
    statusLabel: BOARD_LABEL,
    title: facts.title,
    task: facts.connectedSessionName ?? '',
    isTaskHidden: facts.connectedSessionName === null,
    accessibleLabel: boardRowAccessibleLabel(facts.title, facts.connectedSessionName),
    closeStartedAt: facts.deleteStartedAt,
  };
}

function pillVariantDisplay(facts: Extract<SessionRowFacts, { variant: 'pill' }>): SessionRowDisplay {
  const statusLabel = facts.promptLabel ?? facts.chip.label;
  return {
    ...QUIET_ROW_DISPLAY,
    state: facts.state,
    prompt: facts.pendingPromptKind ?? '',
    isMonitoring: facts.chip.isMonitoring,
    glyphIcon: facts.chip.icon,
    statusLabel,
    title: facts.name,
    task: '',
    isTaskHidden: true,
    accessibleLabel: sessionPillAccessibleLabel(facts.name, statusLabel),
    closeStartedAt: null,
  };
}

export function sessionRowDisplay(facts: SessionRowFacts): SessionRowDisplay {
  if (facts.variant === 'session') return sessionVariantDisplay(facts);
  if (facts.variant === 'board') return boardVariantDisplay(facts);
  return pillVariantDisplay(facts);
}

export function closeStartedAtOf(state: string, closingRowState: string, readPendingCloseStartedAt: () => number | null): number | null {
  return state === closingRowState ? readPendingCloseStartedAt() : null;
}

export function removalReasonOf(state: string, confirmRemoveRowState: string, readArmedRemovalReason: () => string | null): string | null {
  return state === confirmRemoveRowState ? readArmedRemovalReason() : null;
}

export function linksWithoutSplitBoard<Link extends { key: string }>(links: readonly Link[], splitBoardId: string | null): Link[] {
  const splitBoardSignalKey = splitBoardId ? `board:${splitBoardId}` : null;
  return links.filter((link) => link.key !== splitBoardSignalKey);
}

type ConfirmKeyAction = 'trap-tab' | 'keep' | 'none';

export function confirmKeyAction(key: string, isRemovalArmed: boolean): ConfirmKeyAction {
  if (key === 'Tab') return 'trap-tab';
  return key === 'Escape' && isRemovalArmed ? 'keep' : 'none';
}

export function shouldKeepWhenFocusLeaves(isRemovalArmed: boolean, isFocusStayingInItem: boolean, isPageLosingFocus: boolean): boolean {
  return isRemovalArmed && !isFocusStayingInItem && !isPageLosingFocus;
}

export function sessionRowClassName(isPill: boolean, isFocused: boolean): string {
  return ['session-row', isPill ? 'my-pr-session-pill' : '', isFocused ? 'focused' : ''].filter(Boolean).join(' ');
}
