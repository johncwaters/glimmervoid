import type { UnsentServerMessageOf } from '#shared/contracts/control-messages.ts';

type PacksStatusPayload = UnsentServerMessageOf<'packs-status'>;
type PackRow = PacksStatusPayload['packs'][number];

const EMPTY_PACK_ROW = {
  version: 1,
  files: ['pack.json'],
  needs: [],
  missingRequires: [],
  prFlows: null,
  themes: [],
  previewUrl: null,
  panels: [],
  launchers: [],
  sessions: null,
  statusUrls: [],
  agent: null,
  mcpServers: [],
  hooks: [],
  agentClis: [],
  settings: [],
  engine: null,
  workers: [],
  jobs: [],
  errors: [],
} satisfies Partial<PackRow>;

const SOURCE_PACK_ROW: PackRow = {
  ...EMPTY_PACK_ROW,
  name: 'continuity-source-pack',
  description: 'Source pack for continuity check',
  dir: '/tmp/continuity-source-pack',
  state: 'approved',
  fingerprint: 'fp-continuity-source',
  isPlacedByHand: false,
};

function pendingPackRowIn(state: 'pending' | 'approved'): PackRow {
  return {
    ...EMPTY_PACK_ROW,
    name: 'continuity-pending-pack',
    description: 'Pending pack for continuity check',
    dir: '/tmp/continuity-pending-pack',
    state,
    fingerprint: 'fp-continuity-pending',
    isPlacedByHand: true,
  };
}

function packSourceRowWith(isEnabled: boolean): PacksStatusPayload['sources'][number] {
  return {
    url: 'https://github.com/example/continuity-packs',
    slug: 'continuity-source-slug',
    dir: '/tmp/continuity-source',
    isBuiltIn: false,
    packs: [
      {
        name: 'continuity-source-pack',
        dir: '/tmp/continuity-source/continuity-source-pack',
        isEnabled,
        version: 1,
        description: 'Source pack for continuity check',
        kinds: ['Panel'],
        iconDataUrl: null,
        fingerprint: null,
        themeSwatches: [],
        previewUrl: null,
      },
    ],
    error: null,
  };
}

export function buildPacksStatusPayload({ pendingState = 'pending', includePending = true, includeSourcePack = true, includeSource = true }: {
  pendingState?: 'pending' | 'approved';
  includePending?: boolean;
  includeSourcePack?: boolean;
  includeSource?: boolean;
} = {}): PacksStatusPayload {
  return {
    type: 'packs-status',
    packs: [
      ...(includePending ? [pendingPackRowIn(pendingState)] : []),
      ...(includeSourcePack ? [SOURCE_PACK_ROW] : []),
    ],
    sources: includeSource ? [packSourceRowWith(includeSourcePack)] : [],
    themes: [],
    panels: [],
    launchers: [],
    automations: [],
    providers: [],
    warnings: [],
  };
}
