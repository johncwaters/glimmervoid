import type { PacksStatus } from '../../../shared/contracts/control/pack-messages.ts';
import { isAutomaticLauncher } from '../../../shared/contracts/pack.ts';
import type { PackLauncher, PackOnDisk } from '../../../shared/contracts/pack.ts';
import type { PackLauncherLastRun } from '../../../shared/contracts/pack-launch.ts';
import { packLaunchers } from './pack-core.ts';
import type { LauncherProjectResolution } from './pack-core.ts';

type ResolveProject = (project: string) => LauncherProjectResolution;
type LastRunOf = (packName: string, launcherId: string) => PackLauncherLastRun | null;
export type LauncherLookups = { resolve: ResolveProject; lastRunOf: LastRunOf };

export function launcherRunKeyOf(packName: string, launcherId: string): string {
  return JSON.stringify([packName, launcherId]);
}

export function automaticRunKeysOf(packs: readonly PackOnDisk[]): Set<string> {
  return new Set(packs.flatMap((pack) => packLaunchers(pack).filter(isAutomaticLauncher).map((launcher) => launcherRunKeyOf(pack.header.name, launcher.id))));
}

function launcherStatusOf(pack: PackOnDisk, launcher: PackLauncher, resolveProject: ResolveProject): PacksStatus['launchers'][number] {
  const resolution = resolveProject(launcher.project);
  return {
    pack: pack.header.name, id: launcher.id, label: launcher.label, agent: launcher.agent, model: launcher.model ?? null, effort: launcher.effort ?? null,
    project: launcher.project, disabledReason: resolution.ok ? null : resolution.reason,
  };
}

export function buttonLaunchers(packs: readonly PackOnDisk[], resolveProject: ResolveProject): PacksStatus['launchers'] {
  return packs.flatMap((pack) => packLaunchers(pack).filter((launcher) => !isAutomaticLauncher(launcher)).map((launcher) => launcherStatusOf(pack, launcher, resolveProject)));
}

export function automaticLaunchers(packs: readonly PackOnDisk[], resolveProject: ResolveProject, lastRunOf: LastRunOf): PacksStatus['automations'] {
  return packs.flatMap((pack) => packLaunchers(pack).filter(isAutomaticLauncher)
    .map((launcher) => ({ ...launcherStatusOf(pack, launcher, resolveProject), lastRun: lastRunOf(pack.header.name, launcher.id) })));
}

export function unmatchedScheduleWarnings(packs: readonly PackOnDisk[], resolveProject: ResolveProject): string[] {
  return packs.flatMap((pack) => packLaunchers(pack).filter(isAutomaticLauncher).flatMap((launcher) => {
    const resolution = resolveProject(launcher.project);
    return resolution.ok ? [] : [`${launcher.label} in pack ${pack.header.name} cannot run ${launcher.startsOnJob === undefined ? 'on its schedule' : `on job ${launcher.startsOnJob}`}: ${resolution.reason}`];
  }));
}
