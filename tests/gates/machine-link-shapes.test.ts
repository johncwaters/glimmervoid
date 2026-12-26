import '../helpers/isolate-home.ts';
import { createHash } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { AgentModelCatalog } from '../../shared/contracts/agent-models.ts';
import { MACHINE_MESSAGE_TYPES, TYPES_SENT_TO_MACHINE } from '../../public/state/session-servers-core.ts';
import { ClientMessage, ServerMessage } from '../../shared/contracts/control-messages.ts';
import { DATA_ATTACH_HISTORY_PARAM, DATA_ATTACH_OUTPUT_PARAM, DATA_ATTACH_PAUSED_OUTPUT, DataClientMessage, InputAckFrame, OutputBeatFrame, PtySizeFrame } from '../../shared/contracts/data-messages.ts';
import { LinkPreview } from '../../shared/contracts/link-preview.ts';
import { ChildVerbRequest, CONTROL_ROUTE, CONTROL_TOKEN_ROUTE, LINK_PREVIEW_ROUTE, LINKED_HOME_HEADER, MACHINE_CHILDREN_ROUTE, MACHINE_FEED_ROUTE, MACHINE_INFO_ROUTE, MACHINE_LINK_PROTOCOL_VERSION, MACHINE_SESSIONS_ROUTE, MachineChildFrame, MachineChildReply, MachineFeedFrame, MachineInfo, MachineSpawnRequest, PAGE_TOKEN_HEADER, PAGE_TOKEN_QUERY_NAME, REMOTE_REFUSAL_HEADER, RemoteRefusal, SESSION_REPLY_PATH_SUFFIX, SessionReplyOutcome, SessionReplyRequest, TERMINAL_ROUTE_PREFIX } from '../../shared/contracts/machines.ts';
import { TRANSFER_PATH, TransferReply, TransferRequest } from '../../shared/contracts/transfer-messages.ts';
import { FRAME_OPEN_ROUTE, FRAME_ROUTE, WHITEBOARD_ASSET_ROUTE } from '../../shared/contracts/whiteboard.ts';
import { COOKIE_NAME } from '../../server/core/cookie.ts';
import { PAIR_PATH_PREFIX } from '../../server/core/request-trust.ts';
import { readTracked } from '../helpers/tracked-files.ts';

const SHAPES_FILE = 'tests/gates/machine-link-shapes.json';
const NOT_CROSSING = 'none';
const SETUP_SKILL_FILE = 'session/remote-setup/SKILL.md';
const LINK_ADDRESSES = [
  MACHINE_FEED_ROUTE, REMOTE_REFUSAL_HEADER, TRANSFER_PATH, CONTROL_ROUTE, CONTROL_TOKEN_ROUTE, LINK_PREVIEW_ROUTE, TERMINAL_ROUTE_PREFIX, PAGE_TOKEN_QUERY_NAME, PAGE_TOKEN_HEADER,
  DATA_ATTACH_HISTORY_PARAM, DATA_ATTACH_OUTPUT_PARAM, DATA_ATTACH_PAUSED_OUTPUT, FRAME_ROUTE, FRAME_OPEN_ROUTE, WHITEBOARD_ASSET_ROUTE,
  PAIR_PATH_PREFIX, COOKIE_NAME, SESSION_REPLY_PATH_SUFFIX,
] as const;

type DigestByShape = Readonly<Record<string, string>>;

interface CompatibleChange {
  digestByShape: DigestByShape;
  reason: string;
}

interface RecordedShapes {
  protocol: number;
  digestByShape: DigestByShape;
  readCorrectlyByOlder: readonly CompatibleChange[];
}

function withoutWording(key: string, value: unknown): unknown {
  return key === 'description' && typeof value === 'string' ? undefined : value;
}

function digestOf(schema: z.ZodType): string {
  const wireShape = JSON.stringify(z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }), withoutWording);
  return createHash('sha256').update(wireShape).digest('hex').slice(0, 16);
}

function messageDigests(prefix: string, contract: typeof ClientMessage | typeof ServerMessage, crosses: (type: string) => boolean): [string, string][] {
  return contract.options.flatMap((option): [string, string][] => {
    const type = option.shape.type.value;
    return crosses(type) ? [[`${prefix} ${type}`, digestOf(option)]] : [];
  });
}

function currentDigestByShape(): DigestByShape {
  return Object.fromEntries([
    ...messageDigests('to-machine', ClientMessage, (type) => TYPES_SENT_TO_MACHINE.includes(type)),
    ...messageDigests('from-machine', ServerMessage, (type) => MACHINE_MESSAGE_TYPES.includes(type)),
    ['from-machine settings agentModels', digestOf(AgentModelCatalog)],
    ['child routes', digestOf(z.literal([MACHINE_CHILDREN_ROUTE, MACHINE_INFO_ROUTE, LINKED_HOME_HEADER]))],
    ['child from-machine', digestOf(MachineChildFrame)],
    ['child reply', digestOf(MachineChildReply)],
    ['child spawn', digestOf(MachineSpawnRequest)],
    ...Object.entries(ChildVerbRequest).map(([verb, request]): [string, string] => [`child ${verb}`, digestOf(request)]),
    ['link addresses', digestOf(z.literal(LINK_ADDRESSES))],
    ['link feed-frame', digestOf(MachineFeedFrame)],
    ['link info', digestOf(MachineInfo)],
    ['link refusal', digestOf(RemoteRefusal)],
    ['link-preview from-machine', digestOf(LinkPreview)],
    ['terminal to-machine', digestOf(DataClientMessage)],
    ['terminal from-machine', digestOf(z.union([PtySizeFrame, OutputBeatFrame, InputAckFrame]))],
    ['session reply', digestOf(SessionReplyRequest)],
    ['session reply-outcome', digestOf(SessionReplyOutcome)],
    ['session routes', digestOf(z.literal([MACHINE_SESSIONS_ROUTE]))],
    ['transfer to-machine', digestOf(TransferRequest)],
    ['transfer from-machine', digestOf(TransferReply)],
  ]);
}

function undecidedChanges(recorded: RecordedShapes, current: DigestByShape): DigestByShape {
  const accepted: DigestByShape = Object.assign({}, recorded.digestByShape, ...recorded.readCorrectlyByOlder.map(({ digestByShape }) => digestByShape));
  const shapeNames = new Set([...Object.keys(accepted), ...Object.keys(current)]);
  return Object.fromEntries([...shapeNames].flatMap((shapeName) => {
    const digest = current[shapeName] ?? NOT_CROSSING;
    return digest === (accepted[shapeName] ?? NOT_CROSSING) ? [] : [[shapeName, digest]];
  }));
}

function shapeProblems(recorded: RecordedShapes, current: DigestByShape, protocol: number): string[] {
  if (recorded.protocol !== protocol) {
    return [`MACHINE_LINK_PROTOCOL_VERSION is ${protocol} and ${SHAPES_FILE} records ${recorded.protocol}. Replace that file with: ${JSON.stringify({ protocol, digestByShape: current, readCorrectlyByOlder: [] }, null, 2)}`];
  }
  const unexplained = recorded.readCorrectlyByOlder.filter(({ reason }) => reason.trim() === '').map(() => `${SHAPES_FILE}: a readCorrectlyByOlder record needs a reason that says why both sides read the change correctly`);
  const undecided = undecidedChanges(recorded, current);
  if (Object.keys(undecided).length === 0) return unexplained;
  return [
    ...unexplained,
    `What linked machines send each other changed: ${Object.keys(undecided).join(', ')}. Two machines link when both say protocol ${protocol}, and one of them may run a build from before this change. ` +
      'Decide what that build does with a new message, and what this one does with an old message. ' +
      `If either side would drop or misread it, or you are not sure: raise MACHINE_LINK_PROTOCOL_VERSION in shared/contracts/machines.ts and run this gate again, which prints the new ${SHAPES_FILE}. ` +
      `If both sides read it correctly: append ${JSON.stringify({ digestByShape: undecided, reason: '<why both sides read it correctly>' })} to readCorrectlyByOlder in ${SHAPES_FILE}. ` +
      'Never edit its digestByShape while the protocol number stays the same.',
  ];
}

test('a changed shape that crosses to or from a linked machine raises the link protocol or is recorded as read correctly by an older machine', () => {
  const recorded: RecordedShapes = JSON.parse(readTracked(SHAPES_FILE));
  const problems = shapeProblems(recorded, currentDigestByShape(), MACHINE_LINK_PROTOCOL_VERSION);
  assert.ok(problems.length === 0, problems.join('\n'));
});

test('the link protocol check the setup skill runs on a release yields the running number', () => {
  const [, contractPath, declarationText] = readTracked(SETUP_SKILL_FILE).match(/\/v<version>\/(\S+) \| grep '([^']+)'/) ?? assert.fail(`${SETUP_SKILL_FILE} checks no release source`);
  const printedLines = readTracked(contractPath).split('\n').filter((line) => line.includes(declarationText));
  assert.deepEqual(printedLines.map((line) => line.match(/= (\d+);$/)?.[1]), [String(MACHINE_LINK_PROTOCOL_VERSION)], `${SETUP_SKILL_FILE} greps '${declarationText}' in ${contractPath} at a release tag, and a shipped skill cannot follow a change to either`);
});

test('machine-link-shapes gate fails on a planted change, addition and removal until one of the two decisions is recorded', () => {
  const strictElement = digestOf(z.object({ kind: z.enum(['text']) }));
  const widerElement = digestOf(z.object({ kind: z.enum(['text', 'video']) }));
  const recorded: RecordedShapes = { protocol: 1, digestByShape: { changed: strictElement, removed: strictElement }, readCorrectlyByOlder: [] };
  const current = { changed: widerElement, added: strictElement };

  const undecided = { changed: widerElement, removed: NOT_CROSSING, added: strictElement };
  assert.deepEqual(undecidedChanges(recorded, current), undecided);
  assert.equal(shapeProblems(recorded, current, 1).length, 1);
  assert.deepEqual(shapeProblems({ ...recorded, readCorrectlyByOlder: [{ digestByShape: undecided, reason: 'planted' }] }, current, 1), []);
  assert.equal(shapeProblems({ ...recorded, readCorrectlyByOlder: [{ digestByShape: undecided, reason: ' ' }] }, current, 1).length, 1);
  assert.equal(shapeProblems(recorded, current, 2).length, 1);
  assert.deepEqual(shapeProblems({ protocol: 2, digestByShape: current, readCorrectlyByOlder: [] }, current, 2), []);
});
