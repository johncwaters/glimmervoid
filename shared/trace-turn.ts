import type { TraceRecord } from './contracts/trace.ts';

const TYPED_COMMAND_NAME_PATTERN = /^\s*(?:<command-message>[\s\S]*?)?<command-name>([^<\r\n]+)<\/command-name>/;
const TYPED_COMMAND_ARGS_PATTERN = /<command-args>([\s\S]*?)(?:<\/command-args>|$)/;

interface TypedSlashCommand {
  name: string;
  args: string;
}

export function parseTypedSlashCommand(text: string): TypedSlashCommand | null {
  const nameMatch = TYPED_COMMAND_NAME_PATTERN.exec(text);
  const name = nameMatch?.[1]?.trim();
  if (!name) return null;
  const argsMatch = TYPED_COMMAND_ARGS_PATTERN.exec(text);
  const args = argsMatch?.[1]?.trim() ?? '';
  return { name, args };
}

export function isTypedSlashCommandText(text: string): boolean {
  return parseTypedSlashCommand(text) !== null;
}

export function opensOperatorTurn(record: TraceRecord): boolean {
  if (record.agentId !== undefined) return false;
  if (record.kind === 'prompt') return true;
  return record.kind === 'expansion' && record.toolUseId === undefined && record.midTurn !== true;
}
