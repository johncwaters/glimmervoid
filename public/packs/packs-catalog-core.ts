import type { PackRow, PackSourceRow, PacksStatus } from '#shared/contracts/control/pack-messages.ts';
import { packKindLabels } from '#shared/pack-approval.ts';
import { packCoverOf } from './pack-cover-core.ts';
import type { PackCoverView } from './pack-cover-core.ts';
import { packChipOf, packProblemsOf, sourceLabel } from './pack-page-core.ts';
import type { PackChip } from './pack-page-core.ts';
import type { PackPageTarget } from './pack-page-store.ts';

type SourceStatusTone = 'busy' | 'ok' | 'error';
export type SourceStatus = { tone: SourceStatusTone; text: string };

export type SourceRequest =
  | { type: 'pack-source-add'; url: string }
  | { type: 'pack-source-update'; slug: string }
  | { type: 'pack-source-remove'; slug: string };

export interface CatalogButton {
  id: string;
  label: string;
  variant: 'primary' | 'secondary' | 'quiet';
  action: string;
  statusKey: string;
  request: SourceRequest;
}

export interface CatalogCard {
  key: string;
  packName: string;
  target: PackPageTarget;
  title: string;
  metaText: string;
  packState: PackRow['state'] | undefined;
  chip: PackChip | null;
  cover: PackCoverView;
  problemText: string | null;
  descriptionText: string | null;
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
  runRequest: (statusKey: string, request: SourceRequest) => void;
}

type PackOrigin = { source: PackSourceRow; pack: PackSourceRow['packs'][number] };
type GlyphPathOfKinds = (kinds: readonly string[]) => string;

export const ADD_SOURCE_STATUS_KEY = 'add-source';
export const PACKS_TRUST_LINE = 'An approved pack runs its commands on this machine; any change to its files asks again.';
export const WAITING_FOR_PACKS_TEXT = 'Waiting for the server to list packs.';
const META_SEPARATOR = ' . ';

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

function panelIconUrlOf(panels: PacksStatus['panels'], packName: string): string | null {
  return panels.find((panel) => panel.pack === packName && panel.iconUrl !== null)?.iconUrl ?? null;
}

function isPlainlyInstalled(row: PackRow): boolean {
  return row.state === 'approved' && row.missingRequires.length === 0;
}

function installedCard(row: PackRow, origin: PackOrigin | null, iconUrl: string | null, glyphPathOf: GlyphPathOfKinds): CatalogCard {
  const originText = origin === null ? (row.isPlacedByHand ? 'Placed by hand' : null) : sourceLabel(origin.source);
  const kinds = packKindLabels({ ...row, communitySources: row.community?.sources ?? [] });
  return {
    key: `installed:${row.name}`,
    packName: row.name,
    target: { packName: row.name, slug: null },
    title: row.name,
    metaText: [...kinds, ...(originText === null ? [] : [originText])].join(META_SEPARATOR),
    packState: row.state,
    chip: isPlainlyInstalled(row) ? null : packChipOf(row),
    cover: packCoverOf({ packName: row.name, previewDataUrl: row.previewDataUrl, swatches: row.themes.map((theme) => theme.swatch), iconUrl, glyphPath: glyphPathOf(kinds) }),
    problemText: packProblemsOf(row)[0] ?? null,
    descriptionText: row.description,
  };
}

function discoverCard(source: PackSourceRow, pack: PackSourceRow['packs'][number], glyphPathOf: GlyphPathOfKinds): CatalogCard {
  const originText = pack.isEnabled ? `${sourceLabel(source)} . enabled, but its installed folder is missing` : sourceLabel(source);
  return {
    key: `discover:${source.slug}/${pack.name}`,
    packName: pack.name,
    target: { packName: pack.name, slug: source.slug },
    title: pack.name,
    metaText: [...pack.kinds, originText].join(META_SEPARATOR),
    packState: undefined,
    chip: null,
    cover: packCoverOf({ packName: pack.name, previewDataUrl: pack.previewDataUrl, swatches: pack.themeSwatches, iconUrl: pack.iconDataUrl, glyphPath: glyphPathOf(pack.kinds) }),
    problemText: null,
    descriptionText: pack.description,
  };
}

function catalogSource(source: PackSourceRow): CatalogSource {
  const base = { key: source.slug, error: source.error };
  if (source.isBuiltIn) return { ...base, title: sourceLabel(source), description: 'Ships with Glimmervoid.', buttons: [], statusKey: null };
  const update: CatalogButton = { id: 'update', label: 'Update', variant: 'secondary', action: 'pack-source-update', statusKey: source.slug, request: { type: 'pack-source-update', slug: source.slug } };
  const remove: CatalogButton = { id: 'remove', label: 'Remove source', variant: 'secondary', action: 'pack-source-remove', statusKey: source.slug, request: { type: 'pack-source-remove', slug: source.slug } };
  return { ...base, title: source.url, description: `Clone: ${source.dir}`, buttons: [update, remove], statusKey: source.slug };
}

export function hasSourceError(status: PacksStatus | null): boolean {
  return status?.sources.some((source) => source.error !== null) ?? false;
}

export function packsCatalogViewOf(status: PacksStatus, searchText: string, glyphPathOf: GlyphPathOfKinds): PacksCatalogView {
  const installedRows = status.packs.filter((row) => matchesSearch(searchText, row.name, row.description));
  const installedNames = new Set(status.packs.map((row) => row.name));
  const originByPackName = buildOriginByPackName(status.sources);
  const discoverCards = status.sources.flatMap((source) => source.packs
    .filter((pack) => !installedNames.has(pack.name) && matchesSearch(searchText, pack.name, pack.description, sourceLabel(source)))
    .map((pack) => discoverCard(source, pack, glyphPathOf)));
  return {
    warnings: status.warnings,
    installed: {
      cards: installedRows.map((row) => installedCard(row, originByPackName.get(row.name) ?? null, panelIconUrlOf(status.panels, row.name), glyphPathOf)),
      emptyText: status.packs.length === 0 ? 'No packs yet. Pick one under Discover, or copy a pack folder into ~/.glimmervoid/packs/.' : 'No installed pack matches.',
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
