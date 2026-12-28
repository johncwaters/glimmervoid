import { z } from 'zod';
import { dropRetiredProvider } from '../retired-provider-core.ts';
import { ConfiguredDefault, ModelSelection } from './agent-models.ts';

const RememberedAgent = z.strictObject({ agentId: z.string().min(1), startedAtMs: z.number() });
const RememberedSelection = z.strictObject({ selection: ModelSelection, pickedAtMs: z.number(), configuredAtPick: ConfiguredDefault.nullable() });
type RememberedSelection = z.infer<typeof RememberedSelection>;

export const MAX_RECENT_MODELS = 5;

export const StartPicks = z.strictObject({
  version: z.literal(3),
  agentByPath: z.record(z.string(), RememberedAgent),
  selectionByAgent: z.record(z.string(), RememberedSelection),
  recentModelsByAgent: z.record(z.string(), z.array(z.string().min(1)).max(MAX_RECENT_MODELS)).default({}),
});
export type StartPicks = z.infer<typeof StartPicks>;

const StartPicksVersion1 = z.strictObject({
  version: z.literal(1),
  agentByPath: z.record(z.string(), RememberedAgent),
  selectionByAgent: z.record(z.string(), z.unknown()),
}).transform((picks): StartPicks => ({ version: 3, agentByPath: picks.agentByPath, selectionByAgent: {}, recentModelsByAgent: {} }));

function selectionsOffOpenRouter(selections: Record<string, unknown>): Record<string, RememberedSelection> {
  const kept: Record<string, RememberedSelection> = {};
  for (const [agentId, remembered] of Object.entries(selections)) {
    const copy = structuredClone(remembered) as { selection?: unknown };
    if (dropRetiredProvider(copy?.selection) === 'openrouter') continue;
    const parsed = RememberedSelection.safeParse(copy);
    if (parsed.success) kept[agentId] = parsed.data;
  }
  return kept;
}

const StartPicksVersion2 = z.strictObject({
  version: z.literal(2),
  agentByPath: z.record(z.string(), RememberedAgent),
  selectionByAgent: z.record(z.string(), z.unknown()),
}).transform((picks): StartPicks => ({ version: 3, agentByPath: picks.agentByPath, selectionByAgent: selectionsOffOpenRouter(picks.selectionByAgent), recentModelsByAgent: {} }));

export const StartPicksFile = z.union([StartPicks, StartPicksVersion2, StartPicksVersion1]);
