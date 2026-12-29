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
      'Each session gets its own terminal. In a Git repo, agents work in separate worktrees so you can review their changes and merge from the dashboard.',
    ],
  },
  {
    question: 'How do I link a Linux machine?',
    answerParagraphs: [
      'With Tailscale on both machines and SSH access to the Linux host, choose Set up remote host in Settings. A session installs Glimmervoid as a headless service and links it to your dashboard.',
      'Check Machines in the session list or run glimmervoid machine list. You can update a linked machine from its row. For automatic wake, set wakeCommand and wakeDeadlineSeconds in config.json. To sleep when idle, set sleepCommand and idleSleepMinutes.',
    ],
  },
  {
    question: 'Can I move a session to another machine?',
    answerParagraphs: [
      'In Change model, pick a connected machine. Your branch, unpushed commits, and local edits move with you. A fresh conversation starts with a handoff from the session trace.',
      'For new work, pick a machine in Add Session to use its projects, agents, and accounts. Your agent can also start a helper on a linked machine.',
    ],
  },
  {
    question: 'Can another agent review my changes?',
    answerParagraphs: [
      'After a worktree session makes changes, Focus and Changes can offer a review from another provider. Pick an available reviewer such as Codex, Claude Code, or Antigravity.',
      'Workflow rules can send failing CI checks and pull request comments straight to the session that owns the worktree.',
    ],
  },
  {
    question: 'How do agents pick up work later?',
    answerParagraphs: [
      'Schedule a wake up to a year ahead, even for a sleeping session or a helper. A pack can also start a session when a job reports a new event.',
      'Turn on Director in Settings to check stopped sessions against rules you approve. It starts in Learning mode. In Autonomous mode it can ask an agent to finish work it missed.',
    ],
  },
  {
    question: 'What can I add to my dashboard?',
    answerParagraphs: [
      'Try the Session Board pack to group sessions by status, or Score Studio to edit MIDI notes alongside a video in Display.',
      'On desktop, turn on Nox in Appearance. The raven reacts when a session needs you. Lite mode pauses Nox and the flying animals and reduces motion in Focus and Usage.',
    ],
  },
  {
    question: 'What does an agent show in the Display pane?',
    answerParagraphs: [
      'Whatever is quicker to see than to read: how something works, a before and after, the lines that matter, numbers, charts and screenshots.',
      'Point to an element on a live page, answer a question, fill in a form, or approve a vault request beside the terminal. Use the arrows to revisit earlier views, even after a restart.',
    ],
  },
  {
    question: 'Which coding agents does Glimmervoid run?',
    answerParagraphs: [
      `${CODING_AGENT_LABELS} are built in.`,
      'Sign in to OpenRouter through pi to use its models and see calls in Trace and costs in Usage. You can add other agent CLIs with packs.',
    ],
  },
  {
    question: 'Is Glimmervoid free, and does my code leave my machine?',
    answerParagraphs: [
      'Free and open source under MIT, with no account.',
      'The dashboard listens on localhost by default. Linked machines use their own copies of your repo. Moving a session copies your work to the device you choose.',
      'Each agent talks straight to its model provider with your own login or API key. Glimmervoid never sits in between.',
    ],
  },
  {
    question: 'Do I have to keep my computer on?',
    answerParagraphs: [
      'Only the machine running the session needs to stay awake for the agent to work. To reach it through a paired dashboard, keep the dashboard host online too.',
      'To leave work running, install Glimmervoid on a machine that stays on and open it from a paired phone or browser.',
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
