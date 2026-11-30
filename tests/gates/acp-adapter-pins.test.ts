import '../helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { BUILT_IN_ACP_AGENTS } from '../../session/core/acp-agents-core.ts';
import type { AcpAgentEntry } from '../../session/core/acp-agents-core.ts';
import { hostKey } from '../../server/pinned-archive.ts';
import { PinnedArchive } from '../../shared/contracts/pinned-archive.ts';
import adapterArchivesJson from '../../session/acp-adapter-archives.json' with { type: 'json' };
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

const STORE_HOST_KEYS: readonly string[] = ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-arm64', 'win32-x64'];

const UNPINNED_HOST_REASON_BY_KEY: Readonly<Record<string, string>> = {};

const SHA256_HEX = /^[0-9a-f]{64}$/;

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

function npxPackageArgumentOf(launch: AcpLaunch): string {
  return launch.args.find((argument) => argument.length > 0 && !argument.startsWith('-')) ?? '';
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
    const packageArgument = npxPackageArgumentOf(launch);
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

function npxPackageVersionOf(launch: AcpLaunch): string | null {
  if (launch.command !== 'npx') return null;
  const packageArgument = npxPackageArgumentOf(launch);
  return packageArgument.slice(packageArgument.lastIndexOf('@') + 1) || null;
}

function adapterArchiveViolationsIn(archivesByAgentId: unknown, launches: readonly AcpLaunch[], unpinnedHostReasonByKey: Readonly<Record<string, string>>): string[] {
  if (archivesByAgentId === null || typeof archivesByAgentId !== 'object') return ['session/acp-adapter-archives.json is not an object of archives by agent id'];
  return Object.entries(archivesByAgentId).flatMap(([agentId, candidate]) => {
    const parsed = PinnedArchive.safeParse(candidate);
    if (!parsed.success) return [`${agentId}: the archive is not a pinned archive: ${parsed.error.issues.map((issue) => issue.message).join('; ')}`];
    const archive = parsed.data;
    const launch = launches.find((builtInLaunch) => builtInLaunch.id === agentId);
    if (launch === undefined) return [`${agentId}: no built-in ACP agent has this id`];
    const launchVersion = npxPackageVersionOf(launch);
    const violations: string[] = [];
    if (launchVersion !== archive.version) violations.push(`${agentId}: the archive pins ${archive.version}, the built-in launch \`${[launch.command, ...launch.args].join(' ')}\` pins ${launchVersion}`);
    const isVersionedRelease = archive.urlPrefix.endsWith(`/v${archive.version}/`);
    const isVersionedPackage = Object.values(archive.assetByHost).every((pinned) => pinned.asset === `${archive.name}-${archive.version}.tgz`);
    if (!isVersionedRelease && !isVersionedPackage) violations.push(`${agentId}: the url prefix ${archive.urlPrefix} is not the v${archive.version} release, and not every asset is named ${archive.name}-${archive.version}.tgz`);
    for (const [hostKey, pinned] of Object.entries(archive.assetByHost)) {
      if (!STORE_HOST_KEYS.includes(hostKey)) violations.push(`${agentId}: ${hostKey} is not a host key the archive store asks for`);
      if (!SHA256_HEX.test(pinned.sha256)) violations.push(`${agentId}: ${hostKey} has no 64-hex sha256`);
    }
    for (const hostKey of STORE_HOST_KEYS) {
      if (archive.assetByHost[hostKey] === undefined && !(hostKey in unpinnedHostReasonByKey)) violations.push(`${agentId}: ${hostKey} is neither pinned nor on UNPINNED_HOST_REASON_BY_KEY`);
    }
    return violations;
  });
}

test('every pinned adapter archive matches its built-in launch version and covers every host the store asks for', () => {
  assert.ok(STORE_HOST_KEYS.includes(hostKey()), `the archive store asks for host key ${hostKey()}, which STORE_HOST_KEYS does not list`);
  assert.deepEqual(adapterArchiveViolationsIn(adapterArchivesJson, BUILT_IN_ACP_AGENTS, UNPINNED_HOST_REASON_BY_KEY), []);
});

test('acp-adapter-pins gate fails an archive with a bumped version, a stray host, a missing host and an unknown agent', () => {
  const launches: AcpLaunch[] = [{ id: 'pinned', command: 'npx', args: ['-y', '@scope/pinned-acp@1.2.3'] }];
  const asset = { asset: 'pinned.tar.gz', sha256: 'a'.repeat(64) };
  const fullHosts = Object.fromEntries(STORE_HOST_KEYS.map((hostKey) => [hostKey, asset]));
  const archiveOf = (version: string, assetByHost: Record<string, typeof asset>) => ({ name: 'pinned-acp', version, urlPrefix: `https://github.com/scope/pinned-acp/releases/download/v${version}/`, executable: 'pinned-acp', assetByHost });
  assert.deepEqual(adapterArchiveViolationsIn({ pinned: archiveOf('1.2.3', fullHosts) }, launches, {}), []);
  assert.match(adapterArchiveViolationsIn({ pinned: archiveOf('1.2.4', fullHosts) }, launches, {}).join('\n'), /pins 1\.2\.4, the built-in launch .* pins 1\.2\.3/);
  assert.match(adapterArchiveViolationsIn({ pinned: archiveOf('1.2.3', { ...fullHosts, 'windows-x64': asset }) }, launches, {}).join('\n'), /windows-x64 is not a host key/);
  const { 'linux-x64': _droppedHost, ...hostsWithoutLinux } = fullHosts;
  assert.match(adapterArchiveViolationsIn({ pinned: archiveOf('1.2.3', hostsWithoutLinux) }, launches, {}).join('\n'), /linux-x64 is neither pinned/);
  assert.deepEqual(adapterArchiveViolationsIn({ pinned: archiveOf('1.2.3', hostsWithoutLinux) }, launches, { 'linux-x64': 'no build' }), []);
  assert.match(adapterArchiveViolationsIn({ stray: archiveOf('1.2.3', fullHosts) }, launches, {}).join('\n'), /stray: no built-in ACP agent/);
  const registryArchiveOf = (assetName: string) => ({ ...archiveOf('1.2.3', {}), urlPrefix: 'https://registry.npmjs.org/@scope/pinned-acp/-/', executable: 'package/dist/index.js', assetByHost: Object.fromEntries(STORE_HOST_KEYS.map((hostKey) => [hostKey, { ...asset, asset: assetName }])) });
  assert.deepEqual(adapterArchiveViolationsIn({ pinned: registryArchiveOf('pinned-acp-1.2.3.tgz') }, launches, {}), []);
  assert.match(adapterArchiveViolationsIn({ pinned: registryArchiveOf('pinned-acp-1.2.4.tgz') }, launches, {}).join('\n'), /not the v1\.2\.3 release, and not every asset is named pinned-acp-1\.2\.3\.tgz/);
});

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
