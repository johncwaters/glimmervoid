import type { ParsedCommand } from './cli-spec-core.ts';
import { parseJsonOrNull } from './json-core.ts';
import { withoutControlCharacters } from '../../shared/lane-report-core.ts';
import { maskSecrets } from '../../shared/secret-patterns.ts';

export function displayBody({ positionals: [command, argument, ...extra] }: Extract<ParsedCommand, { kind: 'run' }>): Record<string, unknown> | null {
  if (extra.length > 0) return null;
  if (command === 'clear') return argument === undefined ? { command } : null;
  if (command === 'restore') return argument === undefined ? { command } : { command, stepsBack: Number(argument) };
  if (command !== 'show') return null;
  const display = parseJsonOrNull(argument ?? '');
  if (typeof display !== 'object' || display === null || Array.isArray(display)) return null;
  return { command, ...display };
}

interface DisplayAnswerDeliveryInput {
  title: string;
  prompt?: string;
  choices: readonly string[];
  note?: string;
  deliveredSecretValues?: readonly string[];
}

const C0_AND_C1_CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]+/g;

export function formatDisplayAnswerDelivery({ title, prompt, choices, note, deliveredSecretValues = [] }: DisplayAnswerDeliveryInput): string {
  const clean = (value: string): string => maskSecrets(withoutControlCharacters(value).replace(C0_AND_C1_CONTROL_CHARS, '').trim(), deliveredSecretValues);
  const heading = prompt ? clean(prompt) : clean(title);
  const picked = choices.map(clean).join(', ');
  const cleanedNote = note ? clean(note) : '';
  const lines = [`Display answer (${heading}): ${picked}`];
  if (cleanedNote.length > 0) lines.push(`Note: ${cleanedNote}`);
  return lines.join('\n');
}
