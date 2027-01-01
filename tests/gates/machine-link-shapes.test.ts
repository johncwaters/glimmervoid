import '../helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { AgentModelCatalog } from '../../shared/contracts/agent-models.ts';
import { OUTPUT_CONTRACT_WIRE_PROFILE, WireOutputContractSchema } from '../../shared/contracts/agent-spawn.ts';
import { MACHINE_MESSAGE_TYPES, TYPES_SENT_TO_MACHINE } from '../../public/state/session-servers-core.ts';
import { ClientMessage, ServerMessage } from '../../shared/contracts/control-messages.ts';
import { DATA_ATTACH_HISTORY_PARAM, DATA_ATTACH_OUTPUT_PARAM, DATA_ATTACH_PAUSED_OUTPUT, DataClientMessage, InputAckFrame, OutputBeatFrame, PtySizeFrame } from '../../shared/contracts/data-messages.ts';
import { LinkPreview } from '../../shared/contracts/link-preview.ts';
import { LINK_BACK_MIN_PROTOCOL, MACHINE_LINK_BACK_ROUTE, MachineLinkBackReply, MachineLinkBackRequest } from '../../shared/contracts/machine-link-back.ts';
import { ChildVerbRequest, CONTROL_ROUTE, CONTROL_TOKEN_ROUTE, HAND_LINK_MIN_PROTOCOL, HAND_LINK_WIRE_PROFILE, HandWireFrame, LINK_PREVIEW_ROUTE, LINKED_HOME_HEADER, ListedMachine, MACHINE_CHILD_SYNC_SUFFIX, MACHINE_CHILDREN_ROUTE, MACHINE_CLI_VERSION, MACHINE_EGRESS_MIN_PROTOCOL_VERSION, MACHINE_FEED_ROUTE, MACHINE_INFO_ROUTE, MACHINE_LINK_MIN_PROTOCOL_VERSION, MACHINE_LINK_PROTOCOL_VERSION, MACHINE_SESSIONS_ROUTE, MACHINE_UPDATE_ENDPOINTS, MACHINE_UPDATE_MIN_PROTOCOL, MachineChildFrame, MachineChildReply, MachineEgressGrant, MachineFeedFrame, MachineInfo, MachineSpawnRequest, MachineUpdateBinaryCommitReply, MachineUpdateBinaryCommitRequest, MachineUpdateBinaryPlanReply, MachineUpdateBinaryPlanRequest, MachineUpdateBinaryUploadReply, MachineUpdateReleaseReply, MachineUpdateReleaseRequest, OUTPUT_CONTRACT_MIN_PROTOCOL, PAGE_TOKEN_HEADER, PAGE_TOKEN_QUERY_NAME, REMOTE_EGRESS_WIRE_PROFILE, REMOTE_REFUSAL_HEADER, RemoteRefusal, SESSION_REPLY_PATH_SUFFIX, SessionReplyOutcome, SessionReplyRequest, TERMINAL_ROUTE_PREFIX, LINKED_HOME_PROTOCOL_HEADER, HOME_VAULT_MIN_PROTOCOL, MACHINE_VAULT_ANSWER_ROUTE, MACHINE_VAULT_CARD_ROUTE, MachineVaultFrame, VaultAnswer, VaultCardNotice, WIP_SYNC_MIN_PROTOCOL, WIP_SYNC_WIRE_PROFILE } from '../../shared/contracts/machines.ts';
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

interface FeatureFloor {
  minProtocol: number;
  digestByShape: DigestByShape;
}

interface FeatureFloorSpec {
  minProtocol: number;
  shapeNames: readonly string[];
}

interface RecordedShapes {
  protocol: number;
  minProtocol: number;
  updateMinProtocol?: number;
  floorDigestByShape: DigestByShape;
  updateFloorDigestByShape?: DigestByShape;
  featureFloors?: Readonly<Record<string, FeatureFloor>>;
  digestByShape: DigestByShape;
  readCorrectlyByOlder: readonly CompatibleChange[];
}

const CURRENT_FEATURE_FLOORS: Readonly<Record<string, FeatureFloorSpec>> = Object.freeze({
  'output-contract': { minProtocol: OUTPUT_CONTRACT_MIN_PROTOCOL, shapeNames: ['child output-contract', 'child output-contract-envelope'] },
  'wip-sync': { minProtocol: WIP_SYNC_MIN_PROTOCOL, shapeNames: ['child wip-sync', 'child wip-sync-envelope', 'child reply'] },
  'hand-link': { minProtocol: HAND_LINK_MIN_PROTOCOL, shapeNames: ['hand wire-frame', 'hand wire-profile', 'cli listed-machine', 'cli version'] },
  'link-back': { minProtocol: LINK_BACK_MIN_PROTOCOL, shapeNames: ['link-back route', 'link-back request', 'link-back reply'] },
  'remote-egress': { minProtocol: MACHINE_EGRESS_MIN_PROTOCOL_VERSION, shapeNames: ['egress grant', 'egress wire-profile'] },
});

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
    ['child output-contract', digestOf(z.literal(JSON.stringify({ minProtocol: OUTPUT_CONTRACT_MIN_PROTOCOL, ...OUTPUT_CONTRACT_WIRE_PROFILE })))],
    ['child output-contract-envelope', digestOf(WireOutputContractSchema)],
    ['child wip-sync', digestOf(z.literal(JSON.stringify({ minProtocol: WIP_SYNC_MIN_PROTOCOL, routeMethod: 'POST', routePrefix: MACHINE_CHILDREN_ROUTE, syncRouteSuffix: MACHINE_CHILD_SYNC_SUFFIX, homeHeader: LINKED_HOME_HEADER, ...WIP_SYNC_WIRE_PROFILE })))],
    ['child wip-sync-envelope', digestOf(MachineSpawnRequest.pick({ childId: true, wipSync: true }))],
    ['hand wire-frame', digestOf(HandWireFrame)],
    ['hand wire-profile', digestOf(z.literal(JSON.stringify({ minProtocol: HAND_LINK_MIN_PROTOCOL, ...HAND_LINK_WIRE_PROFILE })))],
    ['egress grant', digestOf(MachineEgressGrant)],
    ['egress wire-profile', digestOf(z.literal(JSON.stringify(REMOTE_EGRESS_WIRE_PROFILE)))],
    ['cli listed-machine', digestOf(ListedMachine)],
    ['cli version', digestOf(z.literal(MACHINE_CLI_VERSION))],
    ...Object.entries(ChildVerbRequest).map(([verb, request]): [string, string] => [`child ${verb}`, digestOf(request)]),
    ['link addresses', digestOf(z.literal(LINK_ADDRESSES))],
    ['link-back route', digestOf(z.literal([MACHINE_LINK_BACK_ROUTE]))],
    ['link-back request', digestOf(MachineLinkBackRequest)],
    ['link-back reply', digestOf(MachineLinkBackReply)],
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

function featureFloorProblems(
  recorded: RecordedShapes,
  current: DigestByShape,
  protocol: number,
  minProtocol: number,
  featureFloors: Readonly<Record<string, FeatureFloorSpec>> = CURRENT_FEATURE_FLOORS,
): string[] {
  const problems: string[] = [];
  const recordedFloors = recorded.featureFloors ?? {};
  for (const [featureName, spec] of Object.entries(featureFloors)) {
    if (spec.minProtocol < 1 || spec.minProtocol > protocol) {
      problems.push(`Feature "${featureName}" minProtocol (${spec.minProtocol}) must be between 1 and MACHINE_LINK_PROTOCOL_VERSION (${protocol}).`);
      continue;
    }
    const unknownShapes = spec.shapeNames.filter((name) => !(name in current));
    if (unknownShapes.length > 0) {
      problems.push(`Feature "${featureName}" pins unknown shapes: ${unknownShapes.join(', ')}.`);
      continue;
    }
    const recordedFloor = recordedFloors[featureName];
    const currentFloorDigest = Object.fromEntries(spec.shapeNames.map((name) => [name, current[name]]));
    if (recordedFloor === undefined) {
      problems.push(`Missing featureFloors["${featureName}"] in ${SHAPES_FILE}: record ${JSON.stringify({ minProtocol: spec.minProtocol, digestByShape: currentFloorDigest })}.`);
      continue;
    }
    if (spec.minProtocol < recordedFloor.minProtocol) {
      problems.push(`Feature "${featureName}" minProtocol (${spec.minProtocol}) cannot drop below recorded ${recordedFloor.minProtocol}.`);
      continue;
    }
    if (spec.minProtocol > recordedFloor.minProtocol) {
      if (minProtocol <= recordedFloor.minProtocol) {
        problems.push(
          `Feature "${featureName}" minProtocol rose from ${recordedFloor.minProtocol} to ${spec.minProtocol} while MACHINE_LINK_MIN_PROTOCOL_VERSION (${minProtocol}) still allows protocol-${recordedFloor.minProtocol} peers to link. ` +
          `Released protocol-${recordedFloor.minProtocol} peers already send "${featureName}" without knowing a higher floor. ` +
          `Keep "${featureName}" backward-compatible with protocol ${recordedFloor.minProtocol} or raise MACHINE_LINK_MIN_PROTOCOL_VERSION above ${recordedFloor.minProtocol}.`,
        );
        continue;
      }
      problems.push(`Feature "${featureName}" minProtocol rose to ${spec.minProtocol} (recorded ${recordedFloor.minProtocol}); update featureFloors["${featureName}"] in ${SHAPES_FILE} to ${JSON.stringify({ minProtocol: spec.minProtocol, digestByShape: currentFloorDigest })}.`);
      continue;
    }
    const accepted: Record<string, string> = { ...recordedFloor.digestByShape };
    for (const entry of recorded.readCorrectlyByOlder) Object.assign(accepted, entry.digestByShape);
    const added = spec.shapeNames.filter((name) => !(name in recordedFloor.digestByShape));
    const removed = Object.keys(recordedFloor.digestByShape).filter((name) => !(name in current) || !spec.shapeNames.includes(name));
    const mutated = Object.keys(recordedFloor.digestByShape).filter((name) => name in current && current[name] !== accepted[name]);
    if (added.length > 0) {
      problems.push(`Added "${featureName}" shapes not recorded in featureFloors["${featureName}"]: ${added.join(', ')}. Update featureFloors["${featureName}"].digestByShape in ${SHAPES_FILE}.`);
    }
    if (removed.length > 0) {
      problems.push(`Removed "${featureName}" shapes required by peers at protocol ${spec.minProtocol}: ${removed.join(', ')}. Raise its minProtocol and MACHINE_LINK_MIN_PROTOCOL_VERSION above ${spec.minProtocol} alongside MACHINE_LINK_PROTOCOL_VERSION.`);
    }
    if (mutated.length > 0) {
      const mutationDigests = Object.fromEntries(mutated.map((name) => [name, current[name]]));
      problems.push(`Changed "${featureName}" shapes present at protocol ${spec.minProtocol}: ${mutated.join(', ')}. Raise MACHINE_LINK_MIN_PROTOCOL_VERSION above ${spec.minProtocol} alongside its minProtocol, or append ${JSON.stringify({ digestByShape: mutationDigests, reason: `<why protocol-${spec.minProtocol} peers read this safely>` })} to readCorrectlyByOlder in ${SHAPES_FILE}.`);
    }
  }
  return problems;
}

function preservedFloorFields(recorded: RecordedShapes): Pick<RecordedShapes, 'updateMinProtocol' | 'updateFloorDigestByShape' | 'featureFloors'> {
  return {
    ...(recorded.updateMinProtocol === undefined ? {} : { updateMinProtocol: recorded.updateMinProtocol }),
    ...(recorded.updateFloorDigestByShape === undefined ? {} : { updateFloorDigestByShape: recorded.updateFloorDigestByShape }),
    ...(recorded.featureFloors === undefined ? {} : { featureFloors: recorded.featureFloors }),
  };
}

function activeFloorShapeNames(recorded: RecordedShapes, includesMainFloor: boolean): Set<string> {
  const names = new Set<string>(includesMainFloor ? Object.keys(recorded.floorDigestByShape) : []);
  if (recorded.updateFloorDigestByShape !== undefined) {
    for (const name of Object.keys(recorded.updateFloorDigestByShape)) names.add(name);
  }
  if (recorded.featureFloors !== undefined) {
    for (const floor of Object.values(recorded.featureFloors)) {
      for (const name of Object.keys(floor.digestByShape)) names.add(name);
    }
  }
  return names;
}

interface FloorCheckOptions {
  updateMinProtocol?: number;
  featureFloors?: Readonly<Record<string, FeatureFloorSpec>>;
}

function shapeProblems(
  recorded: RecordedShapes,
  current: DigestByShape,
  protocol: number,
  minProtocol: number,
  { updateMinProtocol = MACHINE_UPDATE_MIN_PROTOCOL, featureFloors = CURRENT_FEATURE_FLOORS }: FloorCheckOptions = {},
): string[] {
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
  const independentFloorProblems = [
    ...updateFloorProblems(recorded, current, updateMinProtocol),
    ...featureFloorProblems(recorded, current, protocol, minProtocol, featureFloors),
  ];
  if (independentFloorProblems.length > 0) return [...unexplained, ...independentFloorProblems];
  if (minProtocol > recorded.minProtocol) {
    const keptNames = activeFloorShapeNames(recorded, false);
    const keptCompatibility = recorded.readCorrectlyByOlder.filter(({ digestByShape }) => Object.keys(digestByShape).some((shapeName) => keptNames.has(shapeName)));
    return [
      ...unexplained,
      `MACHINE_LINK_PROTOCOL_VERSION is ${protocol} (min ${minProtocol}) and ${SHAPES_FILE} records ${recorded.protocol} (min ${recorded.minProtocol}). Replace that file with: ${JSON.stringify({ protocol, minProtocol, ...preservedFloorFields(recorded), floorDigestByShape: current, digestByShape: current, readCorrectlyByOlder: keptCompatibility }, null, 2)}`,
    ];
  }
  const floorProblems = floorCompatibilityProblems(recorded, current, minProtocol);
  if (floorProblems.length > 0) return [...unexplained, ...floorProblems];
  if (recorded.protocol !== protocol) {
    const keptNames = activeFloorShapeNames(recorded, true);
    const keptCompatibility = recorded.readCorrectlyByOlder.filter(({ digestByShape }) => Object.keys(digestByShape).some((shapeName) => keptNames.has(shapeName)));
    return [
      ...unexplained,
      `MACHINE_LINK_PROTOCOL_VERSION is ${protocol} (min ${minProtocol}) and ${SHAPES_FILE} records ${recorded.protocol} (min ${recorded.minProtocol}). Replace that file with: ${JSON.stringify({ protocol, minProtocol, ...preservedFloorFields(recorded), floorDigestByShape: recorded.floorDigestByShape, digestByShape: current, readCorrectlyByOlder: keptCompatibility }, null, 2)}`,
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
  const noFeatureFloors: FloorCheckOptions = { featureFloors: {} };
  assert.ok(shapeProblems(recorded, current, 1, 1, noFeatureFloors).length >= 1);
  assert.ok(shapeProblems(recorded, current, 2, 1, noFeatureFloors).some((problem) => problem.includes('Removed shapes still required')), 'protocol-only bump cannot drop a floor shape');
  assert.ok(shapeProblems(recorded, { changed: widerElement, removed: strictElement }, 2, 1, noFeatureFloors).some((problem) => problem.includes('Changed shapes present at')), 'protocol-only bump cannot mutate a floor shape silently');
  assert.equal(shapeProblems(recorded, additiveOnly, 2, 1, noFeatureFloors).length, 1, 'additive bump asks to update recorded shapes');
  assert.deepEqual(shapeProblems({ protocol: 2, minProtocol: 1, floorDigestByShape: floorShapes, digestByShape: additiveOnly, readCorrectlyByOlder: [] }, additiveOnly, 2, 1, noFeatureFloors), []);
  assert.deepEqual(shapeProblems({ protocol: 2, minProtocol: 1, floorDigestByShape: floorShapes, digestByShape: { changed: widerElement, removed: strictElement }, readCorrectlyByOlder: [{ digestByShape: { changed: widerElement }, reason: 'compatible optional field' }] }, { changed: widerElement, removed: strictElement }, 2, 1, noFeatureFloors), []);
  assert.equal(shapeProblems({ ...recorded, readCorrectlyByOlder: [{ digestByShape: { changed: widerElement }, reason: ' ' }] }, { changed: widerElement, removed: strictElement }, 1, 1, noFeatureFloors).length, 1);
  assert.deepEqual(shapeProblems({ protocol: 2, minProtocol: 2, floorDigestByShape: current, digestByShape: current, readCorrectlyByOlder: [] }, current, 2, 2, noFeatureFloors), [], 'raising minProtocol allows breaking floor changes');
  assert.equal(shapeProblems(recorded, floorShapes, 1, 0, noFeatureFloors).length, 1, 'minProtocol < 1 is refused');
  assert.equal(shapeProblems({ ...recorded, protocol: 2, minProtocol: 2 }, floorShapes, 2, 1, noFeatureFloors).length, 1, 'lowering minProtocol is refused');
  assert.equal(shapeProblems({ protocol: 2, minProtocol: 3, floorDigestByShape: current, digestByShape: current, readCorrectlyByOlder: [] }, current, 2, 3, noFeatureFloors).length, 1);
  const featureSpec = { demo: { minProtocol: 2, shapeNames: ['added'] } };
  const recordedWithFeature: RecordedShapes = { protocol: 2, minProtocol: 1, floorDigestByShape: floorShapes, featureFloors: { demo: { minProtocol: 2, digestByShape: { added: strictElement } } }, digestByShape: additiveOnly, readCorrectlyByOlder: [] };
  assert.ok(shapeProblems(recordedWithFeature, { ...floorShapes, added: widerElement }, 3, 1, { featureFloors: featureSpec }).some((problem) => problem.includes('Changed "demo" shapes present at protocol 2')), 'additive bump to protocol 3 cannot mutate a protocol-2 feature floor silently');
  assert.ok(shapeProblems(recordedWithFeature, { ...floorShapes, added: widerElement }, 3, 2, { featureFloors: featureSpec }).some((problem) => problem.includes('Changed "demo" shapes present at protocol 2')), 'raising main minProtocol to 2 cannot silently mutate a protocol-2 feature floor');
  assert.ok(shapeProblems(recordedWithFeature, { ...floorShapes, added: widerElement }, 3, 1, { featureFloors: { demo: { minProtocol: 3, shapeNames: ['added'] } } }).some((problem) => problem.includes('still allows protocol-2 peers to link')), 'raising feature minProtocol cannot bypass compatibility while minProtocol still allows peers at the old feature floor');
  assert.ok(shapeProblems(recordedWithFeature, { ...floorShapes, added: widerElement }, 3, 2, { featureFloors: { demo: { minProtocol: 3, shapeNames: ['added'] } } }).some((problem) => problem.includes('still allows protocol-2 peers to link')), 'raising feature minProtocol at minProtocol == recordedFloor.minProtocol is still refused');
  assert.ok(shapeProblems(recordedWithFeature, { ...floorShapes, added: widerElement }, 3, 3, { featureFloors: { demo: { minProtocol: 3, shapeNames: ['added'] } } }).some((problem) => problem.includes('update featureFloors["demo"]')), 'raising both main minProtocol and feature minProtocol above 2 permits updating the feature floor');
  assert.ok(shapeProblems(recordedWithFeature, additiveOnly, 2, 1, { featureFloors: { demo: { minProtocol: 3, shapeNames: ['added'] } } }).some((problem) => problem.includes('must be between 1 and MACHINE_LINK_PROTOCOL_VERSION (2)')), 'feature minProtocol cannot exceed protocol');
  const compatWithFeature: RecordedShapes = { ...recordedWithFeature, readCorrectlyByOlder: [{ digestByShape: { added: widerElement }, reason: 'compatible' }] };
  const bumpHint = shapeProblems(compatWithFeature, { ...floorShapes, added: widerElement }, 3, 1, { featureFloors: featureSpec })[0] ?? '';
  assert.ok(bumpHint.includes('"featureFloors"') && bumpHint.includes('"compatible"'), 'additive bump replacement preserves featureFloors and feature readCorrectlyByOlder');
  assert.deepEqual(shapeProblems({ ...compatWithFeature, protocol: 3, digestByShape: { ...floorShapes, added: widerElement } }, { ...floorShapes, added: widerElement }, 3, 1, { featureFloors: featureSpec }), []);
});
