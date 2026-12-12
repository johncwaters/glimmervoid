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
      '- Any other agent CLI that runs in a terminal can be declared in the config.',
    ].join('\n'),
    '## Features',
    [
      '- Display: what an agent would otherwise describe opens in a pane beside its terminal, without taking the cursor: flows, before and after comparisons, code with the key lines marked, diffs, charts, tables, timelines, file trees and screenshots, or a Markdown draft to edit. Each one replaces the last, the reply links back to it, and the phone shows it too.',
      '- Status: read from each agent\'s own lifecycle hooks, with the terminal title as a fallback, never from reading the screen. Every session that needs you gets a numbered place in line in the attention banner; tap the banner, or press Cmd+J on macOS and Alt+J elsewhere, to open the next one\'s terminal.',
      '- Reviews, Team: your teammates\' pull requests get a review drafted by an agent, and nothing posts to GitHub until you keep the comments you agree with and click Approve or Comment. Re-reviews after new commits raise only high findings. Opt-in.',
      '- Reviews, Mine: every pull request you opened shows its merge readiness (checks, review, threads, conflicts, base). Per pull request you can turn on Merge when ready, which merges it once everything is green, and Keep mergeable, which has an agent repair conflicts and failing checks.',
      '- Packs: ask your agent to change Glimmervoid and it builds a pack: themes, panels as their own tabs, launch buttons that can also run on a schedule, agent skills and PR commands. It previews the pack with sample data, and nothing changes until you approve it in the Packs tab.',
      '- Switch account: a running session moves to another Claude Code or Codex account and resumes its conversation.',
      '- Worktrees: every session in a git repo runs in its own git worktree, so parallel agents never collide. One click merges a session\'s work back; a conflict goes back to the agent that wrote the code.',
      '- Arena: run one prompt on 2 to 5 agent setups at once (agent, model, effort and extra instructions), each in its own session and worktree from the same commit. A judge ranks the contestants that changed something, with one reason each; you pick the winner, and the other sessions and their worktrees are removed without pushing. A race can also review a real merged pull request: each contestant reviews the commit, and contestants rank by how many of the reviewers\' comments they found.',
      '- Glimmervoid MCP: every agent gets the same MCP tools to start sessions, show work in the Display pane, push commits, schedule wake-ups and request secrets.',
      '- Whiteboards: for a plan or diagram that should stay, ask an agent to draw it on a board. You can move boxes, draw and leave sticky notes, and the agent sees each change on its next prompt.',
      '- Helper agents: every session gets the `glimmervoid` CLI, so an agent can spawn a helper session, message it, and close it.',
      `- Sane YOLO: accident protection, not a security boundary, for ${SANE_YOLO_AGENT_LABELS}. Safe commands run without prompts; destructive ones such as \`git reset --hard\` are blocked.`,
      '- Glimmervoid Cloud: the same Glimmervoid on a server of your own, so sessions keep working with your laptop closed and open from any browser or phone. Sign in with GitHub. Invite-only alpha, free while it lasts.',
      '- Remote: one machine hosts everything; a phone or other device pairs once with a single-use link over your own HTTPS proxy, such as Tailscale.',
      '- Notifications: browser notifications, or Telegram when no dashboard tab is open.',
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
