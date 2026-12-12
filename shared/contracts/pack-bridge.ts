import { z } from 'zod';
import { normalizedHttpUrl } from '../http-url.ts';
import { STATES } from '../states.ts';
import { REVIEW_ACTION_TYPES, ReviewsSnapshot } from './reviews.ts';

export const PACK_BRIDGE_VERSION = 1;

export const PackBridgeTopic = z.enum(['sessions', 'focus', 'theme', 'usage', 'attention', 'reviews', 'providers']);
export type PackBridgeTopic = z.infer<typeof PackBridgeTopic>;

const BridgeVersion = z.literal(PACK_BRIDGE_VERSION).describe('The bridge protocol version; a message with any other v is ignored');

const BridgePlanWindow = z.strictObject({
  pct: z.number().nullable().describe('Percent of the window used, 0 to 100; 100 or more means the limit is reached; null when the agent did not report it'),
  resetsAtMs: z.number().nullable().describe('When the window resets, as Unix epoch milliseconds; null when the agent did not report it'),
}).nullable().describe('null when the agent reported nothing for this window');

export const ProviderIncidentStatus = z.enum(['investigating', 'identified', 'monitoring', 'scheduled', 'in_progress', 'verifying', 'other']);

export const ProviderStatus = z.strictObject({
  url: z.string().describe('A statuspage summary URL the pack lists under status.urls'),
  name: z.string().nullable().describe("The status page's own name, such as GitHub; null until a read succeeds"),
  incidents: z.array(z.strictObject({
    name: z.string().max(300), status: ProviderIncidentStatus.describe('The statuspage incident status; other when the page reports a state this list lacks'),
    impact: z.string().max(40).nullable().describe('none, minor, major or critical, as the page reports it'),
    updatedAtMs: z.number().describe('When the incident was last updated, as Unix epoch milliseconds'),
    url: z.string().nullable().describe('The https link to the incident page'),
  })).describe('Open incidents, newest first; resolved ones are left out'),
  checkedAtMs: z.number().nullable().describe('When Glimmervoid last read the page, as Unix epoch milliseconds; pages are read at most once every five minutes'),
  error: z.string().nullable().describe('Why the last read failed; incidents is then empty'),
});
export type ProviderStatus = z.infer<typeof ProviderStatus>;

const PACK_BRIDGE_TOPIC_DATA = {
  sessions: z.strictObject({
    sessions: z.array(z.strictObject({
      id: z.string().describe('The stable session id, the id pack-session-send takes'), name: z.string().describe('The session name shown on its card'), agent: z.string().nullable().describe('The agent id, such as claude-code; null when unknown'),
      state: z.string().describe(`One of ${Object.values(STATES).join(', ')}; the theme color for a state is --state-<state in lowercase>, and DORMANT has none`),
      stateSinceMs: z.number().describe('When the session entered its state, as Unix epoch milliseconds'),
      taskTitle: z.string().nullable().describe('The short title of what the session is working on; null until one is set'),
      project: z.string().nullable().describe('The absolute path of the project folder the session was started in, which pack-session-start takes as project; null for a workspace of several repositories and for a session Glimmervoid runs for itself'),
    })),
  }),
  focus: z.strictObject({ sessionId: z.string().nullable().describe('The session in focus; null when none is'), view: z.string().describe('The dashboard view open now, such as focus, prs or usage') }),
  theme: z.strictObject({
    id: z.string().nullable().describe("The active theme's id; a pack theme's id is <pack name>/<theme id>"),
    colors: z.record(z.string(), z.string()).describe('CSS custom properties to set on the root element, keyed with their leading --: one per theme chrome key (--bg, --bg-card, --bg-header, --bg-surface, --border, --border-dim, --border-hover, --text, --text-dim, --text-head, --text-muted, --accent, --accent-dim) and per session state (--state-<state>, a hex color, and --state-<state>-bg, a translucent color-mix tint of it)'),
  }),
  usage: z.strictObject({
    planLimits: z.array(z.strictObject({ vendor: z.enum(['claude', 'codex', 'kimi']), fiveHour: BridgePlanWindow, sevenDay: BridgePlanWindow })).describe('One entry per agent that has reported plan limits; an agent that has not is absent'),
  }),
  attention: z.strictObject({
    waiting: z.number().describe('Sessions waiting on the operator'), finished: z.number().describe('Sessions that finished with an outcome the operator has not seen'), failed: z.number().describe('Sessions that failed'),
  }),
  reviews: ReviewsSnapshot,
  providers: z.strictObject({ providers: z.array(ProviderStatus).describe("One entry per URL in the pack's status.urls, in that order") }),
} satisfies Record<PackBridgeTopic, z.ZodType>;

export type PackBridgeTopicData = { [Topic in PackBridgeTopic]: z.infer<(typeof PACK_BRIDGE_TOPIC_DATA)[Topic]> };

export function settingReachesCommand(setting: { kind: 'text' | 'secret'; commands: readonly string[] }, commandRef: string): boolean {
  if (setting.kind === 'text' && setting.commands.length === 0) return true;
  return setting.commands.includes(commandRef);
}

export const PACK_ID_PATTERN = '[a-z0-9][a-z0-9-]{0,39}';

export const PackName = z.string().regex(new RegExp(`^${PACK_ID_PATTERN}$`), { error: 'a pack name is lowercase letters, digits and dashes, at most 40 characters' });

export const PackSourceSlug = z.string().regex(/^[a-z0-9][a-z0-9.-]{0,79}$/, { error: 'a pack source is named by its slug: lowercase letters, digits, dots and dashes, at most 80 characters' });

export const PACK_DATA_MAX_BYTES = 64 * 1024;

export const PACK_STORE_MAX_DEPTH = 32;

export const PACK_LOG_TEXT_MAX_CHARS = 500;

export const PACK_LOG_LINES_PER_MINUTE = 30;

function isShallowJsonValue(root: unknown): boolean {
  const pending: [unknown, number][] = [[root, 0]];
  for (let entry = pending.pop(); entry !== undefined; entry = pending.pop()) {
    const [value, depth] = entry;
    if (value === null || typeof value === 'string' || typeof value === 'boolean') continue;
    if (typeof value === 'number' && Number.isFinite(value)) continue;
    if (typeof value !== 'object' || depth >= PACK_STORE_MAX_DEPTH) return false;
    const isPlainObject = Object.getPrototypeOf(value) === Object.prototype;
    if (!Array.isArray(value) && !isPlainObject) return false;
    for (const child of Object.values(value)) pending.push([child, depth + 1]);
  }
  return true;
}

const PANEL_LINK_MAX_CHARS = 4096;

const PanelLink = z.string().max(PANEL_LINK_MAX_CHARS).refine((url) => normalizedHttpUrl(url) !== null, { error: 'a panel opens only http and https links' });

export const PanelOpenTarget = z.union([
  z.strictObject({ url: PanelLink.describe('An absolute http or https link, opened in a new browser tab') }),
  z.strictObject({ sessionId: z.string().min(1).max(128).describe('A session id from the sessions topic, shown in the dashboard') }),
]);
export type PanelOpenTarget = z.infer<typeof PanelOpenTarget>;

const JOB_STORE_KEY_PREFIX = 'job:';
const HOST_STORE_KEY_PREFIX = 'host:';
export const HOST_WRITTEN_STORE_KEY_PREFIXES: readonly string[] = [JOB_STORE_KEY_PREFIX, HOST_STORE_KEY_PREFIX];
export const ENGINE_STORE_KEY = `${HOST_STORE_KEY_PREFIX}engine`;
export const ENGINE_ERROR_STORE_KEY = `${HOST_STORE_KEY_PREFIX}engine-error`;

export function jobStoreKey(jobId: string): string {
  return `${JOB_STORE_KEY_PREFIX}${jobId}`;
}

export function isHostWrittenStoreKey(key: string): boolean {
  return HOST_WRITTEN_STORE_KEY_PREFIXES.some((prefix) => key.startsWith(prefix));
}

export const PackStoreKey = z.string().min(1).max(128).describe('Any key the pack picks; panels read but cannot write a key that starts with job: or host:, which Glimmervoid fills: job:<id> (the output of that job), host:engine (the engine state) and host:engine-error (why the last engine call failed, absent after a good one)');
export const PackStoreValue = z.unknown().refine(isShallowJsonValue, { error: `a JSON value nested at most ${PACK_STORE_MAX_DEPTH} levels deep` });
export const PackStoreData = z.record(PackStoreKey, z.unknown().describe('A JSON value a panel saved')).describe(`The pack's saved keys and values, shared by all its panels and kept across reloads, browsers and pack updates; at most ${PACK_DATA_MAX_BYTES} bytes as JSON besides the host: keys, deleted when the pack folder is removed`);
export type PackStoreData = z.infer<typeof PackStoreData>;

export function packStoreAfterSet(data: PackStoreData, key: string, value: unknown): PackStoreData {
  return Object.fromEntries([...Object.entries(data).filter(([existingKey]) => existingKey !== key), ...(value === null ? [] : [[key, value] as const])]);
}

function packStoreText(data: PackStoreData): string {
  const ownData = Object.fromEntries(Object.entries(data).filter(([key]) => !key.startsWith(HOST_STORE_KEY_PREFIX)));
  return `${JSON.stringify(ownData)}\n`;
}

export function packStoreSizeError(packName: string, data: PackStoreData): string | null {
  const byteCount = new TextEncoder().encode(packStoreText(data)).length;
  if (byteCount <= PACK_DATA_MAX_BYTES) return null;
  return `${packName} would store ${byteCount} bytes, over the ${PACK_DATA_MAX_BYTES} byte limit; nothing was saved`;
}

export const PackPanelAct = z.enum(['reviews', 'sessions', 'engine']);
export type PackPanelAct = z.infer<typeof PackPanelAct>;

const PACK_SESSION_ACTION_TYPES = ['pack-session-start', 'pack-session-send'] as const;
const PACK_ENGINE_ACTION_TYPES = ['pack-engine-action'] as const;

export const SESSIONS_ACT_GRANT_TEXT = 'start an agent session with any prompt in any project, and type text into any live session on this machine';

export const ENGINE_ACT_GRANT_TEXT = 'send its clicks to the pack engine';

export const PANEL_ACTION_TYPES_BY_ACT: { readonly [Act in PackPanelAct]: readonly string[] } = { reviews: REVIEW_ACTION_TYPES, sessions: PACK_SESSION_ACTION_TYPES, engine: PACK_ENGINE_ACTION_TYPES };

export const PanelActionRequest = z.looseObject({
  type: z.enum([...REVIEW_ACTION_TYPES, ...PACK_SESSION_ACTION_TYPES, ...PACK_ENGINE_ACTION_TYPES]).describe('A Reviews control message type, pack-session-start, pack-session-send or pack-engine-action; the other fields are that message\'s own, without requestId, pack and panelId, which the host fills in'),
}).describe('One action, checked against the same schema the server uses before it is sent');

const PanelActionId = z.string().min(1).max(64).describe('Any id the panel picks; the matching action-result carries it back');

export const PanelActionEnvelope = z.object({ v: BridgeVersion, kind: z.literal('action'), id: PanelActionId, request: z.unknown() });

export const PanelToHost = z.discriminatedUnion('kind', [
  z.strictObject({ v: BridgeVersion, kind: z.literal('subscribe'), topics: z.array(PackBridgeTopic).describe("The topics to receive; only those also listed in the panel's reads in pack.json are granted, and a later subscribe replaces the earlier one. An empty list still gets hello and the store") }),
  z.strictObject({ v: BridgeVersion, kind: z.literal('action'), id: PanelActionId, request: PanelActionRequest }).describe('Send one action as the operator would: a Reviews action needs reviews under the panel acts, a session action needs sessions, pack-engine-action needs engine; the host answers with action-result'),
  z.strictObject({ v: BridgeVersion, kind: z.literal('store-set'), key: PackStoreKey, value: PackStoreValue.describe(`Any JSON value nested at most ${PACK_STORE_MAX_DEPTH} levels deep; null deletes the key`) }).describe('Save one key of the pack store; the host answers with a store message'),
  z.strictObject({ v: BridgeVersion, kind: z.literal('open'), target: PanelOpenTarget }).describe('Open a link or show a session. It works only right after the operator clicks or presses a key inside this panel, once per click for a link, and is otherwise ignored with a log line. Glimmervoid releases after 0.72.3 read it; in older ones window.glimmervoid has no open, so check for it before showing a link'),
  z.strictObject({
    v: BridgeVersion, kind: z.literal('log'), level: z.enum(['info', 'warn', 'error']).describe('The log level the line is written at'),
    text: z.string().min(1).max(PACK_LOG_TEXT_MAX_CHARS).describe(`At most ${PACK_LOG_TEXT_MAX_CHARS} characters`),
  }).describe(`Write one line to the Glimmervoid server log as [dashboard] pack: <name>/<panel>; packs preview shows it instead. At most ${PACK_LOG_LINES_PER_MINUTE} lines a minute per panel reach the log`),
]);

const HostTopicMessages = PackBridgeTopic.options.map((topic) => z.strictObject({
  v: BridgeVersion, kind: z.literal('topic'), topic: z.literal(topic), data: PACK_BRIDGE_TOPIC_DATA[topic],
}).describe('Sent right after hello and again whenever the data changes, checked once a second'));

export const HostToPanel = z.union([
  z.strictObject({ v: BridgeVersion, kind: z.literal('hello'), granted: z.array(PackBridgeTopic).describe('The subscribed topics that are also in reads; a topic missing here never arrives') }).describe('The answer to each subscribe'),
  z.strictObject({ v: BridgeVersion, kind: z.literal('store'), data: PackStoreData, error: z.string().nullable().describe('Why the last store-set was not saved, such as the size limit; null when it was') }).describe('Sent after hello and whenever a key changes: a store-set from any panel of the pack, a job output or a new engine state'),
  z.strictObject({
    v: BridgeVersion, kind: z.literal('action-result'), id: PanelActionId,
    ok: z.boolean().describe('True only when the server ran the action; false when the panel lacks acts, the request is invalid or too large, the server is unreachable or did not answer in time, or the server reply says ok false'),
    timedOut: z.boolean().describe('True when no reply came in time: the action may still run, so check the reviews topic before sending it again'),
    result: z.record(z.string(), z.unknown()).nullable().describe('The server reply, such as a team-review-action-result, whenever one arrived'),
    error: z.string().nullable().describe('Why ok is false; null when it is true'),
  }).describe('The answer to one action message'),
  ...HostTopicMessages,
]);

export function packBridgeJsonSchemaText(): string {
  return `${JSON.stringify({ panelToHost: z.toJSONSchema(PanelToHost), hostToPanel: z.toJSONSchema(HostToPanel) }, null, 2)}\n`;
}

const PACK_SETTING_VALUE_MAX = 2000;
export const PackSettingValue = z.string().max(PACK_SETTING_VALUE_MAX).regex(/^\P{Cc}*$/u, { error: 'a setting value is one line with no control characters' });
