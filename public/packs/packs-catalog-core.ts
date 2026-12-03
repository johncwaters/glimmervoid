import type { PackRow, PackSourceRow, PackThemeSwatch, PacksStatus } from '#shared/contracts/control/pack-messages.ts';
import { packKindLabels } from '#shared/pack-approval.ts';

type SourceStatusTone = 'busy' | 'ok' | 'error';
export type SourceStatus = { tone: SourceStatusTone; text: string };

export type SourceRequest =
  | { type: 'pack-source-add'; url: string }
  | { type: 'pack-source-update'; slug: string }
  | { type: 'pack-source-remove'; slug: string }
  | { type: 'pack-source-enable'; slug: string; pack: string; isEnabled: boolean }
  | { type: 'pack-folder-remove'; dir: string; packName: string };

export type CatalogCommand =
  | { type: 'open-detail'; packName: string }
  | { type: 'open-panel'; packName: string }
  | { type: 'confirm-folder-removal'; statusKey: string; dir: string; packName: string }
  | { type: 'source-request'; statusKey: string; request: SourceRequest };

export interface CatalogButton {
  id: string;
  label: string;
  variant: 'primary' | 'secondary' | 'quiet';
  action: string;
  lockingStatusKey: string | null;
  command: CatalogCommand;
}

interface SwatchLine {
  color: string;
  width: string;
}

interface SwatchPreview {
  background: string;
  lines: readonly SwatchLine[];
}

export interface CardPreview {
  imageUrl: string | null;
  swatches: readonly SwatchPreview[] | null;
  iconUrl: string | null;
  glyphPath: string | null;
}

interface CatalogChip {
  text: string;
  tone: 'failed' | 'warning';
}

export interface CatalogCard {
  key: string;
  title: string;
  metaText: string;
  packState: PackRow['state'] | undefined;
  chip: CatalogChip | null;
  preview: CardPreview;
  problemText: string | null;
  descriptionText: string | null;
  buttons: readonly CatalogButton[];
  statusKey: string | null;
}

export interface CatalogSource {
  key: string;
  title: string;
  description: string;
  error: string | null;
  buttons: readonly CatalogButton[];
  statusKey: string | null;
}

export interface CatalogSection {
  cards: readonly CatalogCard[];
  emptyText: string;
}

export interface PacksCatalogView {
  warnings: readonly string[];
  installed: CatalogSection;
  discover: CatalogSection;
  sources: readonly CatalogSource[];
}

type StatusLineView = { tone: 'busy' | 'error' | null; text: string };

export interface CatalogActionHandlers {
  statusLineOf: (statusKey: string) => StatusLineView;
  isBusy: (statusKey: string | null) => boolean;
  runCommand: (command: CatalogCommand) => void;
}

type PackOrigin = { source: PackSourceRow; pack: PackSourceRow['packs'][number] };
type PackPanelInfo = { iconUrl: string | null };
type GlyphPathOfKinds = (kinds: readonly string[]) => string;

export const ADD_SOURCE_STATUS_KEY = 'add-source';
export const PACKS_TRUST_LINE = 'An approved pack runs its commands on this machine; any change to its files asks again.';
export const WAITING_FOR_PACKS_TEXT = 'Waiting for the server to list packs.';
const BUILT_IN_SOURCE_LABEL = 'Glimmervoid examples';
const MAX_PREVIEW_SWATCHES = 4;
const META_SEPARATOR = ' . ';
const CHIP_BY_STATE: { readonly [State in PackRow['state']]: CatalogChip | null } = {
  pending: { text: 'Needs approval', tone: 'warning' },
  approved: null,
  invalid: { text: 'Problem', tone: 'failed' },
};

function sourceLabel(source: PackSourceRow): string {
  if (source.isBuiltIn) return BUILT_IN_SOURCE_LABEL;
  return source.url.replace(/^https?:\/\/(www\.)?(github\.com\/)?/, '').replace(/\.git$/, '');
}

function nameWithVersion(packName: string, version: number | null): string {
  return version === null ? packName : `${packName} v${version}`;
}

function matchesSearch(searchText: string, ...texts: (string | null)[]): boolean {
  const needle = searchText.trim().toLowerCase();
  if (needle === '') return true;
  return texts.some((text) => text?.toLowerCase().includes(needle) ?? false);
}

function buildOriginByPackName(sources: readonly PackSourceRow[]): Map<string, PackOrigin> {
  const originByPackName = new Map<string, PackOrigin>();
  for (const source of sources) {
    for (const pack of source.packs) {
      if (!pack.isEnabled || originByPackName.has(pack.name)) continue;
      originByPackName.set(pack.name, { source, pack });
    }
  }
  return originByPackName;
}

function buildPanelInfoByPackName(panels: PacksStatus['panels']): Map<string, PackPanelInfo> {
  const panelInfoByPackName = new Map<string, PackPanelInfo>();
  for (const panel of panels) {
    const existing = panelInfoByPackName.get(panel.pack);
    if (!existing) {
      panelInfoByPackName.set(panel.pack, { iconUrl: panel.iconUrl });
      continue;
    }
    if (existing.iconUrl === null && panel.iconUrl !== null) existing.iconUrl = panel.iconUrl;
  }
  return panelInfoByPackName;
}

function swatchPreview(swatch: PackThemeSwatch): SwatchPreview {
  return {
    background: swatch.bg,
    lines: [
      { color: swatch.accent, width: '40%' },
      { color: swatch.card, width: '80%' },
      { color: swatch.card, width: '65%' },
      { color: swatch.text, width: '30%' },
    ],
  };
}

type PreviewSource = { previewDataUrl: string | null; swatches: readonly PackThemeSwatch[]; iconUrl: string | null; kinds: readonly string[] };

function cardPreview(source: PreviewSource, glyphPathOf: GlyphPathOfKinds): CardPreview {
  const emptyPreview: CardPreview = { imageUrl: null, swatches: null, iconUrl: null, glyphPath: null };
  if (source.previewDataUrl !== null) return { ...emptyPreview, imageUrl: source.previewDataUrl };
  if (source.swatches.length > 0) return { ...emptyPreview, swatches: source.swatches.slice(0, MAX_PREVIEW_SWATCHES).map(swatchPreview) };
  if (source.iconUrl !== null) return { ...emptyPreview, iconUrl: source.iconUrl };
  return { ...emptyPreview, glyphPath: glyphPathOf(source.kinds) };
}

function sourceEnableButton(statusKey: string, slug: string, packName: string, isEnabled: boolean): CatalogButton {
  return {
    id: isEnabled ? 'enable' : 'disable',
    label: isEnabled ? 'Enable' : 'Remove',
    variant: 'secondary',
    action: isEnabled ? 'pack-source-enable' : 'pack-source-disable',
    lockingStatusKey: statusKey,
    command: { type: 'source-request', statusKey, request: { type: 'pack-source-enable', slug, pack: packName, isEnabled } },
  };
}

function removalButtons(row: PackRow, origin: PackOrigin | null): { buttons: CatalogButton[]; statusKey: string | null } {
  if (origin !== null) {
    const statusKey = `${origin.source.slug}/${origin.pack.name}`;
    return { buttons: [sourceEnableButton(statusKey, origin.source.slug, origin.pack.name, false)], statusKey };
  }
  if (!row.isPlacedByHand) return { buttons: [], statusKey: null };
  const statusKey = `folder:${row.dir}`;
  const removeFolder: CatalogButton = {
    id: 'remove-folder',
    label: 'Remove folder',
    variant: 'secondary',
    action: 'pack-folder-remove',
    lockingStatusKey: statusKey,
    command: { type: 'confirm-folder-removal', statusKey, dir: row.dir, packName: row.name },
  };
  return { buttons: [removeFolder], statusKey };
}

function installedButtons(row: PackRow, origin: PackOrigin | null, hasPanel: boolean): { buttons: CatalogButton[]; statusKey: string | null } {
  const details: CatalogButton = { id: 'details', label: 'Details', variant: 'quiet', action: 'pack-details', lockingStatusKey: null, command: { type: 'open-detail', packName: row.name } };
  const approve: CatalogButton[] = row.state === 'pending'
    ? [{ id: 'approve', label: 'Approve', variant: 'primary', action: 'pack-approve', lockingStatusKey: null, command: { type: 'open-detail', packName: row.name } }]
    : [];
  const openPanel: CatalogButton[] = row.state === 'approved' && hasPanel
    ? [{ id: 'open-panel', label: 'Open panel', variant: 'secondary', action: 'pack-open-panel', lockingStatusKey: null, command: { type: 'open-panel', packName: row.name } }]
    : [];
  const removal = removalButtons(row, origin);
  return { buttons: [details, ...approve, ...openPanel, ...removal.buttons], statusKey: removal.statusKey };
}

function installedCard(row: PackRow, origin: PackOrigin | null, panelInfo: PackPanelInfo | null, glyphPathOf: GlyphPathOfKinds): CatalogCard {
  const originText = origin === null ? (row.isPlacedByHand ? 'Placed by hand' : null) : sourceLabel(origin.source);
  const kinds = packKindLabels({ ...row, communitySources: row.community?.sources ?? [] });
  const problemText = row.errors[0] ?? (row.missingRequires.length === 0 ? null : `Missing here: ${row.missingRequires.join(', ')}`);
  const { buttons, statusKey } = installedButtons(row, origin, panelInfo !== null);
  return {
    key: `installed:${row.name}`,
    title: nameWithVersion(row.name, row.version),
    metaText: [...kinds, ...(originText === null ? [] : [originText])].join(META_SEPARATOR),
    packState: row.state,
    chip: CHIP_BY_STATE[row.state],
    preview: cardPreview({ previewDataUrl: row.previewDataUrl, swatches: row.themes.map((theme) => theme.swatch), iconUrl: panelInfo?.iconUrl ?? null, kinds }, glyphPathOf),
    problemText,
    descriptionText: problemText === null && row.description ? row.description : null,
    buttons,
    statusKey,
  };
}

function discoverCard(source: PackSourceRow, pack: PackSourceRow['packs'][number], glyphPathOf: GlyphPathOfKinds): CatalogCard {
  const originText = pack.isEnabled ? `${sourceLabel(source)} . enabled, but its installed folder is missing` : sourceLabel(source);
  const statusKey = `${source.slug}/${pack.name}`;
  return {
    key: `discover:${statusKey}`,
    title: nameWithVersion(pack.name, pack.version),
    metaText: [...pack.kinds, originText].join(META_SEPARATOR),
    packState: undefined,
    chip: null,
    preview: cardPreview({ previewDataUrl: pack.previewDataUrl, swatches: pack.themeSwatches, iconUrl: pack.iconDataUrl, kinds: pack.kinds }, glyphPathOf),
    problemText: null,
    descriptionText: pack.description || null,
    buttons: [sourceEnableButton(statusKey, source.slug, pack.name, !pack.isEnabled)],
    statusKey,
  };
}

function catalogSource(source: PackSourceRow): CatalogSource {
  const base = { key: source.slug, error: source.error };
  if (source.isBuiltIn) return { ...base, title: BUILT_IN_SOURCE_LABEL, description: 'Ships with Glimmervoid.', buttons: [], statusKey: null };
  const update: CatalogButton = { id: 'update', label: 'Update', variant: 'secondary', action: 'pack-source-update', lockingStatusKey: source.slug, command: { type: 'source-request', statusKey: source.slug, request: { type: 'pack-source-update', slug: source.slug } } };
  const remove: CatalogButton = { id: 'remove', label: 'Remove source', variant: 'secondary', action: 'pack-source-remove', lockingStatusKey: source.slug, command: { type: 'source-request', statusKey: source.slug, request: { type: 'pack-source-remove', slug: source.slug } } };
  return { ...base, title: source.url, description: `Clone: ${source.dir}`, buttons: [update, remove], statusKey: source.slug };
}

export function hasSourceError(status: PacksStatus | null): boolean {
  return status?.sources.some((source) => source.error !== null) ?? false;
}

export function packsCatalogViewOf(status: PacksStatus, searchText: string, glyphPathOf: GlyphPathOfKinds): PacksCatalogView {
  const installedRows = status.packs.filter((row) => matchesSearch(searchText, row.name, row.description));
  const installedNames = new Set(status.packs.map((row) => row.name));
  const originByPackName = buildOriginByPackName(status.sources);
  const panelInfoByPackName = buildPanelInfoByPackName(status.panels);
  const discoverCards = status.sources.flatMap((source) => source.packs
    .filter((pack) => !installedNames.has(pack.name) && matchesSearch(searchText, pack.name, pack.description, sourceLabel(source)))
    .map((pack) => discoverCard(source, pack, glyphPathOf)));
  return {
    warnings: status.warnings,
    installed: {
      cards: installedRows.map((row) => installedCard(row, originByPackName.get(row.name) ?? null, panelInfoByPackName.get(row.name) ?? null, glyphPathOf)),
      emptyText: status.packs.length === 0 ? 'No packs yet. Enable one under Discover, or copy a pack folder into ~/.glimmervoid/packs/.' : 'No installed pack matches.',
    },
    discover: {
      cards: discoverCards,
      emptyText: status.sources.length === 0 ? 'No pack sources yet. Add one under Sources.' : 'Every pack from your sources is installed.',
    },
    sources: status.sources.map(catalogSource),
  };
}

export function statusLineViewOf(status: SourceStatus | undefined): StatusLineView {
  if (status === undefined) return { tone: null, text: '' };
  if (status.tone === 'ok') return { tone: null, text: status.text };
  return { tone: status.tone, text: status.text };
}
