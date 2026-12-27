import { clock } from '#shared/clock.ts';
import type { PackRow, PackSourceRow, PacksStatus, PackThemeSwatch } from '#shared/contracts/control/pack-messages.ts';
import { packVaultName } from '#shared/contracts/secrets.ts';
import { capitalized, launcherDetail, packGrantSections, packKindLabels, packWarnings } from '#shared/pack-approval.ts';
import type { PackGrantSection } from '#shared/pack-approval.ts';
import { metaLineOf } from '../meta-line-core.ts';
import type { PackPageTarget } from './pack-page-store.ts';
import { packCoverOf } from './pack-cover-core.ts';
import type { PackCoverView } from './pack-cover-core.ts';

export type PackChip = { text: string; tone: 'failed' | 'warning' | 'accent' };

export type PackDetails = { row: PackRow | null; readme: string | null; error: string | null };
type PackFact = { label: string; text: string };
type PackThemeChoice = { themeId: string; label: string; swatch: PackThemeSwatch };
type PackLauncherChoice = { launcherId: string; label: string; detail: string; disabledReason: string | null; lastRun: { text: string; isOk: boolean } | null };
type PackRemoval = ({ kind: 'source'; slug: string } | { kind: 'folder'; dir: string }) & { description: string; isDanger: boolean };

export interface PackSetupView {
  settingsRow: PackRow | null;
  settingsKey: string | null;
  themes: readonly PackThemeChoice[];
  launchers: readonly PackLauncherChoice[];
  sessionsNote: string | null;
}

export interface PackPageView {
  packName: string;
  sourceSlug: string | null;
  metaText: string;
  chip: PackChip | null;
  cover: PackCoverView;
  showCover: boolean;
  description: string | null;
  problems: readonly string[];
  readError: string | null;
  warnings: readonly string[];
  step: 'install' | 'approve' | 'use' | 'broken';
  fingerprint: string | null;
  readState: 'reading' | 'read' | 'failed';
  grantSummary: string | null;
  hasPanel: boolean;
  hasHeaderActions: boolean;
  sessionsNote: string | null;
  setup: PackSetupView | null;
  grantSections: readonly PackGrantSection[];
  facts: readonly PackFact[];
  files: readonly string[];
  readme: string | null;
  removal: PackRemoval | null;
}

type SourcePack = PackSourceRow['packs'][number];
type PackOffer = { source: PackSourceRow; pack: SourcePack };

export const PACK_TRUST_LINE = 'This approves exactly the files listed here. Any change to them asks again.';
const CHANGED_FILES_TEXT = 'The files changed, so this pack is still off. Check them again, then approve.';
const EARLIER_FILES_TEXT = 'The source went back to files you approved before, so those are on. Check them here.';
const NEW_WARNING_TEXT = 'This pack is still off: it has a warning it did not have before. Read it, then approve.';
const SOURCE_REMOVAL_DESCRIPTION = 'Turns this pack off. You can install it again from your sources.';
const FOLDER_REMOVAL_DESCRIPTION = 'Deletes this folder and every file in it from your machine.';
const SESSIONS_NOTE = 'New sessions pick this pack up. Sessions already running keep what they started with.';
const GRANT_SUMMARY_BY_TITLE: Readonly<Record<string, string>> = {
  'Runs on this machine': 'runs commands on this machine',
  'Gets from your vault': 'gets keys from your vault',
  'Reaches the web': 'reaches the web',
  'Changes every session': 'changes every session',
  'Adds to the dashboard': 'adds to the dashboard',
};

export function sourceLabel(source: PackSourceRow): string {
  if (source.isBuiltIn) return 'Glimmervoid examples';
  return source.url.replace(/^https?:\/\/(www\.)?(github\.com\/)?/, '').replace(/\.git$/, '');
}

function joinedWithAnd(parts: readonly string[]): string {
  if (parts.length < 2) return parts.join('');
  return `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`;
}

function grantSummaryOf(sections: readonly PackGrantSection[]): string | null {
  const summaries = sections.flatMap((section) => GRANT_SUMMARY_BY_TITLE[section.title] ?? []);
  return summaries.length === 0 ? null : `It ${joinedWithAnd(summaries)}.`;
}

function offerOf(sources: readonly PackSourceRow[], target: PackPageTarget, isInstalled: boolean): PackOffer | null {
  const offers = sources.flatMap((source) => source.packs.filter((pack) => pack.name === target.packName).map((pack) => ({ source, pack })));
  if (isInstalled) return offers.find((offer) => offer.pack.isEnabled) ?? null;
  return offers.find((offer) => offer.source.slug === target.slug) ?? offers[0] ?? null;
}

export function packSlugToRead(status: PacksStatus, target: PackPageTarget): string | null {
  const isInstalled = status.packs.some((row) => row.name === target.packName);
  return isInstalled ? null : offerOf(status.sources, target, false)?.source.slug ?? null;
}

export function packChipOf(row: PackRow): PackChip {
  if (row.state === 'pending') return { text: 'Needs approval', tone: 'warning' };
  if (row.state === 'invalid') return { text: 'Problem', tone: 'failed' };
  return row.missingRequires.length > 0 ? { text: 'Off here', tone: 'warning' } : { text: 'Installed', tone: 'accent' };
}

export function packProblemsOf(row: PackRow): string[] {
  const missingText = row.missingRequires.length === 0 ? [] : [`Off until this machine has ${row.missingRequires.join(', ')}.`];
  return [...row.errors, ...missingText];
}

function stepOf(installedRow: PackRow | null, details: PackDetails | null): PackPageView['step'] {
  if (installedRow === null) return (details?.row?.errors.length ?? 0) > 0 ? 'broken' : 'install';
  if (installedRow.state === 'invalid' || installedRow.errors.length > 0) return 'broken';
  return installedRow.state === 'approved' ? 'use' : 'approve';
}

function readStateOf(details: PackDetails | null): PackPageView['readState'] {
  if (details === null) return 'reading';
  return details.error === null ? 'read' : 'failed';
}

function lastRunTextOf({ atMs, note }: { atMs: number; note: string }): string {
  return `${clock.format(atMs, 'date-time')}: ${note}`;
}

function launcherChoicesOf(row: PackRow, status: PacksStatus): PackLauncherChoice[] {
  const startables = [...status.launchers.map((launcher) => ({ ...launcher, lastRun: null })), ...status.automations];
  return startables.filter((startable) => startable.pack === row.name).flatMap((startable) => {
    const launcher = row.launchers.find((candidate) => candidate.id === startable.id);
    return launcher ? [{
      launcherId: launcher.id, label: launcher.label, detail: capitalized(launcherDetail(launcher)), disabledReason: startable.disabledReason === null ? null : capitalized(startable.disabledReason),
      lastRun: startable.lastRun === null ? null : { text: lastRunTextOf(startable.lastRun), isOk: startable.lastRun.isOk },
    }] : [];
  });
}

function sessionsNoteOf(row: PackRow): string | null {
  const isInUse = row.missingRequires.length === 0;
  const reachesSessions = row.agent !== null || row.mcpServers.length > 0 || row.hooks.length > 0;
  return isInUse && reachesSessions ? SESSIONS_NOTE : null;
}

function pageSessionsNoteOf(installedRow: PackRow | null, step: PackPageView['step']): string | null {
  return installedRow !== null && step === 'use' ? sessionsNoteOf(installedRow) : null;
}

function shouldShowCover(cover: PackCoverView, setup: PackSetupView | null): boolean {
  if (cover.kind === 'image') return true;
  return cover.kind === 'themes' && (setup?.themes.length ?? 0) === 0;
}

function hasHeaderActionsOf(step: PackPageView['step'], hasPanel: boolean): boolean {
  return step === 'install' || step === 'approve' || (step === 'use' && hasPanel);
}

function setupOf(row: PackRow, status: PacksStatus): PackSetupView | null {
  const isInUse = row.missingRequires.length === 0;
  const setup: PackSetupView = {
    settingsRow: row.settings.length === 0 ? null : row,
    settingsKey: row.settings.length === 0 ? null : `fingerprint ${row.fingerprint ?? 'none'}`,
    themes: isInUse ? row.themes.map((theme) => ({ themeId: `${row.name}/${theme.id}`, label: theme.label, swatch: theme.swatch })) : [],
    launchers: launcherChoicesOf(row, status),
    sessionsNote: sessionsNoteOf(row),
  };
  const hasSetup = setup.settingsKey !== null || setup.themes.length > 0 || setup.launchers.length > 0 || setup.sessionsNote !== null;
  return hasSetup ? setup : null;
}

function factsOf(row: PackRow | null, offer: PackOffer | null): PackFact[] {
  if (row === null) return [];
  const vaultKeys = row.settings.filter((setting) => setting.kind === 'secret').map((setting) => `${packVaultName(row.name, setting.key)} for ${setting.label}`);
  const facts: PackFact[] = [
    { label: 'From', text: offer === null ? 'A folder on this machine' : sourceLabel(offer.source) },
    { label: 'Folder', text: row.dir },
    { label: 'Needs', text: row.needs.map((need) => need.replace(/^(env|program) /, '')).join(', ') },
    { label: 'Vault keys', text: vaultKeys.join(', ') },
    { label: 'Status pages', text: row.statusUrls.join(', ') },
  ];
  return facts.filter((fact) => fact.text !== '');
}

function removalOf(installedRow: PackRow | null, offer: PackOffer | null): PackRemoval | null {
  if (offer?.pack.isEnabled) return { kind: 'source', slug: offer.source.slug, description: SOURCE_REMOVAL_DESCRIPTION, isDanger: false };
  return installedRow?.isPlacedByHand ? { kind: 'folder', dir: installedRow.dir, description: FOLDER_REMOVAL_DESCRIPTION, isDanger: true } : null;
}

export function installHoldReason(installedRow: PackRow, shown: Pick<PackPageView, 'fingerprint' | 'warnings'>): string | null {
  if (installedRow.state === 'invalid' || installedRow.errors.length > 0) return installedRow.errors[0] ?? 'This pack could not be read after it was installed.';
  if (installedRow.fingerprint !== shown.fingerprint) return installedRow.state === 'approved' ? EARLIER_FILES_TEXT : CHANGED_FILES_TEXT;
  if (installedRow.state === 'approved') return null;
  return packWarnings(installedRow).every((warning) => shown.warnings.includes(warning)) ? null : NEW_WARNING_TEXT;
}

export function packPageViewOf(status: PacksStatus, target: PackPageTarget, details: PackDetails | null, glyphPathOf: (kinds: readonly string[]) => string): PackPageView | null {
  const installedRow = status.packs.find((row) => row.name === target.packName) ?? null;
  const offer = offerOf(status.sources, target, installedRow !== null);
  if (installedRow === null && offer === null) return null;
  const row = installedRow ?? details?.row ?? null;
  const kinds = row === null ? offer?.pack.kinds ?? [] : packKindLabels(row);
  const version = row?.version ?? offer?.pack.version ?? null;
  const step = stepOf(installedRow, details);
  const grantSections = row === null ? [] : packGrantSections(row);
  const iconUrl = status.panels.find((panel) => panel.pack === target.packName && panel.iconUrl !== null)?.iconUrl ?? offer?.pack.iconDataUrl ?? null;
  const hasPanel = status.panels.some((panel) => panel.pack === target.packName);
  const setup = installedRow !== null && step === 'use' ? setupOf(installedRow, status) : null;
  const cover = packCoverOf({
    packName: target.packName,
    previewUrl: installedRow?.previewUrl ?? offer?.pack.previewUrl ?? null,
    swatches: row?.themes.map((theme) => theme.swatch) ?? offer?.pack.themeSwatches ?? [],
    iconUrl,
    glyphPath: glyphPathOf(kinds),
  });
  return {
    packName: target.packName,
    sourceSlug: offer?.source.slug ?? null,
    metaText: metaLineOf([...kinds, version === null ? null : `v${version}`]),
    chip: installedRow === null ? null : packChipOf(installedRow),
    cover,
    showCover: shouldShowCover(cover, setup),
    description: row?.description ?? offer?.pack.description ?? null,
    problems: row === null ? [] : packProblemsOf(row),
    readError: details?.error ?? null,
    warnings: row === null ? [] : packWarnings(row),
    step,
    fingerprint: row?.fingerprint ?? null,
    readState: readStateOf(details),
    grantSummary: grantSummaryOf(grantSections),
    hasPanel,
    hasHeaderActions: hasHeaderActionsOf(step, hasPanel),
    sessionsNote: pageSessionsNoteOf(installedRow, step),
    setup,
    grantSections,
    facts: factsOf(row, offer),
    files: row?.files ?? [],
    readme: details?.readme ?? null,
    removal: removalOf(installedRow, offer),
  };
}
