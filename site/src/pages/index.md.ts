import type { APIRoute } from 'astro';
import { AGENT_COMMAND_HELP } from '../../../server/core/agent-api-core.ts';
import { agentMarkdownPage, markdownResponse } from '../lib/agent-markdown.ts';
import { FAQ_ENTRIES } from '../lib/faq.ts';
import { INSTALL_COMMAND, WINDOWS_INSTALL_COMMAND } from '../lib/install-command.ts';
import { AGENT_CARDS, DEFAULT_PORT, PRODUCT_SUMMARY, SANE_YOLO_AGENT_LABELS, PRODUCT_VERSION, REPOSITORY_URL } from '../lib/product-facts.ts';
import { sitePath } from '../lib/site-path.ts';

export const GET: APIRoute = ({ site }) => {
  const urlOf = (pathWithinSite: string) => new URL(sitePath(pathWithinSite), site).href;
  const body = [
    `${PRODUCT_SUMMARY} A small Node.js process on your own machine runs Claude Code, Codex, Antigravity CLI and other coding agents in Focus, gives each session its own git worktree, and serves a browser dashboard where Packs add tabs and only the session that needs you comes to the front. Each agent uses your own login, subscription, skills, hooks and settings, and talks straight to its model. It binds to localhost, needs no account, and is open source under MIT. Current version: ${PRODUCT_VERSION}.`,
    '## Install',
    [
      `- macOS and Linux: \`${INSTALL_COMMAND}\``,
      `- Windows: \`${WINDOWS_INSTALL_COMMAND}\``,
      `- The standalone app needs no Node. The dashboard opens at http://localhost:${DEFAULT_PORT}. Ctrl+C stops the server. \`glimmervoid-update\` updates it.`,
      '- `glimmervoid doctor` checks PATH, agent CLIs and node-pty. `glimmervoid pair` links a phone.',
    ].join('\n'),
    '## Supported agents',
    [
      ...AGENT_CARDS.map(({ label, support }) => `- ${label}: ${support}`),
      '- Packs can add other agent CLIs.',
    ].join('\n'),
    '## Features',
    [
      '- Display: what an agent would otherwise describe opens in a pane beside its terminal, without taking the cursor: flows, before and after comparisons, code with the key lines marked, diffs, charts, tables, timelines, file trees and screenshots, or a Markdown draft to edit. Use the arrows to revisit earlier views.',
      '- Status: read from each agent\'s own lifecycle hooks, with the terminal title as a fallback, never from reading the screen. Every session that needs you gets a numbered place in line in the attention banner; tap the banner, or press Cmd+J on macOS and Alt+J elsewhere, to open the next one\'s terminal.',
      '- Reviews, Mine: every pull request you opened shows its merge readiness (checks, review, threads, conflicts, base). Per pull request you can turn on Merge when ready, which merges it once everything is green, and Keep mergeable, which has an agent repair conflicts and failing checks.',
      '- Packs: ask your agent to change Glimmervoid and it builds a pack: themes, panels as their own tabs, launch buttons that can also run on a schedule, agent skills and PR commands. It previews the pack with sample data, and nothing changes until you approve it in the Packs tab.',
      '- Switch account: a running session moves to another Claude Code or Codex account and resumes its conversation.',
      '- Worktrees: every session in a git repo runs in its own git worktree, so parallel agents never collide. One click merges a session\'s work back; a conflict goes back to the agent that wrote the code.',
      '- Glimmervoid MCP: every agent gets the same MCP tools to start sessions, show work in the Display pane, push commits, schedule wake-ups and request secrets.',
      '- Whiteboards: for a plan or diagram that should stay, ask an agent to draw it on a board. You can move boxes, draw and leave sticky notes, and the agent sees each change on its next prompt.',
      '- Helper agents: every session gets the `glimmervoid` CLI, so an agent can spawn a helper session, including on a linked machine with --machine, message it, and close it.',
      `- Sane YOLO: accident protection, not a security boundary, for ${SANE_YOLO_AGENT_LABELS}. Safe commands run without prompts; destructive ones such as \`git reset --hard\` are blocked.`,
      '- Remote: Choose a linked machine in Add Session or move work in Change model. The destination gets the branch, unpushed commits, local edits and a fresh conversation with a trace handoff. Pair a phone to answer from the Board.',
      '- Notifications: Browser, Telegram, Slack and phone alerts identify the linked machine.',
      '- Auto-resume: sessions that were live when Glimmervoid stopped come back on the next start, mid-turn included.',
    ].join('\n'),
    '## Commands inside a session',
    Object.values(AGENT_COMMAND_HELP).map(({ usage, summary }) => `- \`glimmervoid ${usage}\`: ${summary}`).join('\n'),
    '## Questions',
    FAQ_ENTRIES.map(({ question, answerParagraphs }) => `### ${question}\n\n${answerParagraphs.join('\n\n')}`).join('\n\n'),
    '## Links',
    [
      `- Source: ${REPOSITORY_URL}`,
      `- Changelog: ${REPOSITORY_URL}/blob/main/CHANGELOG.md`,
    ].join('\n'),
  ].join('\n\n');
  return markdownResponse(agentMarkdownPage({ title: 'Glimmervoid', pageUrl: urlOf(''), indexUrl: urlOf('llms.txt'), body }));
};
