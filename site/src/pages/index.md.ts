import type { APIRoute } from 'astro';
import { AGENT_COMMAND_HELP } from '../../../server/core/agent-api-core.ts';
import { agentMarkdownPage, markdownResponse } from '../lib/agent-markdown.ts';
import { citedTopics } from '../lib/feature-catalog.ts';
import { FAQ_ENTRIES } from '../lib/faq.ts';
import { INSTALL_COMMAND, WINDOWS_INSTALL_COMMAND } from '../lib/install-command.ts';
import { AGENT_CARDS, DEFAULT_PORT, PRODUCT_SUMMARY, PRODUCT_VERSION, REPOSITORY_URL } from '../lib/product-facts.ts';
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
    ...citedTopics().map(({ id, title, features }) => [
      `### [${title}](${urlOf('features/')}#${id})`,
      '',
      ...features.map(({ name, facts }) => {
        const detail = facts.map(({ text, sources }) => {
          const links = sources.map(({ number, href }) => `[[${number}]](${href})`).join(' ');
          return `${text} ${links}`;
        }).join(' ');
        return `- **${name}** ${detail}`;
      }),
    ].join('\n')),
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
