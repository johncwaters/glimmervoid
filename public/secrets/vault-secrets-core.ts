import type { ProjectApprovals } from '#shared/contracts/secrets.ts';

interface SecretAccess {
  project: string;
  isAllowed: boolean;
}

export interface SecretEntry {
  name: string;
  isStored: boolean;
  access: SecretAccess[];
}

export function secretEntriesOf(projects: readonly ProjectApprovals[], storedNames: readonly string[]): SecretEntry[] {
  const entriesByName = new Map<string, SecretEntry>();
  const entryFor = (name: string): SecretEntry => {
    const existing = entriesByName.get(name);
    if (existing) return existing;
    const created: SecretEntry = { name, isStored: false, access: [] };
    entriesByName.set(name, created);
    return created;
  };
  for (const name of storedNames) entryFor(name).isStored = true;
  for (const row of projects) {
    for (const approval of row.approvals) entryFor(approval.name).access.push({ project: row.project, isAllowed: approval.isAllowed });
  }
  return [...entriesByName.values()].sort((first, second) => first.name.localeCompare(second.name));
}

export function filteredEntries(entries: readonly SecretEntry[], filterText: string): SecretEntry[] {
  const needle = filterText.trim().toLowerCase();
  if (needle === '') return [...entries];
  return entries.filter((entry) => entry.name.toLowerCase().includes(needle));
}

export function pickedEntry(entries: readonly SecretEntry[], pickedName: string | null): SecretEntry | null {
  return entries.find((entry) => entry.name === pickedName) ?? entries[0] ?? null;
}

export interface VaultSource {
  isOnePassword: boolean;
  lookIn: string;
}

interface ValueField {
  canUpdate: boolean;
  text: string;
  caption: string;
}

const HIDDEN_VALUE_DOTS = String.fromCharCode(0x2022).repeat(24);

export function valueFieldOf(entry: SecretEntry, source: VaultSource): ValueField {
  if (entry.isStored) return { canUpdate: true, text: HIDDEN_VALUE_DOTS, caption: 'Update also rewrites every .env.local that holds it.' };
  if (source.isOnePassword) {
    const vaultText = source.lookIn === '' ? '' : `, vault ${source.lookIn}`;
    return { canUpdate: false, text: `Read from 1Password${vaultText}`, caption: 'Change it in 1Password; the next request reads it again.' };
  }
  return { canUpdate: false, text: 'No value saved yet', caption: 'The next agent that asks shows a card on its session to type it.' };
}

export function removeConfirmMessageOf(name: string): string {
  return `This deletes the saved value of ${name} from the Glimmervoid vault. The next agent that asks for it shows a card to type it again.`;
}

function countText(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

export function accessSummaryOf(entry: SecretEntry): string {
  if (entry.access.length === 0) return 'No project yet';
  const allowedCount = entry.access.filter((access) => access.isAllowed).length;
  const deniedCount = entry.access.length - allowedCount;
  const parts = [
    allowedCount > 0 ? countText(allowedCount, 'project', 'projects') : '',
    deniedCount > 0 ? `${deniedCount} denied` : '',
  ];
  return parts.filter((part) => part !== '').join(', ');
}
