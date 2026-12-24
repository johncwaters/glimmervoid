import { withoutControlCharacters } from '../../shared/lane-report-core.ts';

const RELAYED_STATUSES: ReadonlySet<number> = new Set([400, 404, 409, 429, 503]);

function relayedStatusOf(status: number): number {
  return RELAYED_STATUSES.has(status) ? status : 502;
}

function machineError(machineName: string, error: string): string {
  return `${machineName} ${withoutControlCharacters(error)}`;
}

export { machineError, relayedStatusOf };
