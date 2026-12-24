import { nextBackoffMs } from '../../shared/backoff.ts';
import { clock } from '../../shared/clock.ts';
import type { MachineView } from '../../shared/contracts/machines.ts';
import { errorMessage } from '../../shared/text.ts';
import { unrefTimer } from '../../shared/timer-deps.ts';
import { LAUNCH_PROBE_TIMEOUT_MS } from '../core/open-launch-core.ts';
import { AUTOMATIC_WAKE_LIMIT, canWake, hasPowerCommand, hasWork, isReadyToSleep, POWER_CHECK_INTERVAL_MS, wakeStartFor } from './core/machine-power-core.ts';
import { waitForView } from './link-waits.ts';
import type { MachineLink } from './machine-link.ts';
import type { MachineLinks } from './machine-links.ts';
import { createPowerRuns } from './machine-power-runs.ts';
import type { PowerRuns } from './machine-power-runs.ts';
import type { MachineSleepRecord } from './machine-sleep-record.ts';

const STAYED_ON_AFTER_MS = 5 * 60_000;
const AUTOMATIC_WAKE_BACKOFF = { baseMs: 60_000, maxMs: 16 * 60_000, jitter: 'none' } as const;

interface PoweredMachine {
  link: MachineLink;
  runs: PowerRuns;
  hasWork: boolean;
  connectedSinceMs: number | null;
  idleSinceMs: number | null;
  sleeping: Promise<void> | null;
  waking: Promise<string | null> | null;
  automaticWakeCount: number;
  nextAutomaticWakeAtMs: number;
}

interface MachinePower {
  ensureUp(machineId: string): Promise<string | null>;
  noteUse(machineId: string): void;
  stop(): void;
}

interface MachinePowerOptions {
  links: MachineLinks;
  sleepRecord: MachineSleepRecord;
  hasOpenView: (machineId: string) => boolean;
}

function startWake(machine: PoweredMachine): Promise<string | null> {
  machine.waking ??= machine.runs.wake().finally(() => { machine.waking = null; });
  return machine.waking;
}

function startSleep(machine: PoweredMachine): void {
  machine.automaticWakeCount = 0;
  machine.sleeping = machine.runs.sleep()
    .catch((error: unknown) => console.warn(`[machines] ${machine.link.view().entry.id} was not put to sleep: ${errorMessage(error)}`))
    .finally(() => {
      machine.sleeping = null;
      machine.idleSinceMs = null;
    });
}

function wakeForSchedule(machine: PoweredMachine): void {
  const machineId = machine.link.view().entry.id;
  machine.automaticWakeCount += 1;
  const tryNumber = machine.automaticWakeCount;
  startWake(machine).then((problem) => {
    machine.nextAutomaticWakeAtMs = performance.now() + nextBackoffMs({ attempt: tryNumber, ...AUTOMATIC_WAKE_BACKOFF });
    if (problem !== null) console.warn(`[machines] ${machineId} was not woken for its scheduled session (try ${tryNumber} of ${AUTOMATIC_WAKE_LIMIT}): ${problem}`);
  }).catch((error: unknown) => console.warn(`[machines] ${machineId} was not woken: ${errorMessage(error)}`));
}

function isScheduledWakeDue(machine: PoweredMachine, sleepRecord: MachineSleepRecord): boolean {
  const view = machine.link.view();
  const dueWakeAt = sleepRecord.dueWakeAtOf(view.entry.id);
  if (dueWakeAt === null || !canWake(view) || machine.automaticWakeCount >= AUTOMATIC_WAKE_LIMIT) return false;
  return clock.nowMs() >= wakeStartFor(view.entry, dueWakeAt) && performance.now() >= machine.nextAutomaticWakeAtMs;
}

function refreshSleepRecord(machine: PoweredMachine, sleepRecord: MachineSleepRecord): void {
  const { entry, info } = machine.link.view();
  if (machine.connectedSinceMs === null || !sleepRecord.isAsleep(entry.id)) return;
  if (performance.now() - machine.connectedSinceMs < STAYED_ON_AFTER_MS) {
    sleepRecord.noteAsleep(entry.id, info?.nextSessionWakeAt ?? null);
    return;
  }
  machine.automaticWakeCount = 0;
  sleepRecord.forget(entry.id);
}

function checkMachine(machine: PoweredMachine, { sleepRecord, hasOpenView }: Pick<MachinePowerOptions, 'sleepRecord' | 'hasOpenView'>): void {
  if (machine.sleeping !== null || machine.waking !== null) return;
  const view = machine.link.view();
  refreshSleepRecord(machine, sleepRecord);
  if (isScheduledWakeDue(machine, sleepRecord)) {
    wakeForSchedule(machine);
    return;
  }
  if (view.state !== 'connected' || machine.hasWork || hasOpenView(view.entry.id)) {
    machine.idleSinceMs = null;
    return;
  }
  machine.idleSinceMs ??= performance.now();
  if (!machine.runs.isCommandRunning() && isReadyToSleep(view, performance.now() - machine.idleSinceMs, clock.nowMs())) startSleep(machine);
}

function noteView(machine: PoweredMachine, view: MachineView): void {
  const isConnected = view.state === 'connected';
  const hasJustConnected = isConnected && machine.connectedSinceMs === null;
  if (hasJustConnected) machine.connectedSinceMs = performance.now();
  if (!isConnected) machine.connectedSinceMs = null;
  machine.hasWork = hasWork(view);
  if (machine.hasWork || hasJustConnected) machine.idleSinceMs = null;
}

async function wakeUnlessUp(machine: PoweredMachine): Promise<string | null> {
  const { link } = machine;
  machine.idleSinceMs = null;
  if (link.view().entry.wakeCommand === null) return null;
  await machine.sleeping;
  if (link.view().state === 'connecting') await waitForView(link, ({ state }) => state !== 'connecting', LAUNCH_PROBE_TIMEOUT_MS);
  return canWake(link.view()) && !link.isStopped() ? startWake(machine) : null;
}

function createMachinePower({ links, sleepRecord, hasOpenView }: MachinePowerOptions): MachinePower {
  const machineById = new Map<string, PoweredMachine>();
  let checkTimer: NodeJS.Timeout | null = null;

  function stopChecks(): void {
    if (checkTimer !== null) clearInterval(checkTimer);
    checkTimer = null;
  }

  function checkMachines(): void {
    for (const machine of machineById.values()) checkMachine(machine, { sleepRecord, hasOpenView });
  }

  function checkWhileNeeded(): void {
    const isNeeded = [...machineById.values()].some(({ link }) => hasPowerCommand(link.view().entry));
    if (!isNeeded) {
      stopChecks();
      return;
    }
    checkTimer ??= unrefTimer(setInterval(checkMachines, POWER_CHECK_INTERVAL_MS));
  }

  function follow(link: MachineLink): void {
    const machineId = link.view().entry.id;
    const machine: PoweredMachine = { link, runs: createPowerRuns(link, sleepRecord), hasWork: true, connectedSinceMs: null, idleSinceMs: null, sleeping: null, waking: null, automaticWakeCount: 0, nextAutomaticWakeAtMs: 0 };
    machineById.set(machineId, machine);
    link.events.on('change', (view) => {
      noteView(machine, view);
      checkWhileNeeded();
    });
    link.events.once('stopped', () => {
      machine.runs.killCommand();
      machineById.delete(machineId);
      checkWhileNeeded();
    });
    checkWhileNeeded();
  }

  links.events.on('started', follow);
  links.events.on('removed', sleepRecord.forget);

  return {
    noteUse: (machineId) => {
      const machine = machineById.get(machineId);
      if (machine !== undefined) machine.idleSinceMs = null;
    },
    ensureUp: async (machineId) => {
      const machine = machineById.get(machineId);
      return machine === undefined ? null : wakeUnlessUp(machine);
    },
    stop: stopChecks,
  };
}

export { createMachinePower };
export type { MachinePower };
