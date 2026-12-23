import { clock } from '#shared/clock.ts';

const AWAY_START_GRANT_MS = 120_000;

const endsAtMsByMachineId = new Map<string, number>();

export function grantStart(machineId: string): void {
  endsAtMsByMachineId.set(machineId, Infinity);
}

export function limitStartGrant(machineId: string): void {
  endsAtMsByMachineId.set(machineId, clock.nowMs() + AWAY_START_GRANT_MS);
}

export function dropStartGrant(machineId: string): void {
  endsAtMsByMachineId.delete(machineId);
}

export function takeStartGrant(machineId: string): boolean {
  const endsAtMs = endsAtMsByMachineId.get(machineId) ?? 0;
  endsAtMsByMachineId.delete(machineId);
  return endsAtMs > clock.nowMs();
}
