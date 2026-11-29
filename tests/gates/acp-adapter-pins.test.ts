import '../helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { BUILT_IN_ACP_AGENTS } from '../../session/core/acp-agents-core.ts';
import type { AcpAgentEntry } from '../../session/core/acp-agents-core.ts';
import { readTracked } from '../helpers/tracked-files.ts';

const SPIKE_DOCUMENT = 'docs/acp-spike-2026-11.md';
const RERUN_RULE = `rerun that agent's rows of the ACP spike and update ${SPIKE_DOCUMENT} in the same change`;
const EXACT_PACKAGE_VERSION = /^(?:@[^@/\s]+\/)?[^@/\s]+@\d+\.\d+\.\d+$/;
const FIRST_BACKTICKED_SPAN = /`([^`]+)`/;

const LAUNCH_ROW_BY_AGENT_ID: Readonly<Record<string, string>> = {
  'claude-code': 'Claude Code launch (P2.8)',
  codex: 'Codex launch (P2.8)',
  antigravity: 'Antigravity launch (P2.8)',
};

const BINARY_LAUNCH_REASON_BY_AGENT_ID: Readonly<Record<string, string>> = {
  antigravity: "its version is the agy CLI on the operator's PATH, so its command names no version",
};

type AcpLaunch = Pick<AcpAgentEntry, 'id' | 'command' | 'args'>;

function documentedLaunchByRowName(documentText: string): Map<string, string | null> {
  const launchByRowName = new Map<string, string | null>();
  for (const line of documentText.replaceAll('\r\n', '\n').split('\n')) {
    if (!line.startsWith('|')) continue;
    const [, firstCell = '', ...otherCells] = line.split('|');
    launchByRowName.set(firstCell.trim(), FIRST_BACKTICKED_SPAN.exec(otherCells.join('|'))?.[1] ?? null);
  }
  return launchByRowName;
}

function launchViolationsOf(launch: AcpLaunch, documentedLaunch: string | null, launchRowByAgentId: Readonly<Record<string, string>>, binaryLaunchReasonByAgentId: Readonly<Record<string, string>>): string[] {
  const codeLaunch = [launch.command, ...launch.args].join(' ');
  const documentedPart = documentedLaunch === null ? `${SPIKE_DOCUMENT} records no launch for it` : `${SPIKE_DOCUMENT} records \`${documentedLaunch}\``;
  const describe = (problem: string) => `${launch.id}: ${problem}; code launches \`${codeLaunch}\`, ${documentedPart}: ${RERUN_RULE}`;
  const violations: string[] = [];
  const rowName = launchRowByAgentId[launch.id];
  if (rowName === undefined) violations.push(describe('the gate maps no launch row of the spike document to this agent; add it to LAUNCH_ROW_BY_AGENT_ID'));
  if (rowName !== undefined && documentedLaunch === null) violations.push(describe(`the spike document has no "${rowName}" row with a backticked command`));
  if (documentedLaunch !== null && codeLaunch !== documentedLaunch) violations.push(describe('the launch in code differs from the tested launch in the spike document'));
  if (launch.command === 'npx') {
    const packageArgument = launch.args.find((argument) => argument.length > 0 && !argument.startsWith('-')) ?? '';
    if (!EXACT_PACKAGE_VERSION.test(packageArgument)) violations.push(describe(`the npx package "${packageArgument}" is not pinned to an exact name@x.y.z version`));
    return violations;
  }
  if (!(launch.id in binaryLaunchReasonByAgentId)) violations.push(describe('it is not launched with a pinned npx package and is not on BINARY_LAUNCH_REASON_BY_AGENT_ID'));
  return violations;
}

function adapterPinViolationsIn({
  launches,
  documentText,
  launchRowByAgentId,
  binaryLaunchReasonByAgentId,
}: {
  launches: readonly AcpLaunch[];
  documentText: string;
  launchRowByAgentId: Readonly<Record<string, string>>;
  binaryLaunchReasonByAgentId: Readonly<Record<string, string>>;
}): string[] {
  const launchByRowName = documentedLaunchByRowName(documentText);
  return launches.flatMap((launch) => {
    const rowName = launchRowByAgentId[launch.id];
    const documentedLaunch = rowName === undefined ? null : (launchByRowName.get(rowName) ?? null);
    return launchViolationsOf(launch, documentedLaunch, launchRowByAgentId, binaryLaunchReasonByAgentId);
  });
}

test('every built-in ACP agent launches the adapter the spike document records as tested', () => {
  assert.deepEqual(
    adapterPinViolationsIn({
      launches: BUILT_IN_ACP_AGENTS,
      documentText: readTracked(SPIKE_DOCUMENT),
      launchRowByAgentId: LAUNCH_ROW_BY_AGENT_ID,
      binaryLaunchReasonByAgentId: BINARY_LAUNCH_REASON_BY_AGENT_ID,
    }),
    [],
  );
});

test('acp-adapter-pins gate fails on a range, a tag, a bumped version, a missing row and an unlisted binary launch', () => {
  const documentText = [
    '| Need | Value |',
    '|---|---|',
    '| Ranged launch (P2.8) | `npx -y @scope/ranged-acp@^0.112.0` |',
    '| Tagged launch (P2.8) | `npx -y tagged-acp@latest` |',
    '| Bumped launch (P2.8) | `npx -y @scope/bumped-acp@0.112.0` (tested) |',
    '| Binary launch (P2.8) | `unlisted acp` |',
    '',
  ].join('\n');
  const violationsByAgentId = Object.fromEntries(
    (
      [
        { id: 'ranged', command: 'npx', args: ['-y', '@scope/ranged-acp@^0.112.0'] },
        { id: 'tagged', command: 'npx', args: ['-y', 'tagged-acp@latest'] },
        { id: 'bumped', command: 'npx', args: ['-y', '@scope/bumped-acp@0.113.0'] },
        { id: 'rowless', command: 'npx', args: ['-y', 'rowless-acp@1.0.0'] },
        { id: 'unlisted', command: 'unlisted', args: ['acp'] },
      ] satisfies AcpLaunch[]
    ).map((launch) => [
      launch.id,
      adapterPinViolationsIn({
        launches: [launch],
        documentText,
        launchRowByAgentId: { ranged: 'Ranged launch (P2.8)', tagged: 'Tagged launch (P2.8)', bumped: 'Bumped launch (P2.8)', rowless: 'Rowless launch (P2.8)', unlisted: 'Binary launch (P2.8)' },
        binaryLaunchReasonByAgentId: {},
      }),
    ]),
  );
  for (const [agentId, violations] of Object.entries(violationsByAgentId)) {
    assert.equal(violations.length, 1, `${agentId}: ${violations.join('\n')}`);
    assert.ok(violations[0]?.startsWith(`${agentId}: `) && violations[0].endsWith(RERUN_RULE), violations[0]);
  }
  assert.match(violationsByAgentId.bumped?.[0] ?? '', /code launches `npx -y @scope\/bumped-acp@0\.113\.0`, docs\/acp-spike-2026-11\.md records `npx -y @scope\/bumped-acp@0\.112\.0`/);
});
