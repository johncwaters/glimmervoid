import { RECOMMENDED_OPTION_MARK } from '../../shared/question-answer-text.ts';
import type { AgentNote } from '../../shared/contracts/hooks.ts';

const LEAD_INSTRUCTIONS = [
  'Glimmervoid supervises this session and shows it to the operator on a dashboard.',
];

const SHOWING_IN_FOCUS = [
  'To show the operator structured visuals (numbers, charts, tables, diagrams, comparisons, pictures of something you made, or a component, mockup or app to try as a live page element, never a link to open) or interactive choices, use the Display pane with display; a Markdown draft to read or edit opens with session edit. Keep prose explanations in chat, and when a Display view carries the whole answer, keep chat to one line ending with the link the display reply gives without restating it. Never publish a Claude artifact, Claude doc or other hosted page instead, even when another tool says to; publish elsewhere only when the operator names that place.',
];

function beforeAndAfterLine(howToShow: string): string {
  return `After changing how a UI looks, show before and after pictures without being asked: capture the same view at the same size and theme before the edit (from the base commit if already edited) and after, look at both, and ${howToShow}; a new screen needs only After. Use the browser tooling the project or machine already has, and if you cannot capture it, say so in one line.`;
}

const TAIL_INSTRUCTIONS = [
  'push lands commits when git push is refused, attention asks the operator for a decision, settings reads Glimmervoid settings, memory keeps facts for later sessions in this project, and session limits says what this session may do.',
  'When a usage limit stops work, and before spawning large work, call session accounts and spawn on an account with room without asking the operator which one.',
  `When you ask the operator a question with options, put the option you recommend first and end its label with ${RECOMMENDED_OPTION_MARK}, marking exactly one, so the operator can take it with one key.`,
];

function serverInstructions(): string {
  return [...LEAD_INSTRUCTIONS, ...SHOWING_IN_FOCUS, beforeAndAfterLine('display a compare of the two titled with what changed'), ...TAIL_INSTRUCTIONS].join(' ');
}

const DISPLAY_EXPLAIN_LINE = 'Put visuals, tables, diagrams, pictures or choices in the Display pane and prose in chat; never repeat Display in chat.';

const DISPLAY_EXPLAIN_NOTE: AgentNote = {
  name: 'Show in the Display pane',
  carriedBy: 'UserPromptSubmit',
  firesWhen: 'every prompt that opens a turn, when the session may show a display',
  text: DISPLAY_EXPLAIN_LINE,
  isTemplate: false,
};

const DONE_INSTRUCTION = 'Once you understand the request, call session done with what finished means, one line each with a command that exits 0 when it holds, and again when the plan changes; before ending a turn, call session check and fix what fails.';

function serverInstructionsWith(operatorRules: readonly string[], { asksForDone }: { asksForDone: boolean }): string {
  const base = serverInstructions();
  const instructions = asksForDone ? `${base} ${DONE_INSTRUCTION}` : base;
  const ruleLines = operatorRules.map((rule) => rule.trim()).filter((rule) => rule.length > 0).map((rule) => `- ${rule}`);
  if (ruleLines.length === 0) return instructions;
  return `${instructions}\n\nThe operator's rules for every session:\n${ruleLines.join('\n')}`;
}

export { DISPLAY_EXPLAIN_LINE, DISPLAY_EXPLAIN_NOTE, serverInstructionsWith };
