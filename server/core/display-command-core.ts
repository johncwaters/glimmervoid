import type { ParsedCommand } from './cli-spec-core.ts';
import { parseJsonOrNull } from './json-core.ts';

export function displayBody({ positionals: [command, argument, ...extra] }: Extract<ParsedCommand, { kind: 'run' }>): Record<string, unknown> | null {
  if (extra.length > 0) return null;
  if (command === 'clear') return argument === undefined ? { command } : null;
  if (command === 'restore') return argument === undefined ? { command } : { command, stepsBack: Number(argument) };
  if (command !== 'show') return null;
  const display = parseJsonOrNull(argument ?? '');
  if (typeof display !== 'object' || display === null || Array.isArray(display)) return null;
  return { command, ...display };
}
