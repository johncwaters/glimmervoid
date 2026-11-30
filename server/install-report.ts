import fs from 'node:fs';
import { z } from 'zod';

import { UpdateInstallReport } from '../shared/contracts/update-journal.ts';
import { compareReleaseVersions } from '../shared/build-channel.ts';
import { clock } from '../shared/clock.ts';
import { loadJsonStateFile, writeJsonAtomic } from './json-file.ts';

const InstallRecord = z.object({
  v: z.literal(1),
  id: z.uuid(),
  targetVersion: z.string(),
  readyAtMs: z.number().finite(),
  handedOffAtMs: z.number().finite().optional(),
  failureKind: z.string().optional(),
});

type InstallRecord = z.infer<typeof InstallRecord>;
type DeliverInstallReport = (report: UpdateInstallReport, eventId: string) => Promise<boolean>;

function parseInstallRecord(raw: unknown): InstallRecord | null {
  const parsed = InstallRecord.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

async function readInstallRecord(filePath: string): Promise<InstallRecord | null> {
  const outcome = await loadJsonStateFile({ filePath, parse: parseInstallRecord, quarantine: false });
  return outcome.status === 'loaded' ? outcome.value : null;
}

function installFailureKind(record: InstallRecord, runningVersion: string): string {
  if (record.failureKind) return record.failureKind;
  if (compareReleaseVersions(runningVersion, record.targetVersion) >= 0) return 'none';
  return record.handedOffAtMs === undefined ? 'not-handed-off' : 'old-version-running';
}

function buildInstallReport(record: InstallRecord, runningVersion: string, nowMs: number): UpdateInstallReport | null {
  const failureKind = UpdateInstallReport.shape.failure_kind.catch('other').parse(installFailureKind(record, runningVersion));
  const report = UpdateInstallReport.safeParse({
    target_version: record.targetVersion,
    outcome: failureKind === 'none' ? 'succeeded' : 'failed',
    failure_kind: failureKind,
    ready_seconds: Math.max(0, Math.round(((record.handedOffAtMs ?? nowMs) - record.readyAtMs) / 1000)),
  });
  return report.success ? report.data : null;
}

async function saveInstallRecord(filePath: string, record: InstallRecord): Promise<void> {
  await writeJsonAtomic(filePath, record, { mkdir: true });
}

async function sendInstallReport({ filePath, runningVersion, deliver, nowMs = clock.nowMs() }: { filePath: string; runningVersion: string; deliver: DeliverInstallReport; nowMs?: number }): Promise<void> {
  const record = await readInstallRecord(filePath);
  if (!record) return;
  const report = buildInstallReport(record, runningVersion, nowMs);
  if (report && !await deliver(report, record.id)) return;
  const current = await readInstallRecord(filePath);
  if (current?.id === record.id) await fs.promises.rm(filePath, { force: true });
}

export { saveInstallRecord, sendInstallReport };
export type { InstallRecord };
