import type { PackRow, PackSettingsView } from '#shared/contracts/control/pack-messages.ts';
import { settingReachesCommand } from '#shared/contracts/pack-bridge.ts';
import { packVaultName } from '#shared/contracts/secrets.ts';

type SettingRow = PackRow['settings'][number];
export type SettingsStatus = { tone: 'busy' | 'error' | null; text: string };


const SECRET_PLACEHOLDER = 'Paste a key to save it';

function vaultText(vaultName: string, view: PackSettingsView | null, state: string): string {
  const isOnePassword = view?.manager === '1password';
  const isFound = state === 'found';
  return view === null ? `Checking your vault for ${vaultName}`
    : view.manager === null ? `Set up a vault in Settings to keep ${vaultName}`
    : state === 'unreadable' ? `Your vault could not be read for ${vaultName}; check the vault in Settings`
    : isOnePassword && isFound ? `Found in 1Password as ${vaultName}`
    : isOnePassword ? `Create ${vaultName} in 1Password; Glimmervoid never writes there`
    : isFound ? `Kept in your vault as ${vaultName}`
    : `Saved to your vault as ${vaultName}`;
}

export function settingHint(packName: string, setting: SettingRow, view: PackSettingsView | null): string {
  if (setting.kind !== 'secret') return setting.hint ?? setting.key;
  const vaultName = view?.vaultNameByKey[setting.key] ?? packVaultName(packName, setting.key);
  const vaultLine = vaultText(vaultName, view, view?.secretStateByKey[setting.key] ?? 'missing');
  return setting.hint === null ? vaultLine : `${setting.hint}. ${vaultLine}`;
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
  return (row.community?.sources ?? []).flatMap((source) => {
    const waitingFor = row.settings.filter((setting) => missingKeys.includes(setting.key) && settingReachesCommand(setting, `community-source:${source.id}`)).map((setting) => setting.label);
    return waitingFor.length === 0 ? [] : [`${source.label} waits for ${waitingFor.join(', ')}`];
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
