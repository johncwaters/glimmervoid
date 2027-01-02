import { z } from 'zod';

import { MachineLinkBackOutcome, MachinePairingOffer } from './machine-link-back.ts';
import { LinkedMachineState } from './agent-machines.ts';
import { AgentSpawnRequest, WireOutputContractSchema } from './agent-spawn.ts';
import { ATTENTION_NOTE_MAX_CHARS, ChildStopReason, HeldAskId, SessionState, UnseenOutcome } from './session.ts';
import { AgentNeedReply, AgentNeedRequest, AgentSecretsEnvReply, SecretName, SecretValue } from './secrets.ts';
import { createHandWireFrameSchema, HAND_LINK_MIN_PROTOCOL, HAND_LINK_WIRE_PROFILE, HandMachineName, HandRefusalCode, MACHINE_CLI_HANDS_MIN_VERSION, MACHINE_CLI_VERSION, MACHINE_HAND_ROUTE, parseMachineCliVersion, WIP_BUNDLE_MAX_BYTES } from './hand-link.ts';
import { EGRESS_GRANT_AGENT_IDS, EgressAgentId, EgressGrantId, MACHINE_EGRESS_MIN_PROTOCOL_VERSION, MACHINE_EGRESS_REQUEST_SUFFIX, MACHINE_EGRESS_ROUTE, MACHINE_EGRESS_SOCKET_SUFFIX, MachineEgressGrant, REMOTE_EGRESS_WIRE_PROFILE } from './remote-egress.ts';
import { githubRepoKey } from '../git-text.ts';
import { repoParts } from './github-ids.ts';

export { EGRESS_GRANT_AGENT_IDS, EgressAgentId, EgressGrantId, HAND_LINK_MIN_PROTOCOL, HAND_LINK_WIRE_PROFILE, HandMachineName, HandRefusalCode, MACHINE_CLI_HANDS_MIN_VERSION, MACHINE_CLI_VERSION, MACHINE_EGRESS_MIN_PROTOCOL_VERSION, MACHINE_EGRESS_REQUEST_SUFFIX, MACHINE_EGRESS_ROUTE, MACHINE_EGRESS_SOCKET_SUFFIX, MACHINE_HAND_ROUTE, MachineEgressGrant, parseMachineCliVersion, REMOTE_EGRESS_WIRE_PROFILE, WIP_BUNDLE_MAX_BYTES };
export const MACHINE_LINK_PROTOCOL_VERSION = 32;
export const MACHINE_LINK_MIN_PROTOCOL_VERSION = 26;
export const SESSION_TRANSFER_MIN_PROTOCOL = 19;
export const SESSION_REVIEW_SEND_MIN_PROTOCOL = 21;
export const HOME_VAULT_MIN_PROTOCOL = 24;
export const OUTPUT_CONTRACT_MIN_PROTOCOL = 27;
export const WIP_SYNC_MIN_PROTOCOL = 28;
export const DISPLAY_WIDE_TEXT_MIN_PROTOCOL = 32;
export const MACHINE_VAULT_ANSWER_ROUTE = '/machine-link/vault/answer';
export const MACHINE_VAULT_CARD_ROUTE = '/machine-link/vault/card';
export const MACHINE_INFO_ROUTE = '/machine-link/info';
export const MACHINE_FEED_ROUTE = '/machine-link/feed';
export const MACHINE_CHILDREN_ROUTE = '/machine-link/children';
export const MACHINE_CHILD_SYNC_SUFFIX = '/sync';
export const MACHINE_SESSIONS_ROUTE = '/machine-link/sessions';
export const MACHINE_UPDATE_ROUTE = '/machine-link/update';
export const MACHINE_UPDATE_MIN_PROTOCOL = 20;
export const MACHINE_UPDATE_RELEASE_ROUTE = `${MACHINE_UPDATE_ROUTE}/release`;
export const MACHINE_UPDATE_BINARY_PLAN_ROUTE = `${MACHINE_UPDATE_ROUTE}/binary/plan`;
export const MACHINE_UPDATE_BINARY_UPLOAD_ROUTE = `${MACHINE_UPDATE_ROUTE}/binary`;
export const MACHINE_UPDATE_BINARY_COMMIT_SUFFIX = '/commit';
export const MACHINE_UPDATE_ENDPOINTS = Object.freeze({
  minProtocol: MACHINE_UPDATE_MIN_PROTOCOL,
  release: { method: 'POST' as const, path: MACHINE_UPDATE_RELEASE_ROUTE },
  binaryPlan: { method: 'POST' as const, path: MACHINE_UPDATE_BINARY_PLAN_ROUTE },
  binaryUpload: { method: 'PUT' as const, prefix: MACHINE_UPDATE_BINARY_UPLOAD_ROUTE },
  binaryCommit: { method: 'POST' as const, prefix: MACHINE_UPDATE_BINARY_UPLOAD_ROUTE, suffix: MACHINE_UPDATE_BINARY_COMMIT_SUFFIX },
});
export const SESSION_REPLY_PATH_SUFFIX = '/reply';
export const WIP_SYNC_WIRE_PROFILE = Object.freeze({
  maxBytes: WIP_BUNDLE_MAX_BYTES,
  refPrefix: 'refs/glimmervoid-sync',
  headSuffix: 'head',
  dirtySuffix: 'dirty',
  acceptedBundleHeaders: ['# v2 git bundle\n', '# v3 git bundle\n'] as const,
  excludedEnvPrefix: '.env',
  excludedSecretPrefix: '.glimmervoid-secrets',
  excludedSecretExtensions: ['.pem', '.key', '.p12', '.pfx', '.jks', '.keystore'] as const,
  excludedSecretBasenames: [
    '.credentials.json', '.netrc', '.npmrc', '.pypirc', '.secrets',
    'auth.json', 'credentials.json', 'id_dsa', 'id_ecdsa', 'id_ed25519', 'id_rsa', 'secrets.json',
  ] as const,
});
export const LINKED_FRAME_KEY_SOURCE = '[0-9a-f]{64}';
export const LINKED_FRAME_SCOPE_SEGMENTS = 3;
export const LINKED_HOME_HEADER = 'x-glimmervoid-linked-home';
export const LINKED_HOME_PROTOCOL_HEADER = 'x-glimmervoid-home-protocol';
export const LINKED_MACHINES_ROUTE = '/linked-machines';
export const REMOTE_REFUSAL_HEADER = 'x-glimmervoid-refusal';
export const CONTROL_ROUTE = '/control';
export const CONTROL_TOKEN_ROUTE = '/control-token';
export const LINK_PREVIEW_ROUTE = '/link-preview';
export const TERMINAL_ROUTE_PREFIX = '/terminals/';
export const PAGE_TOKEN_QUERY_NAME = 'token';
export const PAGE_TOKEN_HEADER = 'x-glimmervoid-page-token';
export const MACHINE_FRAME_MAX_BYTES = 1024 * 1024;
export const MACHINE_FRAME_MAX_FRAGMENTS = 16;
export const LINKED_MACHINES_MAX = 8;
export const MACHINE_ROW_LIMITS = { sessions: 200, idChars: 64, nameChars: 240, projectKeyChars: 16, repositoryKeyChars: 140, projectNameChars: 255, agentChars: 32, alertNoteChars: ATTENTION_NOTE_MAX_CHARS } as const;
const HOST_NAME_MAX_CHARS = 255;
const BUILD_MAX_CHARS = 64;
const PRINTABLE_LINE = /^[^\p{Cc}\p{Cs}]*$/u;

function printableLine(maxChars: number) {
  return z.string().max(maxChars).regex(PRINTABLE_LINE);
}

export const RemoteRefusal = z.enum(['not-owner', 'host-not-allowed', 'pairing-link-invalid']);
export type RemoteRefusal = z.infer<typeof RemoteRefusal>;

const MACHINE_ID_SHAPE_MESSAGE = 'machines[].id must be 1 to 32 lowercase letters, digits and dashes, starting with a letter or digit';
const MachineId = z.string({ error: MACHINE_ID_SHAPE_MESSAGE }).regex(/^[a-z0-9][a-z0-9-]{0,31}$/, { error: MACHINE_ID_SHAPE_MESSAGE });

function commandLineSchema(fieldName: string) {
  const error = `machines[].${fieldName} must be null or a list of 1 to 32 words, the program first, such as ["wakeonlan", "aa:bb:cc:dd:ee:ff"]`;
  return z.array(z.string({ error }).min(1, { error }).max(400, { error }), { error }).min(1, { error }).max(32, { error }).nullable().default(null);
}

function positiveWholeNumberSchema(fieldName: string, max = Number.MAX_SAFE_INTEGER) {
  const error = `machines[].${fieldName} must be null or a whole number ${max === Number.MAX_SAFE_INTEGER ? 'above 0' : `from 1 to ${max}`}`;
  return z.number({ error }).int({ error }).positive({ error }).max(max, { error }).nullable().default(null);
}

const WAKE_DEADLINE_MAX_SECONDS = 240;
export const MACHINE_NAME_MAX_CHARS = 40;
const MACHINE_NAME_SHAPE_MESSAGE = `machines[].name must be 1 to ${MACHINE_NAME_MAX_CHARS} characters`;
const MACHINE_URL_SHAPE_MESSAGE = 'machines[].url must be an http or https address, such as https://desktop.example.ts.net';

export const MachineEntry = z.strictObject({
  id: MachineId,
  name: z.string({ error: MACHINE_NAME_SHAPE_MESSAGE }).min(1, { error: MACHINE_NAME_SHAPE_MESSAGE }).max(MACHINE_NAME_MAX_CHARS, { error: MACHINE_NAME_SHAPE_MESSAGE }),
  url: z.url({ protocol: /^https?$/, error: MACHINE_URL_SHAPE_MESSAGE }),
  wakeCommand: commandLineSchema('wakeCommand'),
  sleepCommand: commandLineSchema('sleepCommand'),
  wakeDeadlineSeconds: positiveWholeNumberSchema('wakeDeadlineSeconds', WAKE_DEADLINE_MAX_SECONDS),
  idleSleepMinutes: positiveWholeNumberSchema('idleSleepMinutes'),
})
  .refine((entry) => entry.wakeCommand === null || entry.wakeDeadlineSeconds !== null, { error: 'machines[].wakeCommand needs wakeDeadlineSeconds beside it' })
  .refine((entry) => entry.idleSleepMinutes === null || entry.sleepCommand !== null, { error: 'machines[].idleSleepMinutes needs a sleepCommand beside it' });
export type MachineEntry = z.infer<typeof MachineEntry>;

export const MachineEntries = z.array(MachineEntry, { error: 'machines must be a list' })
  .max(LINKED_MACHINES_MAX, { error: `machines lists at most ${LINKED_MACHINES_MAX} machines` })
  .superRefine((entries, ctx) => {
    for (const field of ['id', 'name'] as const) {
      const seenValues = new Set<string>();
      for (const [index, entry] of entries.entries()) {
        if (seenValues.has(entry[field])) ctx.addIssue({ code: 'custom', path: [index, field], message: `machines[${index}].${field} "${entry[field]}" is declared more than once` });
        seenValues.add(entry[field]);
      }
    }
  });

const MachineInfoFields = z.object({
  protocol: z.number().int(),
  minProtocol: z.number().int().optional(),
  name: printableLine(HOST_NAME_MAX_CHARS),
  build: printableLine(BUILD_MAX_CHARS),
  liveSessionCount: z.number().int(),
  memoryAvailableMb: z.number().nullable(),
  nextSessionWakeAt: z.number().nullable(),
});

export const MachineInfo = MachineInfoFields.refine(
  (machineInfo) => machineInfo.minProtocol === undefined || machineInfo.minProtocol <= machineInfo.protocol,
  { error: 'minProtocol cannot exceed protocol' },
);
export type MachineInfo = z.infer<typeof MachineInfo>;

export const MachineVersion = MachineInfoFields.pick({ protocol: true, minProtocol: true, build: true });
export type MachineVersion = z.infer<typeof MachineVersion>;

const LinkedSessionState = SessionState.or(z.literal('UNKNOWN')).catch('UNKNOWN');

export const LinkedSessionId = printableLine(MACHINE_ROW_LIMITS.idChars).min(1);

export const GithubRepositoryKey = z.string().max(MACHINE_ROW_LIMITS.repositoryKeyChars).refine((key) => repoParts(key) !== null && key === githubRepoKey(key));

export const SessionAlertCategory = z.enum(['waiting', 'complete', 'failed']);
export type SessionAlertCategory = z.infer<typeof SessionAlertCategory>;
const SessionAlert = z.object({ category: SessionAlertCategory, sequence: z.number().int().positive(), agentNote: printableLine(MACHINE_ROW_LIMITS.alertNoteChars).nullable() });
export type SessionAlert = z.infer<typeof SessionAlert>;

export const SessionSummary = z.object({
  id: LinkedSessionId,
  name: printableLine(MACHINE_ROW_LIMITS.nameChars),
  projectKey: printableLine(MACHINE_ROW_LIMITS.projectKeyChars).min(1),
  repositoryKey: GithubRepositoryKey.nullable().catch(null),
  projectName: printableLine(MACHINE_ROW_LIMITS.projectNameChars),
  agent: printableLine(MACHINE_ROW_LIMITS.agentChars),
  state: LinkedSessionState,
  needsOperator: z.boolean(),
  unseenOutcome: UnseenOutcome.nullable().catch(null),
  alert: SessionAlert.nullable(),
  heldAskId: HeldAskId.nullable(),
  hasActiveAgents: z.boolean(),
  awaitingBackgroundTasks: z.boolean().optional(),
  lastWorkedAt: z.number().nullable(),
  parentSessionId: LinkedSessionId.nullable(),
});
export type SessionSummary = z.infer<typeof SessionSummary>;

export const HomeRepository = z.object({ path: z.string(), repositoryKey: GithubRepositoryKey });
export type HomeRepository = z.infer<typeof HomeRepository>;

export const MachineFeedFrame = z.discriminatedUnion('type', [
  z.object({ type: z.literal('summary'), info: MachineInfo, sessions: z.array(SessionSummary).max(MACHINE_ROW_LIMITS.sessions), isPartial: z.boolean(), latestAlertSequence: z.number().int().nonnegative(), alertRunId: z.uuid() }),
  z.object({ type: z.literal('rows'), info: MachineInfo.optional(), changed: z.array(SessionSummary).max(MACHINE_ROW_LIMITS.sessions), removedIds: z.array(LinkedSessionId).max(MACHINE_ROW_LIMITS.sessions) }),
]);
export type MachineFeedFrame = z.infer<typeof MachineFeedFrame>;

export const LinkedHomeId = z.uuid();

export const PlacedChildId = z.string().regex(/^agent-spawn-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
export const CHILD_MESSAGE_LIMITS = { textChars: 64 * 1024, withdrawnSeqs: 50, nameChars: 200, branchChars: 200, answerErrorChars: 4000, listedChildren: 4096 } as const;

const ChildMessage = z.object({
  seq: z.number().int().positive(),
  author: z.enum(['child', 'glimmervoid']),
  text: z.string().max(CHILD_MESSAGE_LIMITS.textChars),
  at: z.number(),
  wakes: z.boolean(),
  stopReason: ChildStopReason.optional(),
});
export type ChildMessage = z.infer<typeof ChildMessage>;

export const MachineChildFrame = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('child-news'),
    childId: PlacedChildId,
    message: ChildMessage.nullable(),
    withdrawnSeqs: z.array(z.number().int().positive()).max(CHILD_MESSAGE_LIMITS.withdrawnSeqs),
    droppedCount: z.number().int().nonnegative(),
    oldestUnreadSeq: z.number().int().positive(),
    hasEnded: z.boolean(),
    isWorktreeKept: z.boolean(),
  }),
  z.object({ type: z.literal('children-listed'), childIds: z.array(PlacedChildId).max(CHILD_MESSAGE_LIMITS.listedChildren) }),
]);
export type MachineChildFrame = z.infer<typeof MachineChildFrame>;
export type ChildNewsFrame = Extract<MachineChildFrame, { type: 'child-news' }>;

const VAULT_LIMITS = { projectChars: 4096, launchNames: 256, storeIdChars: 256, waitMs: 60_000, errorChars: 4000 } as const;
const VaultAskingSession = z.object({ id: LinkedSessionId, project: z.string().min(1).max(VAULT_LIMITS.projectChars) });
const VaultValues = z.record(SecretName, z.string());

export const VaultAsk = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('need'),
    session: VaultAskingSession,
    names: AgentNeedRequest.shape.names,
    reason: AgentNeedRequest.shape.reason.unwrap().nullable(),
    waitMs: z.number().int().nonnegative().max(VAULT_LIMITS.waitMs),
    rejected: AgentNeedRequest.shape.rejected.unwrap(),
  }),
  z.object({ kind: z.literal('env'), session: VaultAskingSession, only: AgentNeedRequest.shape.names }),
  z.object({ kind: z.literal('launch'), session: VaultAskingSession, names: z.array(SecretName).min(1).max(VAULT_LIMITS.launchNames) }),
  z.object({ kind: z.literal('move'), name: SecretName, value: SecretValue, storeId: z.string().min(1).max(VAULT_LIMITS.storeIdChars) }),
  z.object({ kind: z.literal('cards') }),
]);
export type VaultAsk = z.infer<typeof VaultAsk>;

export const MachineVaultFrame = z.object({ type: z.literal('vault-ask'), askId: z.uuid(), ask: VaultAsk });
export type MachineVaultFrame = z.infer<typeof MachineVaultFrame>;

export const ReceivedVaultFrame = MachineVaultFrame.extend({ ask: VaultAsk.nullable().catch(null) });
export type ReceivedVaultFrame = z.infer<typeof ReceivedVaultFrame>;

export const VaultReply = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('need'), reply: AgentNeedReply }),
  z.object({ kind: z.literal('env'), reply: AgentSecretsEnvReply }),
  z.object({ kind: z.literal('launch'), valuesByName: VaultValues }),
  z.object({ kind: z.literal('move'), isHeld: z.boolean() }),
  z.object({ kind: z.literal('cards'), sessionIds: z.array(LinkedSessionId) }),
  z.object({ kind: z.literal('refused'), error: z.string().max(VAULT_LIMITS.errorChars) }),
]);
export type VaultReply = z.infer<typeof VaultReply>;

export const VaultAnswer = z.object({ askId: z.uuid(), reply: VaultReply });
export type VaultAnswer = z.infer<typeof VaultAnswer>;

export const VaultCardNotice = z.object({ sessionId: LinkedSessionId, newNames: z.array(SecretName), isOpen: z.boolean() });
export type VaultCardNotice = z.infer<typeof VaultCardNotice>;

const StoredPlacement = z.strictObject({
  childId: PlacedChildId,
  childName: printableLine(CHILD_MESSAGE_LIMITS.nameChars).min(1),
  agentId: z.string().min(1),
  machineId: MachineId,
  machineName: z.string().min(1),
  parentId: z.string().min(1),
  readThroughSeq: z.number().int().nonnegative(),
  machineDroppedCount: z.number().int().nonnegative(),
  unreadDroppedCount: z.number().int().nonnegative(),
  hasEnded: z.boolean(),
  linkKind: z.enum(['outbound', 'hand']).optional(),
  handDeviceId: z.string().min(1).optional(),
  isHomeEgress: z.boolean().optional(),
});
export type StoredPlacement = z.infer<typeof StoredPlacement>;
export const PlacementRecordFile = z.strictObject({ version: z.literal(1), placements: z.record(z.string(), StoredPlacement) });
export type PlacementRecordFile = z.infer<typeof PlacementRecordFile>;

const GIT_BRANCH_NAME = /^(?![-./]|@$|HEAD$)(?!.*(?:\.\.|@\{|\/\/|\/\.|\.lock(?:\/|$)))[^\x00-\x20\x7f~^:?*[\\]*[^\x00-\x20\x7f~^:?*[\\/.]$/;
const BranchName = z.string().max(CHILD_MESSAGE_LIMITS.branchChars).regex(GIT_BRANCH_NAME, { error: 'must be a git branch name' });
const CommitSha = z.string().regex(/^[0-9a-f]{40,64}$/, { error: 'must be a git commit SHA' });

export const MachineWipSync = z.strictObject({
  parentHeadSha: CommitSha,
  dirtySnapshotSha: CommitSha.nullable(),
});
export type MachineWipSync = z.infer<typeof MachineWipSync>;

export const MachineSpawnRequest = z.strictObject({
  childId: PlacedChildId,
  childName: printableLine(CHILD_MESSAGE_LIMITS.nameChars).min(1),
  parent: z.strictObject({ id: LinkedSessionId, name: printableLine(CHILD_MESSAGE_LIMITS.nameChars), skipsPermissions: z.boolean(), saneYolo: z.boolean() }),
  repositoryKey: GithubRepositoryKey,
  integrationBranch: BranchName.nullable(),
  work: AgentSpawnRequest.omit({ name: true, resume: true, chrome: true, machine: true, outputContract: true, egress: true }).required({ agent: true }),
  outputContract: WireOutputContractSchema.optional(),
  wipSync: MachineWipSync.optional(),
  egressGrant: MachineEgressGrant.optional(),
});
export type MachineSpawnRequest = z.infer<typeof MachineSpawnRequest>;

export const ChildVerb = z.enum(['send', 'answer', 'close']);
export type ChildVerb = z.infer<typeof ChildVerb>;
export const ChildVerbRequest = {
  send: z.strictObject({ text: z.string().min(1).max(CHILD_MESSAGE_LIMITS.textChars) }),
  answer: z.union([
    z.strictObject({ ask: HeldAskId, answers: z.record(z.string(), z.string().min(1)) }),
    z.strictObject({ ask: HeldAskId, toOperator: z.literal(true) }),
  ]),
  close: z.strictObject({ discard: z.boolean(), cause: z.enum(['parent-closed', 'parent-ended']) }),
} as const satisfies Record<ChildVerb, z.ZodType>;
export type ChildVerbRequestOf<Verb extends ChildVerb> = z.infer<(typeof ChildVerbRequest)[Verb]>;

export const MachineChildReply = z.union([
  z.object({ ok: z.literal(true), warning: z.string().max(CHILD_MESSAGE_LIMITS.answerErrorChars).optional() }),
  z.object({ ok: z.literal(false), error: z.string().max(CHILD_MESSAGE_LIMITS.answerErrorChars) }),
]);
export type MachineChildReply = z.infer<typeof MachineChildReply>;

export const HandWireFrame = createHandWireFrameSchema({ info: MachineInfo, feedFrame: MachineFeedFrame, childFrame: MachineChildFrame, homeId: LinkedHomeId, machineId: MachineId });
export type HandWireFrame = z.infer<typeof HandWireFrame>;

export const SESSION_REPLY_LIMITS = { textChars: 4000, questionChars: 300, options: 10, optionChars: 200, reasonChars: 100 } as const;
export const SessionReplyRequest = z.strictObject({ text: z.string().min(1).max(SESSION_REPLY_LIMITS.textChars), askToken: z.string().regex(/^[0-9a-f]{8}$/).nullable() });
export type SessionReplyRequest = z.infer<typeof SessionReplyRequest>;
export const SessionReplyOutcome = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('sent') }),
  z.object({ kind: z.literal('answered'), option: printableLine(SESSION_REPLY_LIMITS.optionChars) }),
  z.object({ kind: z.literal('not-taken'), reason: printableLine(SESSION_REPLY_LIMITS.reasonChars) }),
  z.object({ kind: z.literal('no-longer-waiting') }),
  z.object({
    kind: z.literal('asks'),
    askId: HeldAskId,
    question: printableLine(SESSION_REPLY_LIMITS.questionChars),
    optionLabels: z.array(printableLine(SESSION_REPLY_LIMITS.optionChars)).max(SESSION_REPLY_LIMITS.options),
    isForAnotherQuestion: z.boolean(),
  }),
  z.object({ kind: z.literal('ended') }),
]);
export type SessionReplyOutcome = z.infer<typeof SessionReplyOutcome>;

const MachineLinkState = z.enum(['connecting', 'connected', 'unreachable', 'waking', 'asleep', 'incompatible']);
export type MachineLinkState = z.infer<typeof MachineLinkState>;

const MachineReasonCode = z.enum(['pairing-lost', 'not-owner', 'host-not-allowed', 'credentials-unreadable', 'not-understood', 'update-that-machine', 'update-this-machine', 'wake-failed', 'sleep-failed']);
export type MachineReasonCode = z.infer<typeof MachineReasonCode>;
const MachineReason = z.object({ code: MachineReasonCode, detail: z.string().optional() });
export type MachineReason = z.infer<typeof MachineReason>;

export const MachineUpdateState = z.enum(['idle', 'syncing', 'restarting', 'waiting-for-idle', 'failed']);
export type MachineUpdateState = z.infer<typeof MachineUpdateState>;
const MachineUpdateDirection = z.enum(['update-this-machine', 'update-that-machine']);
export type MachineUpdateDirection = z.infer<typeof MachineUpdateDirection>;
export const MachineUpdateNotice = z.object({
  direction: MachineUpdateDirection,
  state: MachineUpdateState,
  detail: printableLine(240).nullable().optional(),
});
export type MachineUpdateNotice = z.infer<typeof MachineUpdateNotice>;

const SHA256_HEX = /^[0-9a-f]{64}$/;
const RELEASE_VERSION_TEXT = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/;
const ReleaseVersion = z.string().max(BUILD_MAX_CHARS).regex(RELEASE_VERSION_TEXT);
export const MACHINE_UPDATE_BINARY_MAX_FILE_BYTES = 768 * 1024 * 1024;
const MACHINE_UPDATE_BINARY_MAX_FILES = 8;

export const MachineUpdateOutcome = z.enum([
  'restarting',
  'waiting-for-idle',
  'no-release',
  'ineligible',
  'busy',
  'unsupported',
  'failed',
]);
export type MachineUpdateOutcome = z.infer<typeof MachineUpdateOutcome>;

export const MachineUpdateReleaseRequest = z.object({
  requestedVersion: ReleaseVersion.optional(),
});
export type MachineUpdateReleaseRequest = z.infer<typeof MachineUpdateReleaseRequest>;

export const MachineUpdateReleaseReply = z.object({
  ok: z.boolean(),
  outcome: MachineUpdateOutcome,
  detail: printableLine(240).nullable().optional(),
});
export type MachineUpdateReleaseReply = z.infer<typeof MachineUpdateReleaseReply>;

export const MachineUpdateBinaryFileSpec = z.object({
  fileName: printableLine(128).min(1),
  sizeBytes: z.number().int().positive().max(MACHINE_UPDATE_BINARY_MAX_FILE_BYTES),
  sha256: z.string().regex(SHA256_HEX),
});
export type MachineUpdateBinaryFileSpec = z.infer<typeof MachineUpdateBinaryFileSpec>;

export const MachineUpdateBinaryPlanRequest = z.object({
  platform: printableLine(32).min(1),
  arch: printableLine(32).min(1),
  targetVersion: ReleaseVersion,
  files: z.array(MachineUpdateBinaryFileSpec).min(1).max(MACHINE_UPDATE_BINARY_MAX_FILES),
});
export type MachineUpdateBinaryPlanRequest = z.infer<typeof MachineUpdateBinaryPlanRequest>;

export const MachineUpdateBinaryPlanReply = z.union([
  z.object({
    ok: z.literal(true),
    sessionId: z.uuid(),
    neededFiles: z.array(printableLine(128).min(1)).max(MACHINE_UPDATE_BINARY_MAX_FILES),
  }),
  z.object({
    ok: z.literal(false),
    outcome: MachineUpdateOutcome,
    detail: printableLine(240).nullable().optional(),
  }),
]);
export type MachineUpdateBinaryPlanReply = z.infer<typeof MachineUpdateBinaryPlanReply>;

export const MachineUpdateBinaryUploadReply = z.union([
  z.object({ ok: z.literal(true), fileName: printableLine(128).min(1), sizeBytes: z.number().int().nonnegative() }),
  z.object({ ok: z.literal(false), outcome: MachineUpdateOutcome, detail: printableLine(240).nullable().optional() }),
]);
export type MachineUpdateBinaryUploadReply = z.infer<typeof MachineUpdateBinaryUploadReply>;

export const MachineUpdateBinaryCommitRequest = z.object({
  targetVersion: ReleaseVersion,
});
export type MachineUpdateBinaryCommitRequest = z.infer<typeof MachineUpdateBinaryCommitRequest>;

export const MachineUpdateBinaryCommitReply = z.object({
  ok: z.boolean(),
  outcome: MachineUpdateOutcome,
  detail: printableLine(240).nullable().optional(),
});
export type MachineUpdateBinaryCommitReply = z.infer<typeof MachineUpdateBinaryCommitReply>;

export const LinkedMachine = z.object({
  id: MachineId,
  name: z.string(),
  state: LinkedMachineState,
  reason: MachineReason.nullable(),
  isPartial: z.boolean(),
  canWake: z.boolean(),
  canOpenFrame: z.boolean().optional(),
  negotiatedProtocol: z.number().int().nullable().optional(),
  updateNotice: MachineUpdateNotice.nullable().optional(),
});
export type LinkedMachine = z.infer<typeof LinkedMachine>;

export const MachineViewEntry = z.strictObject({
  ...MachineEntry.shape,
  url: MachineEntry.shape.url.nullable(),
});
export type MachineViewEntry = z.infer<typeof MachineViewEntry>;

export const MachineView = z.object({
  entry: MachineViewEntry,
  state: MachineLinkState,
  reason: MachineReason.nullable(),
  info: MachineInfo.nullable(),
  sessions: z.array(SessionSummary),
  isPartial: z.boolean(),
  problem: z.string().nullable(),
  failedSleep: z.string().nullable(),
  localAgents: z.array(printableLine(MACHINE_ROW_LIMITS.agentChars)).max(HAND_LINK_WIRE_PROFILE.maxLocalAgents).optional(),
  localLoginAgents: z.array(printableLine(MACHINE_ROW_LIMITS.agentChars)).max(HAND_LINK_WIRE_PROFILE.maxLocalAgents).optional(),
});
export type MachineView = z.infer<typeof MachineView>;

export const MachineAddRequest = z.strictObject({ ...MachinePairingOffer.shape, isOneWay: z.boolean().optional() });
export type MachineAddRequest = z.infer<typeof MachineAddRequest>;
export const MachineRemoveRequest = z.strictObject({ name: z.string() });

const CliSession = SessionSummary.extend({ taskTitle: printableLine(MACHINE_ROW_LIMITS.nameChars).nullish() })
  .transform(({ taskTitle, ...session }) => ({ ...session, name: taskTitle ?? session.name }));
export const ListedMachine = MachineView.extend({
  entry: z.object(MachineViewEntry.shape).omit({ wakeCommand: true, sleepCommand: true }),
  sessions: z.array(CliSession),
});
export type ListedMachine = z.infer<typeof ListedMachine>;
export const MachineListReply = z.object({ machines: z.array(ListedMachine) });
export const MachineReply = z.object({ machine: ListedMachine, linkBack: MachineLinkBackOutcome.optional() });

const MACHINE_CLI_V2_VERSION = 2;
const LEGACY_CLI_NAME_LIMIT = 64;
const LEGACY_HAND_PLACEHOLDER_URL = 'https://dialed-in.invalid';

export function machineForCli(machine: ListedMachine, version: unknown) {
  const cliVersion = parseMachineCliVersion(version);
  if (cliVersion >= MACHINE_CLI_HANDS_MIN_VERSION) return machine;
  const legacyEntry = machine.entry.url === null ? { ...machine.entry, url: LEGACY_HAND_PLACEHOLDER_URL } : machine.entry;
  if (cliVersion >= MACHINE_CLI_V2_VERSION) return { ...machine, entry: legacyEntry };
  const sessions = machine.sessions.map((session) => session.name.length <= LEGACY_CLI_NAME_LIMIT
    ? { ...session, taskTitle: null }
    : { ...session, name: session.id, taskTitle: session.name });
  return { ...machine, entry: legacyEntry, sessions };
}

export const MachineSleep = z.strictObject({ dueWakeAt: z.number().nullable() });
export type MachineSleep = z.infer<typeof MachineSleep>;
