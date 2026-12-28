import { z } from 'zod';
import { PrFlowPendingApproval } from '../pr-flows.ts';
import { ThemePalette } from '../theme-palette.ts';
import { PackBridgeTopic, PackName, PackPanelAct, PackSettingValue, PackSourceSlug, PackEngineView, PackStoreData, PackStoreKey, PackStoreValue, ProviderStatus } from '../pack-bridge.ts';
import { ENGINE_ACTION_MAX_BYTES } from '../pack-engine.ts';
import { PackLauncherLastRun, PackSessionStart } from '../pack-launch.ts';
import { collectionFields, loose, looseCollection, looseMutatingReply, optionalError, requestId, sessionId } from './control-fields.ts';
import { SecretName } from '../secrets.ts';

export const PackSettingsView = z.strictObject({
  manager: z.enum(['1password', 'age']).nullable(),
  valuesByKey: z.record(z.string(), z.string()),
  secretStateByKey: z.record(z.string(), z.enum(['found', 'missing', 'unreadable'])),
  missingKeys: z.array(z.string()),
});
export type PackSettingsView = z.infer<typeof PackSettingsView>;

const PackRowState = z.enum(['pending', 'approved', 'invalid']);

export const PackThemeSwatch = z.strictObject({ bg: z.string(), card: z.string(), text: z.string(), accent: z.string() });
export type PackThemeSwatch = z.infer<typeof PackThemeSwatch>;

const PackPreviewUrl = z.string().nullable().describe('Where the manifest preview image loads from; never the image itself, because every dashboard connection receives this list. Null when the pack has none its card can show');

export const PackRow = z.strictObject({
  name: z.string(),
  version: z.number().nullable(),
  description: z.string().nullable(),
  dir: z.string(),
  state: PackRowState,
  fingerprint: z.string().nullable(),
  files: z.array(z.string()),
  needs: z.array(z.string()),
  missingRequires: z.array(z.string()),
  prFlows: PrFlowPendingApproval.nullable(),
  themes: z.array(z.strictObject({ id: z.string(), label: z.string(), mode: ThemePalette.shape.mode, swatch: PackThemeSwatch })),
  previewUrl: PackPreviewUrl,
  panels: z.array(z.strictObject({ id: z.string(), label: z.string(), reads: z.array(PackBridgeTopic), acts: z.array(PackPanelAct) })),
  launchers: z.array(z.strictObject({ id: z.string(), label: z.string(), project: z.string(), agent: z.string(), model: z.string().nullable(), effort: z.string().nullable(), prompt: z.string(), schedule: z.string().nullable(), startsOnJob: z.string().nullable() })),
  sessions: z.strictObject({ dangerouslySkipPermissions: z.boolean(), saneYolo: z.boolean().optional() }).nullable(),
  statusUrls: z.array(z.string()).default([]),
  agent: z.strictObject({
    context: z.strictObject({ path: z.string(), text: z.string() }).nullable(),
    skills: z.array(z.strictObject({ name: z.string(), path: z.string(), text: z.string() })),
  }).nullable(),
  mcpServers: z.array(z.strictObject({ name: z.string(), url: z.string(), notes: z.array(z.string()) })).default([]),
  hooks: z.array(z.strictObject({ id: z.string(), description: z.string(), tools: z.array(z.string()), command: z.array(z.string()) })).default([]),
  agentClis: z.array(z.strictObject({ id: z.string(), label: z.string(), command: z.array(z.string()) })).default([]),
  settings: z.array(z.strictObject({ key: z.string(), label: z.string(), kind: z.enum(['text', 'secret']), hint: z.string().nullable(), isOptional: z.boolean(), commands: z.array(z.string()) })).default([]),
  engine: z.strictObject({ command: z.array(z.string()), notifies: z.boolean() }).nullable(),
  workers: z.array(z.strictObject({
    id: z.string(), label: z.string(), access: z.enum(['closed', 'research']), fetchDomains: z.array(z.string()), model: z.string().nullable(),
    prompt: z.strictObject({ path: z.string(), text: z.string() }),
  })).default([]),
  jobs: z.array(z.strictObject({
    id: z.string(), label: z.string(), schedule: z.string().nullable(), command: z.array(z.string()),
    wake: z.strictObject({ description: z.string(), inputHint: z.string().nullable(), intervalSeconds: z.number().int() }).nullable().default(null),
  })).default([]),
  errors: z.array(z.string()),
  isPlacedByHand: z.boolean().default(false).describe('The folder sits directly in ~/.glimmervoid/packs and packs install did not place it, so only the operator can remove it, from the Packs tab'),
});
export type PackRow = z.infer<typeof PackRow>;

const ApprovedPackTheme = z.strictObject({ id: z.string(), palette: ThemePalette });

const ApprovedPackPanel = z.strictObject({
  viewId: z.string(), id: z.string(), pack: z.string(), label: z.string(), entryUrl: z.string(), iconUrl: z.string().nullable(), reads: z.array(PackBridgeTopic), acts: z.array(PackPanelAct),
  isAttentionRaised: z.boolean().default(false).describe('The pack engine asks for a dot on this tab; set only on a panel that lists engine under acts'),
});

const ApprovedPackLauncher = z.strictObject({
  pack: z.string(), id: z.string(), label: z.string(), agent: z.string(), model: z.string().nullable(), effort: z.string().nullable(), project: z.string(), disabledReason: z.string().nullable(),
});
export type ApprovedPackLauncher = z.infer<typeof ApprovedPackLauncher>;

const ApprovedPackAutomation = ApprovedPackLauncher.extend({ lastRun: PackLauncherLastRun.nullable() });

export const PackSourceRow = z.strictObject({
  url: z.string(),
  slug: PackSourceSlug,
  dir: z.string(),
  isBuiltIn: z.boolean().default(false).describe('The Glimmervoid examples source: it ships with Glimmervoid, so it cannot be updated or removed, and its enabled packs follow Glimmervoid updates while the server runs'),
  packs: z.array(z.strictObject({
    name: z.string(), dir: z.string(), isEnabled: z.boolean(),
    fingerprint: z.string().nullable().describe('The pack bytes as they are in the source, so a dashboard showing this pack reads it again when a file changes; null when the folder cannot be read'),
    version: z.number().nullable(), description: z.string().nullable(), kinds: z.array(z.string()),
    iconDataUrl: z.string().nullable().describe('The first panel icon as a data:image/svg+xml URL, so an unapproved pack shows its icon without a route serving its files'),
    themeSwatches: z.array(PackThemeSwatch), previewUrl: PackPreviewUrl,
  })),
  error: z.string().nullable(),
});
export type PackSourceRow = z.infer<typeof PackSourceRow>;

export const PacksStatus = loose('packs-status', {
  packs: z.array(PackRow), sources: z.array(PackSourceRow).default([]), themes: z.array(ApprovedPackTheme), panels: z.array(ApprovedPackPanel), launchers: z.array(ApprovedPackLauncher).default([]), automations: z.array(ApprovedPackAutomation).default([]), providers: z.array(ProviderStatus).default([]), warnings: z.array(z.string()),
});
export type PacksStatus = z.infer<typeof PacksStatus>;

export const PackApproveRequest = z.strictObject({ fingerprint: z.string().min(1).max(128) });

const PackDataRequest = { requestId, pack: PackName };

const PackPanelRequest = { requestId, pack: PackName, panelId: z.string().min(1).max(40) };

export const packClientVariants = [
  loose('pack-approve', { ...PackApproveRequest.shape, requestId }),
  loose('pack-request-dismiss', { requestId, pack: PackName }).describe('The operator dismissed an agent request to approve this pack; it stays pending and packs status tells the agent'),
  loose('pack-data-get', PackDataRequest),
  loose('pack-data-set', { ...PackDataRequest, key: PackStoreKey, value: PackStoreValue }),
  loose('pack-details-get', { ...PackDataRequest, slug: PackSourceSlug.nullable() }).describe('Read one pack for its page: its full row and README.md, from the installed folder when slug is null, else from that source'),
  loose('pack-settings-get', PackDataRequest).describe('Read an approved pack\'s plain setting values and whether each secret is found in the vault; secret values never leave the server'),
  loose('pack-settings-save', { ...PackDataRequest, valuesByKey: z.record(SecretName, PackSettingValue) }).describe('Save an approved pack\'s settings: text values to the pack settings file, a non-empty secret to the age vault file; an empty secret keeps the saved one'),
  loose('pack-launch', { requestId, pack: PackName, launcherId: z.string().min(1).max(40) }),
  loose('pack-session-start', { ...PackPanelRequest, ...PackSessionStart.shape }).describe('Start a session from a panel that lists sessions under acts; the reply is add-session-result'),
  loose('pack-session-send', { ...PackPanelRequest, id: sessionId.describe('The live session to type into, from the sessions topic'), text: z.string().trim().min(1).max(4000).describe('Typed into the session and submitted') })
    .describe('Type text into a live session from a panel that lists sessions under acts; the reply is pack-session-send-result'),
  loose('pack-engine-action', {
    ...PackPanelRequest,
    action: PackStoreValue.refine((action) => new TextEncoder().encode(JSON.stringify(action ?? null)).length <= ENGINE_ACTION_MAX_BYTES, { error: `an engine action is at most ${ENGINE_ACTION_MAX_BYTES} bytes as JSON` })
      .describe(`Any JSON value of at most ${ENGINE_ACTION_MAX_BYTES} bytes, which the engine reads as the action of an action event`),
  }).describe('Send a click to the pack engine from a panel that lists engine under acts; the reply is pack-engine-action-result, sent once the engine answered, after the store holds its new state'),
  loose('pack-panel-seen', { pack: PackName, panelId: z.string().min(1).max(40) }).describe('The operator opened the tab of a panel while the dot of its pack engine showed'),
  loose('pack-source-add', { requestId, url: z.string().trim().min(1).max(500) }).describe('Clone a git pack source; its packs stay off until enabled one by one'),
  loose('pack-source-update', { requestId, slug: PackSourceSlug }).describe('Pull a pack source and reinstall its enabled packs, which then wait for approval again if they changed'),
  loose('pack-source-remove', { requestId, slug: PackSourceSlug }).describe('Delete a pack source clone and the packs enabled from it'),
  loose('pack-folder-remove', { requestId, dir: z.string().min(1).max(4096) }).describe('The operator deletes a pack folder placed by hand directly in ~/.glimmervoid/packs; the reply is pack-source-result'),
  loose('pack-source-enable', { requestId, slug: PackSourceSlug, pack: PackName, isEnabled: z.boolean() }).describe('Install one pack from a source, unapproved, or remove that install'),
] as const;

export const packServerVariants = [
  PacksStatus.extend(collectionFields),
  looseMutatingReply('pack-approve-result', { requestId, ok: z.boolean(), error: optionalError }),
  loose('pack-request-dismiss-result', { requestId, ok: z.boolean(), error: optionalError }),
  loose('pack-data-result', { requestId, ok: z.boolean(), data: PackStoreData.optional(), engine: PackEngineView.optional(), error: optionalError }),
  looseMutatingReply('pack-data-set-result', { requestId, ok: z.boolean(), error: optionalError }),
  looseCollection('pack-data-changed', { pack: PackName, key: PackStoreKey, value: z.unknown().describe('The new value; null when the key was deleted') }).describe('One key of a pack store changed, through a panel, another dashboard, a job or the engine, sent to every dashboard so each open panel of that pack shows it'),
  looseCollection('pack-engine-changed', { pack: PackName, engine: PackEngineView }).describe('What the engine of a pack left changed, sent to every dashboard so each open panel of the pack sees it'),
  loose('pack-details-result', { requestId, ok: z.boolean(), row: PackRow.optional(), readme: z.string().nullable().optional(), error: optionalError }),
  loose('pack-settings-result', { requestId, ok: z.boolean(), settings: PackSettingsView.optional(), error: optionalError }),
  looseMutatingReply('pack-session-send-result', { requestId, ok: z.boolean(), error: optionalError }),
  looseMutatingReply('pack-engine-action-result', { requestId, ok: z.boolean(), error: optionalError }),
  looseMutatingReply('pack-source-result', { requestId, ok: z.boolean(), text: z.string().optional(), error: optionalError }),
] as const;
