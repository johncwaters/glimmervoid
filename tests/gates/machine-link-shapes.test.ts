import '../helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { AgentModelCatalog } from '../../shared/contracts/agent-models.ts';
import { MACHINE_MESSAGE_TYPES, TYPES_SENT_TO_MACHINE } from '../../public/state/session-servers-core.ts';
import { ClientMessage, ServerMessage } from '../../shared/contracts/control-messages.ts';
import { DATA_ATTACH_HISTORY_PARAM, DATA_ATTACH_OUTPUT_PARAM, DATA_ATTACH_PAUSED_OUTPUT, DataClientMessage, InputAckFrame, OutputBeatFrame, PtySizeFrame } from '../../shared/contracts/data-messages.ts';
import { LinkPreview } from '../../shared/contracts/link-preview.ts';
import { ChildVerbRequest, CONTROL_ROUTE, CONTROL_TOKEN_ROUTE, LINK_PREVIEW_ROUTE, LINKED_HOME_HEADER, MACHINE_CHILDREN_ROUTE, MACHINE_FEED_ROUTE, MACHINE_INFO_ROUTE, MACHINE_LINK_MIN_PROTOCOL_VERSION, MACHINE_LINK_PROTOCOL_VERSION, MACHINE_SESSIONS_ROUTE, MACHINE_UPDATE_ENDPOINTS, MACHINE_UPDATE_MIN_PROTOCOL, MachineChildFrame, MachineChildReply, MachineFeedFrame, MachineInfo, MachineSpawnRequest, MachineUpdateBinaryCommitReply, MachineUpdateBinaryCommitRequest, MachineUpdateBinaryPlanReply, MachineUpdateBinaryPlanRequest, MachineUpdateBinaryUploadReply, MachineUpdateReleaseReply, MachineUpdateReleaseRequest, PAGE_TOKEN_HEADER, PAGE_TOKEN_QUERY_NAME, REMOTE_REFUSAL_HEADER, RemoteRefusal, SESSION_REPLY_PATH_SUFFIX, SessionReplyOutcome, SessionReplyRequest, TERMINAL_ROUTE_PREFIX, LINKED_HOME_PROTOCOL_HEADER, HOME_VAULT_MIN_PROTOCOL, MACHINE_VAULT_ANSWER_ROUTE, MACHINE_VAULT_CARD_ROUTE, MachineVaultFrame, VaultAnswer, VaultCardNotice } from '../../shared/contracts/machines.ts';
import { shippedProgramFileNames } from '../../server/core/runtime-paths.ts';
import { TRANSFER_PATH, TransferReply, TransferRequest } from '../../shared/contracts/transfer-messages.ts';
import { FRAME_OPEN_ROUTE, FRAME_ROUTE, WHITEBOARD_ASSET_ROUTE } from '../../shared/contracts/whiteboard.ts';
import { COOKIE_NAME } from '../../server/core/cookie.ts';
import { PAIR_PATH_PREFIX } from '../../server/core/request-trust.ts';
import { readTracked } from '../helpers/tracked-files.ts';
import { digestOf } from '../helpers/wire-shape-digest.ts';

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
  minProtocol: number;
  updateMinProtocol?: number;
  floorDigestByShape: DigestByShape;
  updateFloorDigestByShape?: DigestByShape;
  digestByShape: DigestByShape;
  readCorrectlyByOlder: readonly CompatibleChange[];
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
    ['update routes', digestOf(z.literal([
      MACHINE_UPDATE_ENDPOINTS.minProtocol,
      MACHINE_UPDATE_ENDPOINTS.release.method, MACHINE_UPDATE_ENDPOINTS.release.path,
      MACHINE_UPDATE_ENDPOINTS.binaryPlan.method, MACHINE_UPDATE_ENDPOINTS.binaryPlan.path,
      MACHINE_UPDATE_ENDPOINTS.binaryUpload.method, MACHINE_UPDATE_ENDPOINTS.binaryUpload.prefix,
      MACHINE_UPDATE_ENDPOINTS.binaryCommit.method, MACHINE_UPDATE_ENDPOINTS.binaryCommit.prefix, MACHINE_UPDATE_ENDPOINTS.binaryCommit.suffix,
    ]))],
    ['vault addresses', digestOf(z.literal([LINKED_HOME_PROTOCOL_HEADER, String(HOME_VAULT_MIN_PROTOCOL), MACHINE_VAULT_ANSWER_ROUTE, MACHINE_VAULT_CARD_ROUTE]))],
    ['vault ask', digestOf(MachineVaultFrame)],
    ['vault answer', digestOf(VaultAnswer)],
    ['vault card', digestOf(VaultCardNotice)],
    ['update shipped-programs', digestOf(z.literal([...shippedProgramFileNames('linux'), ...shippedProgramFileNames('win32')]))],
    ['update release-request', digestOf(MachineUpdateReleaseRequest)],
    ['update release-reply', digestOf(MachineUpdateReleaseReply)],
    ['update binary-plan-request', digestOf(MachineUpdateBinaryPlanRequest)],
    ['update binary-plan-reply', digestOf(MachineUpdateBinaryPlanReply)],
    ['update binary-upload-reply', digestOf(MachineUpdateBinaryUploadReply)],
    ['update binary-commit-request', digestOf(MachineUpdateBinaryCommitRequest)],
    ['update binary-commit-reply', digestOf(MachineUpdateBinaryCommitReply)],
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

function floorCompatibilityProblems(recorded: RecordedShapes, current: DigestByShape, minProtocol: number): string[] {
  const acceptedForFloor: Record<string, string> = { ...recorded.floorDigestByShape };
  for (const entry of recorded.readCorrectlyByOlder) Object.assign(acceptedForFloor, entry.digestByShape);
  const removedFloorShapes = Object.keys(recorded.floorDigestByShape).filter((shapeName) => !(shapeName in current));
  const unapprovedFloorMutations = Object.keys(recorded.floorDigestByShape).filter(
    (shapeName) => shapeName in current && current[shapeName] !== acceptedForFloor[shapeName],
  );
  const problems: string[] = [];
  if (removedFloorShapes.length > 0) {
    problems.push(`Removed shapes still required by peers at MACHINE_LINK_MIN_PROTOCOL_VERSION=${minProtocol}: ${removedFloorShapes.join(', ')}. Raise MACHINE_LINK_MIN_PROTOCOL_VERSION alongside MACHINE_LINK_PROTOCOL_VERSION to drop them.`);
  }
  if (unapprovedFloorMutations.length > 0) {
    const mutationDigests = Object.fromEntries(unapprovedFloorMutations.map((shapeName) => [shapeName, current[shapeName]]));
    problems.push(
      `Changed shapes present at MACHINE_LINK_MIN_PROTOCOL_VERSION=${minProtocol}: ${unapprovedFloorMutations.join(', ')}. ` +
      `Either raise MACHINE_LINK_MIN_PROTOCOL_VERSION alongside MACHINE_LINK_PROTOCOL_VERSION if older peers would misread them, or append ${JSON.stringify({ digestByShape: mutationDigests, reason: '<why peers at minProtocol read this safely>' })} to readCorrectlyByOlder in ${SHAPES_FILE}.`,
    );
  }
  return problems;
}

function updateFloorProblems(recorded: RecordedShapes, current: DigestByShape, updateMinProtocol: number): string[] {
  const floor = recorded.updateFloorDigestByShape;
  if (floor === undefined || recorded.updateMinProtocol === undefined) return [];
  if (updateMinProtocol < recorded.updateMinProtocol) {
    return [`MACHINE_UPDATE_MIN_PROTOCOL (${updateMinProtocol}) cannot drop below recorded updateMinProtocol (${recorded.updateMinProtocol})`];
  }
  if (updateMinProtocol > recorded.updateMinProtocol) return [];
  const accepted: Record<string, string> = { ...floor };
  for (const entry of recorded.readCorrectlyByOlder) Object.assign(accepted, entry.digestByShape);
  const removed = Object.keys(floor).filter((name) => !(name in current));
  const mutated = Object.keys(floor).filter((name) => name in current && current[name] !== accepted[name]);
  const problems: string[] = [];
  if (removed.length > 0) {
    problems.push(`Removed update shapes still required by peers at MACHINE_UPDATE_MIN_PROTOCOL=${updateMinProtocol}: ${removed.join(', ')}. Raise MACHINE_UPDATE_MIN_PROTOCOL alongside MACHINE_LINK_PROTOCOL_VERSION.`);
  }
  if (mutated.length > 0) {
    const mutationDigests = Object.fromEntries(mutated.map((name) => [name, current[name]]));
    problems.push(`Changed update shapes present at MACHINE_UPDATE_MIN_PROTOCOL=${updateMinProtocol}: ${mutated.join(', ')}. Raise MACHINE_UPDATE_MIN_PROTOCOL or append ${JSON.stringify({ digestByShape: mutationDigests, reason: '<why protocol-20 peers read this safely>' })} to readCorrectlyByOlder in ${SHAPES_FILE}.`);
  }
  return problems;
}

function shapeProblems(recorded: RecordedShapes, current: DigestByShape, protocol: number, minProtocol: number, updateMinProtocol = MACHINE_UPDATE_MIN_PROTOCOL): string[] {
  if (minProtocol < 1 || minProtocol > protocol) {
    return [`MACHINE_LINK_MIN_PROTOCOL_VERSION (${minProtocol}) must be between 1 and MACHINE_LINK_PROTOCOL_VERSION (${protocol})`];
  }
  if (minProtocol < recorded.minProtocol) {
    return [`MACHINE_LINK_MIN_PROTOCOL_VERSION (${minProtocol}) cannot drop below recorded minProtocol (${recorded.minProtocol})`];
  }
  if (protocol < recorded.protocol) {
    return [`MACHINE_LINK_PROTOCOL_VERSION (${protocol}) cannot drop below recorded protocol (${recorded.protocol})`];
  }
  const unexplained = recorded.readCorrectlyByOlder.filter(({ reason }) => reason.trim() === '').map(() => `${SHAPES_FILE}: a readCorrectlyByOlder record needs a reason that says why both sides read the change correctly`);
  if (minProtocol > recorded.minProtocol) {
    return [
      ...unexplained,
      `MACHINE_LINK_PROTOCOL_VERSION is ${protocol} (min ${minProtocol}) and ${SHAPES_FILE} records ${recorded.protocol} (min ${recorded.minProtocol}). Replace that file with: ${JSON.stringify({ protocol, minProtocol, floorDigestByShape: current, digestByShape: current, readCorrectlyByOlder: [] }, null, 2)}`,
    ];
  }
  const floorProblems = [...floorCompatibilityProblems(recorded, current, minProtocol), ...updateFloorProblems(recorded, current, updateMinProtocol)];
  if (floorProblems.length > 0) return [...unexplained, ...floorProblems];
  if (recorded.protocol !== protocol) {
    const keptCompatibility = recorded.readCorrectlyByOlder.filter(({ digestByShape }) => Object.keys(digestByShape).some((shapeName) => shapeName in recorded.floorDigestByShape));
    return [
      ...unexplained,
      `MACHINE_LINK_PROTOCOL_VERSION is ${protocol} (min ${minProtocol}) and ${SHAPES_FILE} records ${recorded.protocol} (min ${recorded.minProtocol}). Replace that file with: ${JSON.stringify({ protocol, minProtocol, floorDigestByShape: recorded.floorDigestByShape, digestByShape: current, readCorrectlyByOlder: keptCompatibility }, null, 2)}`,
    ];
  }
  const undecided = undecidedChanges(recorded, current);
  if (Object.keys(undecided).length === 0) return unexplained;
  return [
    ...unexplained,
    `What linked machines send each other changed: ${Object.keys(undecided).join(', ')}. Two machines link when their [minProtocol, protocol] ranges overlap (currently [${minProtocol}, ${protocol}]). ` +
      'For a purely additive new shape: raise MACHINE_LINK_PROTOCOL_VERSION while keeping MACHINE_LINK_MIN_PROTOCOL_VERSION unchanged and rerun this gate. ' +
      `For a breaking change to an existing shape at protocol ${minProtocol}: raise both MACHINE_LINK_PROTOCOL_VERSION and MACHINE_LINK_MIN_PROTOCOL_VERSION. ` +
      `If both sides already read a changed floor shape safely: append ${JSON.stringify({ digestByShape: undecided, reason: '<why both sides read it correctly>' })} to readCorrectlyByOlder in ${SHAPES_FILE}.`,
  ];
}

test('a changed shape that crosses to or from a linked machine raises the link protocol or is recorded as read correctly by an older machine', () => {
  const recorded: RecordedShapes = JSON.parse(readTracked(SHAPES_FILE));
  const problems = shapeProblems(recorded, currentDigestByShape(), MACHINE_LINK_PROTOCOL_VERSION, MACHINE_LINK_MIN_PROTOCOL_VERSION);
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
  const floorShapes = { changed: strictElement, removed: strictElement };
  const recorded: RecordedShapes = { protocol: 1, minProtocol: 1, floorDigestByShape: floorShapes, digestByShape: floorShapes, readCorrectlyByOlder: [] };
  const current = { changed: widerElement, added: strictElement };
  const additiveOnly = { ...floorShapes, added: strictElement };

  const undecided = { changed: widerElement, removed: NOT_CROSSING, added: strictElement };
  assert.deepEqual(undecidedChanges(recorded, current), undecided);
  assert.ok(shapeProblems(recorded, current, 1, 1).length >= 1);
  assert.ok(shapeProblems(recorded, current, 2, 1).some((problem) => problem.includes('Removed shapes still required')), 'protocol-only bump cannot drop a floor shape');
  assert.ok(shapeProblems(recorded, { changed: widerElement, removed: strictElement }, 2, 1).some((problem) => problem.includes('Changed shapes present at')), 'protocol-only bump cannot mutate a floor shape silently');
  assert.equal(shapeProblems(recorded, additiveOnly, 2, 1).length, 1, 'additive bump asks to update recorded shapes');
  assert.deepEqual(shapeProblems({ protocol: 2, minProtocol: 1, floorDigestByShape: floorShapes, digestByShape: additiveOnly, readCorrectlyByOlder: [] }, additiveOnly, 2, 1), []);
  assert.deepEqual(shapeProblems({ protocol: 2, minProtocol: 1, floorDigestByShape: floorShapes, digestByShape: { changed: widerElement, removed: strictElement }, readCorrectlyByOlder: [{ digestByShape: { changed: widerElement }, reason: 'compatible optional field' }] }, { changed: widerElement, removed: strictElement }, 2, 1), []);
  assert.equal(shapeProblems({ ...recorded, readCorrectlyByOlder: [{ digestByShape: { changed: widerElement }, reason: ' ' }] }, { changed: widerElement, removed: strictElement }, 1, 1).length, 1);
  assert.deepEqual(shapeProblems({ protocol: 2, minProtocol: 2, floorDigestByShape: current, digestByShape: current, readCorrectlyByOlder: [] }, current, 2, 2), [], 'raising minProtocol allows breaking floor changes');
  assert.equal(shapeProblems(recorded, floorShapes, 1, 0).length, 1, 'minProtocol < 1 is refused');
  assert.equal(shapeProblems({ ...recorded, protocol: 2, minProtocol: 2 }, floorShapes, 2, 1).length, 1, 'lowering minProtocol is refused');
  assert.equal(shapeProblems({ protocol: 2, minProtocol: 3, floorDigestByShape: current, digestByShape: current, readCorrectlyByOlder: [] }, current, 2, 3).length, 1);
});
