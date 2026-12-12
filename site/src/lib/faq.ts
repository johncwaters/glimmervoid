import { CODING_AGENT_LABELS, PRODUCT_SUMMARY } from './product-facts.ts';

export interface FaqEntry {
  question: string;
  answerParagraphs: readonly string[];
}

export const FAQ_ENTRIES: readonly FaqEntry[] = [
  {
    question: 'What is Glimmervoid?',
    answerParagraphs: [
      PRODUCT_SUMMARY,
      'Focus runs your coding agents in their own git worktrees with their terminal, and Packs add tabs.',
      'Every agent works in its own git worktree, so you answer, review their diffs and merge from one place.',
    ],
  },
  {
    question: 'What does an agent show in the Display pane?',
    answerParagraphs: [
      'Whatever is quicker to see than to read: how something works, a before and after, the lines that matter, numbers, charts and screenshots.',
      'It opens beside the terminal without taking your cursor, and the next one replaces it. For a plan or diagram that should stay, ask for a whiteboard you can both draw on.',
    ],
  },
  {
    question: 'Which coding agents does Glimmervoid run?',
    answerParagraphs: [
      `${CODING_AGENT_LABELS} are built in.`,
      'Any other agent CLI that runs in a terminal can be added in the config.',
    ],
  },
  {
    question: 'Is Glimmervoid free, and does my code leave my machine?',
    answerParagraphs: [
      'Free and open source under MIT, with no account.',
      'It runs on your machine and binds to localhost.',
      'Each agent talks straight to its model provider with your own login or API key. Glimmervoid never sits in between.',
    ],
  },
  {
    question: 'Do I have to keep my computer on?',
    answerParagraphs: [
      'Only if you run Glimmervoid on it.',
      'Glimmervoid Cloud runs your sessions on a server of your own, so they keep working with your laptop closed, and you open them from any browser or phone.',
      'It is in an invite-only alpha, free while it lasts.',
    ],
  },
  {
    question: 'How is Glimmervoid different from an IDE or a terminal multiplexer?',
    answerParagraphs: [
      'An IDE centers on you editing files by hand. Glimmervoid runs agents in parallel worktrees that show you what they found, while you review diffs and merge.',
      'A multiplexer gives you a grid of terminals to watch. Glimmervoid reads each agent\'s status from its hooks and brings forward the session that needs you.',
    ],
  },
];
