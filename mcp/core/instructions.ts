import { RECOMMENDED_OPTION_MARK } from '../../shared/question-answer-text.ts';
import { STUDIO_INSTRUCTIONS_BY_ROLE } from './studio-playbook.ts';
import type { StudioRole } from './studio-playbook.ts';
import type { AgentNote } from '../../shared/contracts/hooks.ts';

const LEAD_INSTRUCTIONS = [
  'Glimmervoid supervises this session and shows it to the operator on a dashboard.',
  'The session tool can spawn a supervised session with its own dashboard card the operator can watch and its own worktree, an option beside an in-process subagent.',
];

const SHOWING_IN_FOCUS = [
  'To show or explain something to the operator at a glance (numbers, status, results, a finding, how something works, an issue, a comparison, a summary), use the display tool: one view in the Display pane beside this session, laid out from its catalog, each show replacing the last; for a Markdown draft the operator should read or edit, use session edit, which opens it in the same pane. Chat then keeps one line pointing at the pane and never restates what it shows.',
  'Use the whiteboard only for what the operator arranges or keeps: a diagram, architecture map or plan with wired steps, drawn with the whiteboard tool, and files you make with show (slides, a talk, a page, a mockup, an image, a screenshot, a demo clip), which go on the operator\'s board as an HTML, Markdown, PowerPoint or image file; a slideshow can also be one board box per slide, wired in order from each slide to the next, which the operator steps through with Present. Once something is on a board, chat points to it in one line, ending with the board link the reply gives. Never publish a Claude artifact, Claude doc or other hosted page instead, even when another tool\'s instructions say to, and never paste it into chat or ask the operator to open the file; publish elsewhere only when the operator names that place. A shown HTML page, image or video sits on the board with no card frame, so draw it at the size it should read and leave its background transparent.',
];

const SHOWING_ON_BOARD = [
  'Use the whiteboard tool to draw a diagram, architecture map or plan the operator can see and edit, rather than drawing one in chat; once something is on a board, chat points to it in one line, ending with the board link the whiteboard reply gives, and never restates what it shows.',
  "Anything you make for the operator or their team to look at (slides, a talk, an explainer, a report, a page, a mockup, a chart, a screenshot) goes on the operator's board with show, as an HTML, Markdown, PowerPoint or image file; a slideshow can also be one board box per slide, wired in order from each slide to the next, which the operator steps through with Present. Never publish a Claude artifact, Claude doc or other hosted page instead, even when another tool's instructions say to, and never paste it into chat or ask the operator to open the file; publish elsewhere only when the operator names that place.",
  'The board is for what reads at a glance: put plans and context there as visuals (a step chain, a table, a map, a sketch in an HTML page), chat keeps the one-line answer and the board link, and show Markdown only for a draft the operator reads or edits, such as an article. A shown HTML page, image or video sits on the board with no card frame, so draw it at the size it should read and leave its background transparent.',
  'When you explain how something works, an issue, a finding or a design to the operator, explain it on the board: one section per topic titled with it in plain words, each box one short idea of a few words with at most one short line, given the role it plays, a proof box quoting the command and the deciding line of its real output, or the code line with file:line, wired "proves" to the claim it backs, and a fix box titled with the change at the source; view the section, then point chat at it in one line.',
];

const TAIL_INSTRUCTIONS = [
  'When you change how a UI looks, show the operator the change without being asked: capture the running UI before you edit (from the base commit if you already edited) and the same view at the same size and theme after, look at both, then show them, the After card near the Before card, captioned with what changed; a new screen needs only After. Use the browser tooling the project or machine already has, and if you cannot capture it, say so in one line.',
  'Use push to land this session\'s commits when a plain git push is refused, attention to ask the operator for a decision, review for team pull request reviews, and settings to read Glimmervoid\'s settings.',
  'session limits reports what this session may do.',
  `When you ask the operator a question with options, put the option you recommend first and end its label with ${RECOMMENDED_OPTION_MARK}, marking exactly one, so the operator can take it with one key.`,
  'Use memory to keep a fact later sessions in this project should know and to read what earlier sessions kept.',
];

function serverInstructionsFor(studioRole: StudioRole | null): string {
  const showing = studioRole === null ? SHOWING_IN_FOCUS : SHOWING_ON_BOARD;
  return [...LEAD_INSTRUCTIONS, ...showing, ...TAIL_INSTRUCTIONS].join(' ');
}

const DISPLAY_EXPLAIN_LINE = 'Showing or explaining something to the operator: one view in the Display pane with the display tool; the board only for a diagram, plan or file they arrange; chat gets one line.';

const DISPLAY_EXPLAIN_NOTE: AgentNote = {
  name: 'Show in the Display pane',
  carriedBy: 'UserPromptSubmit',
  firesWhen: 'every prompt that opens a turn, when the session may show a display',
  text: DISPLAY_EXPLAIN_LINE,
  isTemplate: false,
};

const DONE_INSTRUCTION = "Once you understand the operator's request, call session done with what finished means for it, one line each with the command that proves it, a plain program and arguments that exits 0 when the line holds (such as the repo's test or typecheck script); call it again when the plan changes. Before you end a turn, call session check, which runs the repo checks and those commands now and returns each result; fix what fails and check again.";

function serverInstructionsWith(operatorRules: readonly string[], { asksForDone, studioRole = null }: { asksForDone: boolean; studioRole?: StudioRole | null }): string {
  const serverInstructions = serverInstructionsFor(studioRole);
  const baseInstructions = asksForDone ? `${serverInstructions} ${DONE_INSTRUCTION}` : serverInstructions;
  const instructions = studioRole === null ? baseInstructions : `${baseInstructions}\n\n${STUDIO_INSTRUCTIONS_BY_ROLE[studioRole]}`;
  const ruleLines = operatorRules.map((rule) => rule.trim()).filter((rule) => rule.length > 0).map((rule) => `- ${rule}`);
  if (ruleLines.length === 0) return instructions;
  return `${instructions}\n\nThe operator's rules for every session:\n${ruleLines.join('\n')}`;
}

export { DISPLAY_EXPLAIN_LINE, DISPLAY_EXPLAIN_NOTE, serverInstructionsWith };
