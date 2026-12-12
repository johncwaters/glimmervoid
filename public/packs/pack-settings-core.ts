import type { PackRow, PackSettingsView } from '#shared/contracts/control/pack-messages.ts';
import { settingReachesCommand } from '#shared/contracts/pack-bridge.ts';

type SettingRow = PackRow['settings'][number];
export type SettingsStatus = { tone: 'busy' | 'error' | null; text: string };


const SECRET_PLACEHOLDER = 'Paste a key to save it';

function vaultState(view: PackSettingsView, state: string): string {
  const isOnePassword = view.manager === '1password';
  const isFound = state === 'found';
  return view.manager === null ? 'Set up a vault in Settings to keep it'
    : state === 'unreadable' ? 'Your vault could not be read; check the vault in Settings'
    : isOnePassword && isFound ? 'Found in 1Password'
    : isOnePassword ? 'Create it in 1Password under the vault key in the details below'
    : isFound ? 'Saved in your vault'
    : 'Not saved yet';
}

export function settingHint(setting: SettingRow, view: PackSettingsView | null): string {
  const optionalText = setting.isOptional ? 'Optional' : null;
  if (setting.kind !== 'secret') return [optionalText, setting.hint ?? setting.key].filter((part) => part !== null).join('. ');
  const vaultLine = view === null ? null : vaultState(view, view.secretStateByKey[setting.key] ?? 'missing');
  return [optionalText, setting.hint, vaultLine].filter((part): part is string => part !== null).join('. ');
}

export function settingPlaceholder(setting: SettingRow, view: PackSettingsView | null): string {
  if (setting.kind !== 'secret') return '';
  const isFound = view?.secretStateByKey[setting.key] === 'found';
  return !isFound ? SECRET_PLACEHOLDER
    : view?.manager === '1password' ? 'Found in 1Password'
    : 'Saved in your vault; paste a new key to replace it';
}

export function isReadOnly(setting: SettingRow, view: PackSettingsView | null): boolean {
  return setting.kind === 'secret' && view?.manager !== 'age';
}

function waitingSourcesText(row: PackRow, missingKeys: readonly string[]): string[] {
  const waitingCommands = [
    ...(row.community?.sources ?? []).map(({ id, label }) => ({ label, commandRef: `community-source:${id}` })),
    ...row.jobs.map(({ id, label }) => ({ label, commandRef: `job:${id}` })),
  ];
  return waitingCommands.flatMap(({ label, commandRef }) => {
    const waitingFor = row.settings.filter((setting) => missingKeys.includes(setting.key) && settingReachesCommand(setting, commandRef)).map((setting) => setting.label);
    return waitingFor.length === 0 ? [] : [`${label} waits for ${waitingFor.join(', ')}`];
  });
}

export function missingText(view: PackSettingsView, row: PackRow): string {
  const waitingSources = waitingSourcesText(row, view.missingKeys);
  const missingLabels = row.settings.filter((setting) => view.missingKeys.includes(setting.key)).map((setting) => setting.label).join(', ');
  return view.missingKeys.length === 0 ? 'All settings saved.'
    : waitingSources.length > 0 ? `${waitingSources.join('. ')}.`
    : `Still needed: ${missingLabels}`;
}

export function enteredValues(settings: readonly SettingRow[], view: PackSettingsView | null, draftByKey: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(settings.flatMap((setting) => {
    const draft = draftByKey[setting.key] ?? '';
    const isSkipped = isReadOnly(setting, view) || (setting.kind === 'secret' && draft === '');
    return isSkipped ? [] : [[setting.key, draft]];
  }));
}
