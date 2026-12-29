import type { TraceRecord } from '../../shared/contracts/trace.ts';

export const SESSION_TRANSFER_MAX_BUNDLE_BYTES = 1_000_000;
const SESSION_TRANSFER_TRANSCRIPT_MAX_CHARS = 8_000;
const SINGLE_TURN_MAX_CHARS = 2_000;

interface HandoffTurn {
  role: 'User' | 'Assistant';
  text: string;
}

function clipTurnText(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= SINGLE_TURN_MAX_CHARS) return trimmed;
  return `${trimmed.slice(0, SINGLE_TURN_MAX_CHARS)}...`;
}

function extractHandoffTurns(records: readonly TraceRecord[]): HandoffTurn[] {
  const turns: HandoffTurn[] = [];
  for (const record of records) {
    if (record.kind !== 'prompt' && record.kind !== 'assistant') continue;
    const text = clipTurnText(record.text);
    if (text.length === 0) continue;
    turns.push({ role: record.kind === 'prompt' ? 'User' : 'Assistant', text });
  }
  return turns;
}

function recentTurnsWithinBudget(turns: readonly HandoffTurn[], maxChars: number): string[] {
  const selected: string[] = [];
  let usedChars = 0;
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const line = `${turns[index].role}: ${turns[index].text}`;
    if (selected.length > 0 && usedChars + line.length + 2 > maxChars) break;
    selected.push(line);
    usedChars += line.length + 2;
  }
  selected.reverse();
  return selected;
}

export function buildTransferHandoffPrompt(records: readonly TraceRecord[], sourceHost: string | null): string | null {
  const turns = extractHandoffTurns(records);
  if (turns.length === 0) return null;
  const excerpt = recentTurnsWithinBudget(turns, SESSION_TRANSFER_TRANSCRIPT_MAX_CHARS).join('\n\n');
  const origin = sourceHost ? `from ${sourceHost}` : 'from another device';
  return [
    `This session was moved ${origin}. The git branch, unpushed commits, and any uncommitted changes from that worktree have been restored here.`,
    'Continue helping with the task below. Check git status and local files if needed, and do not recap unless asked.',
    '',
    'Recent conversation before the move:',
    excerpt,
  ].join('\n');
}
