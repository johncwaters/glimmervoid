import { z } from 'zod';

const DISPLAY_LIMITS = Object.freeze({
  elements: 64,
  childrenPerElement: 12,
  depth: 6,
  tabs: 6,
  gridColumns: 4,
  columns: 8,
  rows: 50,
  bars: 20,
  points: 60,
  labelChars: 80,
  cellChars: 200,
  changeChars: 40,
  textChars: 1000,
  viewBytes: 256 * 1024,
  requestBytes: 512 * 1024,
});

export const DISPLAY_REQUEST_MAX_BYTES = DISPLAY_LIMITS.requestBytes;

const ElementId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/, { error: 'an element id must be 1 to 40 lowercase letters, digits or dashes, starting with a letter or digit' });
const DisplayLabel = z.string().min(1).max(DISPLAY_LIMITS.labelChars);
const DisplayCell = z.union([z.string().max(DISPLAY_LIMITS.cellChars), z.number().finite()]);
const DisplayTone = z.enum(['good', 'warn', 'bad', 'neutral']);
export type DisplayTone = z.infer<typeof DisplayTone>;
const Children = z.array(ElementId).max(DISPLAY_LIMITS.childrenPerElement).describe('Ids of the child elements, in order');
const LabeledValue = z.strictObject({ label: DisplayLabel, value: z.number().finite() });

export const DisplayElement = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('stack'), direction: z.enum(['row', 'column']).optional().describe('column (default) stacks children top to bottom, row side by side'), children: Children }),
  z.strictObject({ type: z.literal('grid'), columns: z.number().int().min(1).max(DISPLAY_LIMITS.gridColumns), children: Children }),
  z.strictObject({ type: z.literal('card'), title: DisplayLabel.optional(), children: Children }),
  z.strictObject({ type: z.literal('tabs'), labels: z.array(DisplayLabel).min(1).max(DISPLAY_LIMITS.tabs).describe('One label per child, in order'), children: Children }),
  z.strictObject({ type: z.literal('heading'), text: DisplayLabel }),
  z.strictObject({ type: z.literal('text'), text: z.string().min(1).max(DISPLAY_LIMITS.textChars), muted: z.boolean().optional() }),
  z.strictObject({
    type: z.literal('metric'),
    label: DisplayLabel,
    value: DisplayCell.describe('The number or short text shown large'),
    change: z.string().min(1).max(DISPLAY_LIMITS.changeChars).optional().describe('A short delta under the value, such as +12% wow'),
    tone: DisplayTone.optional().describe('Colors the change'),
  }),
  z.strictObject({ type: z.literal('badge'), text: DisplayLabel, tone: DisplayTone.optional() }),
  z.strictObject({ type: z.literal('progress'), label: DisplayLabel, value: z.number().finite().min(0), max: z.number().finite().positive().optional().describe('Defaults to 100') }),
  z.strictObject({
    type: z.literal('table'),
    columns: z.array(DisplayLabel).min(1).max(DISPLAY_LIMITS.columns),
    rows: z.array(z.array(DisplayCell).max(DISPLAY_LIMITS.columns)).max(DISPLAY_LIMITS.rows).describe('One cell per column; numbers align right'),
  }),
  z.strictObject({ type: z.literal('bar-chart'), bars: z.array(z.strictObject({ label: DisplayLabel, value: z.number().finite().min(0) })).min(1).max(DISPLAY_LIMITS.bars) }),
  z.strictObject({ type: z.literal('line-chart'), points: z.array(LabeledValue).min(2).max(DISPLAY_LIMITS.points) }),
]);
export type DisplayElement = z.infer<typeof DisplayElement>;

const DisplayElements = z.record(ElementId, DisplayElement).describe('Every element by its id; containers name their children by id');

function childIdsOf(element: DisplayElement): readonly string[] {
  return 'children' in element ? element.children : [];
}

function displayTreeProblems(root: string, elements: Readonly<Record<string, DisplayElement>>): string[] {
  const elementIds = Object.keys(elements);
  if (elementIds.length > DISPLAY_LIMITS.elements) return [`a display holds at most ${DISPLAY_LIMITS.elements} elements, this one has ${elementIds.length}`];
  if (!Object.hasOwn(elements, root)) return [`root names ${root}, which is not in elements`];
  const viewBytes = new TextEncoder().encode(JSON.stringify(elements)).byteLength;
  if (viewBytes > DISPLAY_LIMITS.viewBytes) return [`a display's elements carry at most ${DISPLAY_LIMITS.viewBytes} bytes of JSON, these carry ${viewBytes}; show fewer or smaller tables`];
  const problems: string[] = [];
  const parentById = new Map<string, string>();
  for (const [elementId, element] of Object.entries(elements)) {
    if (element.type === 'tabs' && element.labels.length !== element.children.length) problems.push(`tabs ${elementId} has ${element.labels.length} labels for ${element.children.length} children`);
    if (element.type === 'table' && element.rows.some((row) => row.length > element.columns.length)) problems.push(`table ${elementId} has a row with more cells than its ${element.columns.length} columns`);
    for (const childId of childIdsOf(element)) {
      if (!Object.hasOwn(elements, childId)) problems.push(`${elementId} names child ${childId}, which is not in elements`);
      if (childId === root) problems.push(`${elementId} names the root ${root} as a child`);
      const earlierParent = parentById.get(childId);
      if (earlierParent !== undefined) problems.push(`${childId} is a child of both ${earlierParent} and ${elementId}; give each element one parent`);
      parentById.set(childId, elementId);
    }
  }
  if (problems.length > 0) return problems;
  const depthById = new Map<string, number>([[root, 1]]);
  const pending = [root];
  for (let elementId = pending.pop(); elementId !== undefined; elementId = pending.pop()) {
    const depth = depthById.get(elementId) ?? 1;
    if (depth > DISPLAY_LIMITS.depth) return [`${elementId} sits ${depth} levels deep; a display nests at most ${DISPLAY_LIMITS.depth}`];
    for (const childId of childIdsOf(elements[elementId] as DisplayElement)) {
      depthById.set(childId, depth + 1);
      pending.push(childId);
    }
  }
  const unreachableIds = elementIds.filter((elementId) => !depthById.has(elementId));
  if (unreachableIds.length > 0) return [`${unreachableIds.join(', ')} cannot be reached from root ${root}`];
  return [];
}

const DISPLAY_TREE_SHAPE = {
  title: DisplayLabel.describe('The title over the display'),
  root: ElementId.describe('The id of the element the display starts from'),
  elements: DisplayElements,
};

function refineTree(tree: { root: string; elements: Record<string, DisplayElement> }, context: z.RefinementCtx): void {
  for (const problem of displayTreeProblems(tree.root, tree.elements)) context.addIssue({ code: 'custom', message: problem, path: ['elements'] });
}

export const AgentDisplayRequest = z.discriminatedUnion('command', [
  z.strictObject({ command: z.literal('show'), ...DISPLAY_TREE_SHAPE }).superRefine(refineTree),
  z.strictObject({ command: z.literal('clear') }),
]);
export type AgentDisplayRequest = z.infer<typeof AgentDisplayRequest>;

export const AgentDisplayReply = z.strictObject({ ok: z.literal(true), note: z.string() });
export type AgentDisplayReply = z.infer<typeof AgentDisplayReply>;

export const SessionDisplay = z.strictObject({ ...DISPLAY_TREE_SHAPE, postedAt: z.number().finite() }).superRefine(refineTree);
export type SessionDisplay = z.infer<typeof SessionDisplay>;

export const SessionDisplayState = z.strictObject({ display: SessionDisplay.nullable(), closedAt: z.number().finite().nullable() });
export type SessionDisplayState = z.infer<typeof SessionDisplayState>;

export const SessionDisplaysBySession = z.record(z.string(), SessionDisplayState);

export const DISPLAY_FIELD_SCHEMAS = Object.freeze(DISPLAY_TREE_SHAPE);
