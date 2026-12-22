import { printEvents } from './print-events.mjs';

const WINDOW_HOURS = 24;
const EVENTS_MAX = 200;
const PAGES_MAX = 5;

function isFromPerson(message) {
  return message.type === 'message' && message.bot_id === undefined && (message.subtype === undefined || message.subtype === 'file_share');
}

async function readPage(channel, oldest, cursor) {
  const query = new URLSearchParams({ channel, oldest, limit: '200', ...(cursor === '' ? {} : { cursor }) });
  const response = await fetch(`https://slack.com/api/conversations.history?${query}`, {
    headers: { authorization: `Bearer ${process.env.SLACK_BOT_TOKEN}` }, signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`Slack answered ${response.status}`);
  const page = await response.json();
  if (!page.ok) throw new Error(`Slack refused: ${page.error}`);
  return page;
}

await printEvents(async () => {
  const channel = (process.env.SLACK_CHANNEL ?? '').trim();
  const oldest = String(Date.now() / 1000 - WINDOW_HOURS * 60 * 60);
  const messages = [];
  let cursor = '';
  for (let pageCount = 0; pageCount < PAGES_MAX; pageCount += 1) {
    const page = await readPage(channel, oldest, cursor);
    messages.push(...page.messages.filter((message) => isFromPerson(message) && message.text?.trim()));
    cursor = page.response_metadata?.next_cursor ?? '';
    if (cursor === '') break;
  }
  if (cursor !== '' || messages.length > EVENTS_MAX) throw new Error(`too many messages in ${WINDOW_HOURS} hours, so some would be missed: lower WINDOW_HOURS in slack.mjs`);
  return messages.sort((left, right) => Number(left.ts) - Number(right.ts)).map((message) => ({
    id: `${channel}:${message.ts}`,
    title: message.text.trim().split('\n')[0].slice(0, 300),
    text: message.text.slice(0, 1000),
  }));
});
