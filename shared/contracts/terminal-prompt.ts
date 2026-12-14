import { z } from 'zod';

export const TERMINAL_PROMPT_SUMMARY_MAX_CHARS = 400;
export const TERMINAL_PROMPT_MAX_OPTIONS = 8;

const TerminalPromptId = z.uuid();
const OptionLabel = z.string().min(1).max(200);

export const TerminalPrompt = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('permission'), promptId: TerminalPromptId, summary: z.string().max(TERMINAL_PROMPT_SUMMARY_MAX_CHARS) }),
  z.strictObject({ kind: z.literal('question'), promptId: TerminalPromptId, question: z.string().min(1).max(1000), options: z.array(OptionLabel).min(1).max(TERMINAL_PROMPT_MAX_OPTIONS) }),
]);
export type TerminalPrompt = z.infer<typeof TerminalPrompt>;

export const TerminalPromptAnswer = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.enum(['approve', 'deny', 'close']) }),
  z.strictObject({ kind: z.literal('option'), optionIndex: z.number().int().min(0).max(TERMINAL_PROMPT_MAX_OPTIONS - 1), label: OptionLabel }),
]);
export type TerminalPromptAnswer = z.infer<typeof TerminalPromptAnswer>;

export const AnsweredTerminalPrompt = z.object({ promptId: TerminalPromptId, answer: TerminalPromptAnswer });
