import { z } from 'zod';
import { encodeQrCode } from '../qr-code-core.ts';
import { UNKNOWN_DIFF_PATH, parseUnifiedDiff } from '../unified-diff.ts';
import {
  DISPLAY_SHARED_LIMITS,
  DisplayChecklist,
  DisplayChecklistRequest,
  DisplayComments,
  DisplayCommentsRequest,
  DisplayConfirm,
  DisplayConfirmRequest,
  DisplayDetail,
  DisplayElementId,
  DisplayForm,
  DisplayFormRequest,
  DisplayKv,
  DisplayLabel,
  DisplaySubmission,
  DisplayTone,
  componentShapeProblems,
} from './display-components.ts';
import { BoxMedia, FRAME_ROUTE } from './whiteboard.ts';

export const DISPLAY_LIMITS = Object.freeze({
  elements: 64,
  childrenPerElement: 12,
  depth: 6,
  tabs: 6,
  gridColumns: 4,
  columns: 8,
  rows: 50,
  bars: 20,
  points: 60,
  labelChars: DISPLAY_SHARED_LIMITS.labelChars,
  metricLabelChars: 32,
  cellChars: 60,
  changeChars: 40,
  textChars: 1200,
  detailChars: DISPLAY_SHARED_LIMITS.detailChars,
  whenChars: 24,
  codeChars: 2000,
  codeLines: 40,
  codeMarks: 6,
  diffChars: 8000,
  diffLines: 80,
  images: 16,
  qrChars: 213,
  choices: 6,
  choicePromptChars: 200,
  choiceContextChars: 500,
  pages: 4,
  pageHeightMin: 40,
  pageHeightMax: 2000,
  pathChars: 4096,
  treeNodes: 40,
  treeDepth: 6,
  timelineEvents: 20,
  flowNodes: 16,
  flowEdges: 24,
  flowNodesPerRank: 4,
  flowLabelChars: 40,
  edgeLabelChars: 24,
  viewBytes: 256 * 1024,
  requestBytes: 512 * 1024,
});

export const DISPLAY_REQUEST_MAX_BYTES = DISPLAY_LIMITS.requestBytes;

export const DISPLAY_LIMITS_SUMMARY = `Limits: ids 1-40 lowercase [a-z0-9-]; titles, labels and alt <=${DISPLAY_LIMITS.labelChars} chars; table cells and metric values <=${DISPLAY_LIMITS.cellChars}; metric label <=${DISPLAY_LIMITS.metricLabelChars}, change <=${DISPLAY_LIMITS.changeChars}; text and callout text <=${DISPLAY_LIMITS.textChars}, detail <=${DISPLAY_LIMITS.detailChars}; flow node <=${DISPLAY_LIMITS.flowLabelChars}, edge <=${DISPLAY_LIMITS.edgeLabelChars}, <=${DISPLAY_LIMITS.flowNodesPerRank}/rank; <=${DISPLAY_LIMITS.tabs} tabs, <=${DISPLAY_LIMITS.images} pictures, <=${DISPLAY_LIMITS.pages} pages (height ${DISPLAY_LIMITS.pageHeightMin}-${DISPLAY_LIMITS.pageHeightMax}), <=${DISPLAY_LIMITS.elements} elements, depth <=${DISPLAY_LIMITS.depth}`;

export const DISPLAY_ZONES = ['summary', 'needs', 'status', 'detail'] as const;
type DisplayZone = typeof DISPLAY_ZONES[number];

const ElementId = DisplayElementId;
export { DisplayElementId, DisplayLabel, DisplayTone };
const DisplayCell = z.union([z.string().max(DISPLAY_LIMITS.cellChars, `a table cell or metric value is a few words of at most ${DISPLAY_LIMITS.cellChars} characters; put the reasoning in a flow, compare, tree or callout`), z.number().finite()]);
const TableCell = z.union([DisplayCell, z.strictObject({
  value: DisplayCell,
  tone: DisplayTone.optional(),
  bar: z.number().min(0).max(100).optional().describe('Percent, drawn as a bar under the value'),
  detail: DisplayDetail.optional().describe('Long text, opened under the row on click'),
})]);
export type TableCell = z.infer<typeof TableCell>;

const VISIBLE_WORD = /[\p{L}\p{N}]/u;
const ChartTitle = z.string({ error: 'a chart needs a title naming what it measures and its unit, such as Completion rate, % per day' }).max(DISPLAY_LIMITS.labelChars).regex(VISIBLE_WORD, 'a chart title names what it measures in words').describe('What it measures, with its unit');
const Children = z.array(ElementId).max(DISPLAY_LIMITS.childrenPerElement).describe('Ids of the child elements, in order');
const LabeledValue = z.strictObject({ label: DisplayLabel, value: z.number().finite() });
const FlowNode = z.strictObject({
  id: ElementId,
  label: z.string().min(1).max(DISPLAY_LIMITS.flowLabelChars),
  detail: DisplayDetail.optional(),
  tone: DisplayTone.optional(),
});
const FlowEdge = z.strictObject({
  from: ElementId,
  to: ElementId,
  label: z.string().min(1).max(DISPLAY_LIMITS.edgeLabelChars).optional(),
  dashed: z.boolean().optional(),
});

const SHARED_ELEMENTS = [
  z.strictObject({ type: z.literal('stack'), direction: z.enum(['row', 'column']).optional().describe('column (default) stacks children top to bottom, row side by side'), children: Children }),
  z.strictObject({ type: z.literal('grid'), columns: z.number().int().min(1).max(DISPLAY_LIMITS.gridColumns), children: Children }),
  z.strictObject({ type: z.literal('card'), title: DisplayLabel.optional(), children: Children }),
  z.strictObject({
    type: z.literal('section'),
    zone: z.enum(DISPLAY_ZONES),
    title: DisplayLabel.optional(),
    children: Children,
  }),
  z.strictObject({ type: z.literal('tabs'), labels: z.array(DisplayLabel).min(1).max(DISPLAY_LIMITS.tabs).describe('One label per child, in order'), children: Children }),
  z.strictObject({ type: z.literal('heading'), text: DisplayLabel }),
  z.strictObject({ type: z.literal('text'), text: z.string().min(1).max(DISPLAY_LIMITS.textChars, `text is a caption of at most ${DISPLAY_LIMITS.textChars} characters; draw the rest as a flow, compare, tree, timeline, table or callout, or leave it in chat`), muted: z.boolean().optional() }),
  z.strictObject({
    type: z.literal('metric'),
    label: z.string().regex(VISIBLE_WORD, 'a metric label names what is measured in words').max(DISPLAY_LIMITS.metricLabelChars, `a metric label is a few plain words of at most ${DISPLAY_LIMITS.metricLabelChars} characters naming what is measured; put the source in a card title`),
    value: DisplayCell.describe('The number or short text shown large'),
    change: z.string().min(1).max(DISPLAY_LIMITS.changeChars).optional().describe('A short delta under the value, such as +12% wow'),
    tone: DisplayTone.optional().describe('Colors the change'),
  }),
  z.strictObject({ type: z.literal('badge'), text: DisplayLabel, tone: DisplayTone.optional() }),
  z.strictObject({ type: z.literal('progress'), label: DisplayLabel, value: z.number().finite().min(0), max: z.number().finite().positive().optional().describe('Defaults to 100') }),
  z.strictObject({
    type: z.literal('table'),
    columns: z.array(z.string().max(DISPLAY_LIMITS.labelChars)).min(1).max(DISPLAY_LIMITS.columns),
    rows: z.array(z.array(TableCell).max(DISPLAY_LIMITS.columns)).max(DISPLAY_LIMITS.rows).describe('One cell per column; numbers align right'),
  }),
  z.strictObject({ type: z.literal('bar-chart'), title: ChartTitle, bars: z.array(z.strictObject({ label: DisplayLabel, value: z.number().finite().min(0) })).min(1).max(DISPLAY_LIMITS.bars) }),
  z.strictObject({ type: z.literal('line-chart'), title: ChartTitle, points: z.array(LabeledValue).min(2).max(DISPLAY_LIMITS.points) }),
  z.strictObject({
    type: z.literal('compare'),
    labels: z.array(DisplayLabel).length(2),
    tones: z.array(DisplayTone).length(2).optional(),
    children: z.array(ElementId).length(2),
  }),
  z.strictObject({
    type: z.literal('code'),
    path: DisplayLabel.optional(),
    firstLine: z.number().int().min(1).optional(),
    code: z.string().min(1).max(DISPLAY_LIMITS.codeChars).describe(`At most ${DISPLAY_LIMITS.codeLines} lines`),
    marks: z.array(z.strictObject({ line: z.number().int().min(1), note: DisplayLabel })).max(DISPLAY_LIMITS.codeMarks).optional(),
  }),
  z.strictObject({ type: z.literal('diff'), patch: z.string().min(1).max(DISPLAY_LIMITS.diffChars).describe('git diff output for one file') }),
  z.strictObject({
    type: z.literal('tree'),
    nodes: z.array(z.strictObject({
      label: DisplayLabel,
      depth: z.number().int().min(0).max(DISPLAY_LIMITS.treeDepth).describe('0 for a root, at most one deeper than the node before'),
      note: DisplayLabel.optional(),
      detail: DisplayDetail.optional(),
      tone: DisplayTone.optional(),
    })).min(1).max(DISPLAY_LIMITS.treeNodes),
  }),
  z.strictObject({
    type: z.literal('timeline'),
    events: z.array(z.strictObject({ when: z.string().min(1).max(DISPLAY_LIMITS.whenChars), label: DisplayLabel, detail: DisplayDetail.optional(), tone: DisplayTone.optional() })).min(1).max(DISPLAY_LIMITS.timelineEvents),
  }),
  z.strictObject({
    type: z.literal('flow'),
    nodes: z.array(FlowNode).min(2).max(DISPLAY_LIMITS.flowNodes).describe(`At most ${DISPLAY_LIMITS.flowNodesPerRank} side by side`),
    edges: z.array(FlowEdge).min(1).max(DISPLAY_LIMITS.flowEdges).describe('No cycles'),
  }),
  z.strictObject({ type: z.literal('callout'), title: DisplayLabel, text: z.string().min(1).max(DISPLAY_LIMITS.textChars, `callout text is at most ${DISPLAY_LIMITS.textChars} characters`).optional(), tone: DisplayTone }),
  z.strictObject({ type: z.literal('qr'), text: z.string().min(1).max(DISPLAY_LIMITS.qrChars), label: DisplayLabel.optional() }),
] as const;

const DisplayChoiceOption = z.strictObject({
  label: DisplayLabel,
  detail: DisplayDetail.optional(),
  cost: z.string().min(1).max(DISPLAY_LIMITS.changeChars).optional(),
  recommended: z.boolean().optional(),
});

const DISPLAY_CHOICES_BASE_SHAPE = {
  type: z.literal('choices'),
  prompt: z.string().min(1).max(DISPLAY_LIMITS.choicePromptChars).optional().describe('Question shown over interactive choices; omit for a read-only list'),
  context: z.string().min(1).max(DISPLAY_LIMITS.choiceContextChars).optional().describe('Standalone background and trade-offs shown under prompt'),
  allowNote: z.boolean().optional().describe('Allow an optional free-text note with the answer'),
  allowMultiple: z.boolean().optional(),
  options: z.array(DisplayChoiceOption).min(2).max(DISPLAY_LIMITS.choices),
};

export const DisplayAnswerChoices = z.array(DisplayLabel).min(1).max(DISPLAY_LIMITS.choices);
export const DisplayAnswerNote = z.string().max(2000);
const DisplayChoiceAnswer = z.strictObject({
  choices: DisplayAnswerChoices,
  note: DisplayAnswerNote.optional(),
  answeredAt: z.number().finite(),
});

const DisplayChoicesRequest = z.strictObject(DISPLAY_CHOICES_BASE_SHAPE);
const DisplayChoices = z.strictObject({ ...DISPLAY_CHOICES_BASE_SHAPE, answer: DisplayChoiceAnswer.optional() });

const DISPLAY_IMAGE_MIMES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml'] as const;

const PicturePath = z.string().min(1).max(DISPLAY_LIMITS.pathChars).describe('A PNG, JPEG, WebP, GIF or SVG');
const DisplayImageRequest = z.strictObject({ type: z.literal('image'), path: PicturePath, alt: DisplayLabel });

const DisplayGalleryRequest = z.strictObject({
  type: z.literal('gallery'),
  pictures: z.array(z.strictObject({ path: PicturePath, caption: DisplayLabel })).min(1).max(DISPLAY_LIMITS.images),
});

const DisplayImage = z.strictObject({
  ...BoxMedia.pick({ asset: true, width: true, height: true }).shape,
  type: z.literal('image'),
  mime: z.enum(DISPLAY_IMAGE_MIMES),
  hasPreview: z.boolean(),
  alt: DisplayLabel,
});

const DisplayGallery = z.strictObject({ type: z.literal('gallery'), pictures: z.array(DisplayImage).min(1).max(DISPLAY_LIMITS.images) });

const PREVIEW_PORT_PROBLEM = 'port must be a whole number from 1 to 65535';
const PreviewPort = z.number({ error: PREVIEW_PORT_PROBLEM }).int({ error: PREVIEW_PORT_PROBLEM }).min(1, { error: PREVIEW_PORT_PROBLEM }).max(65535, { error: PREVIEW_PORT_PROBLEM });
const PageHeight = z.number().int().min(DISPLAY_LIMITS.pageHeightMin).max(DISPLAY_LIMITS.pageHeightMax);

const DisplayPageRequest = z.strictObject({
  type: z.literal('page'),
  path: z.string().min(1).max(DISPLAY_LIMITS.pathChars).optional().describe('An HTML file, with the files it names by relative path'),
  port: PreviewPort.optional().describe("Instead of path: the local port an app answers on; omit both to auto-detect this session's dev server"),
  height: PageHeight.optional().describe('Pixels; left out, a file fits its content'),
  alt: DisplayLabel,
});

const DisplayPage = z.strictObject({
  type: z.literal('page'),
  source: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('file'), asset: BoxMedia.shape.asset }),
    z.strictObject({ kind: z.literal('port'), port: PreviewPort, basePath: z.string().startsWith(`${FRAME_ROUTE}/`) }),
  ]),
  height: PageHeight.optional(),
  alt: DisplayLabel,
});

export const DisplayElement = z.discriminatedUnion('type', [...SHARED_ELEMENTS, DisplayChoices, DisplayKv, DisplayConfirm, DisplayChecklist, DisplayForm, DisplayComments, DisplayImage, DisplayGallery, DisplayPage]);
export type DisplayElement = z.infer<typeof DisplayElement>;

export const DisplayRequestElement = z.discriminatedUnion('type', [...SHARED_ELEMENTS, DisplayChoicesRequest, DisplayKv, DisplayConfirmRequest, DisplayChecklistRequest, DisplayFormRequest, DisplayCommentsRequest, DisplayImageRequest, DisplayGalleryRequest, DisplayPageRequest]);
export type DisplayRequestElement = z.infer<typeof DisplayRequestElement>;
export { DisplaySubmission };

type DisplayImageMime = typeof DISPLAY_IMAGE_MIMES[number];

export function isDisplayImageMime(mime: string): mime is DisplayImageMime {
  return (DISPLAY_IMAGE_MIMES as readonly string[]).includes(mime);
}

type AnyDisplayElement = DisplayElement | DisplayRequestElement;

function childIdsOf(element: AnyDisplayElement): readonly string[] {
  return 'children' in element ? element.children : [];
}

export function flowRanksOf(nodes: readonly { id: string }[], edges: readonly { from: string; to: string }[]): Map<string, number> | null {
  const incomingCountById = new Map(nodes.map((node) => [node.id, 0]));
  for (const edge of edges) incomingCountById.set(edge.to, (incomingCountById.get(edge.to) ?? 0) + 1);
  const rankById = new Map<string, number>();
  const ready = nodes.filter((node) => incomingCountById.get(node.id) === 0).map((node) => node.id);
  for (const nodeId of ready) rankById.set(nodeId, 0);
  for (let cursor = 0; cursor < ready.length; cursor += 1) {
    const nodeId = ready[cursor] as string;
    for (const edge of edges.filter((candidate) => candidate.from === nodeId)) {
      rankById.set(edge.to, Math.max(rankById.get(edge.to) ?? 0, (rankById.get(nodeId) ?? 0) + 1));
      const remainingIncoming = (incomingCountById.get(edge.to) ?? 0) - 1;
      incomingCountById.set(edge.to, remainingIncoming);
      if (remainingIncoming === 0) ready.push(edge.to);
    }
  }
  return ready.length === nodes.length ? rankById : null;
}

function flowProblems(elementId: string, element: Extract<DisplayElement, { type: 'flow' }>): string[] {
  const nodeIds = new Set(element.nodes.map((node) => node.id));
  if (nodeIds.size !== element.nodes.length) return [`flow ${elementId} repeats a node id`];
  const strayEdges = element.edges.filter((edge) => !nodeIds.has(edge.from) || !nodeIds.has(edge.to));
  if (strayEdges.length > 0) return strayEdges.map((edge) => `flow ${elementId} has an arrow ${edge.from} to ${edge.to} naming a node it does not have`);
  const rankById = flowRanksOf(element.nodes, element.edges);
  if (rankById === null) return [`flow ${elementId} has a cycle; a flow reads top to bottom, so draw a loop on the whiteboard`];
  const nodeCountByRank = new Map<number, number>();
  for (const rank of rankById.values()) nodeCountByRank.set(rank, (nodeCountByRank.get(rank) ?? 0) + 1);
  const widestRankCount = Math.max(...nodeCountByRank.values());
  if (widestRankCount > DISPLAY_LIMITS.flowNodesPerRank) return [`flow ${elementId} puts ${widestRankCount} boxes side by side; at most ${DISPLAY_LIMITS.flowNodesPerRank} fit, so group them or use a table`];
  return [];
}

const HUNK_HEADER = /^@@ -\d+(,\d+)? \+\d+(,\d+)? @@/;

function isUndrawableDiffLine(line: string, isInHunk: boolean): boolean {
  if (line.startsWith('@@')) return !HUNK_HEADER.test(line);
  return isInHunk && line !== '' && !/^[ +\-\\]/.test(line);
}

function diffProblems(elementId: string, patch: string): string[] {
  const files = parseUnifiedDiff(patch);
  if (files.length !== 1) return [`diff ${elementId} holds ${files.length} files; pass git diff output for one file, starting with its diff --git line`];
  if (files[0]?.path === UNKNOWN_DIFF_PATH) return [`diff ${elementId} names its file in a form the pane cannot read; run git -c core.quotePath=false diff --src-prefix=a/ --dst-prefix=b/`];
  const lines = patch.trimEnd().split(/\r?\n/);
  const firstHunkIndex = lines.findIndex((line) => HUNK_HEADER.test(line));
  if (firstHunkIndex === -1) return [`diff ${elementId} has no hunk; keep the @@ -1,4 +1,4 @@ line over its changed lines`];
  const undrawableIndex = lines.findIndex((line, index) => isUndrawableDiffLine(line, index > firstHunkIndex));
  if (undrawableIndex !== -1) return [`diff ${elementId} line ${undrawableIndex + 1} would not be drawn; start each hunk with a full @@ -1,4 +1,4 @@ line and each line in it with a space, + or -`];
  if (lines.length > DISPLAY_LIMITS.diffLines) return [`diff ${elementId} has ${lines.length} lines; show at most ${DISPLAY_LIMITS.diffLines}, the hunks that matter`];
  return [];
}

function pictureCountOf(element: AnyDisplayElement): number {
  if (element.type === 'gallery') return element.pictures.length;
  return element.type === 'image' ? 1 : 0;
}

function choicesProblems(elementId: string, element: Extract<AnyDisplayElement, { type: 'choices' }>): string[] {
  const problems: string[] = [];
  if (element.options.filter((option) => option.recommended).length > 1) problems.push(`choices ${elementId} recommends more than one option; mark one`);
  const labels = element.options.map((option) => option.label);
  if (new Set(labels).size !== labels.length) problems.push(`choices ${elementId} repeats an option label; give each option a unique label`);
  return problems;
}

function elementShapeProblems(elementId: string, element: AnyDisplayElement): string[] {
  if (element.type === 'flow') return flowProblems(elementId, element);
  if (element.type === 'diff') return diffProblems(elementId, element.patch);
  if (element.type === 'qr') return encodeQrCode(element.text) === null ? [`qr ${elementId} text is too long for a QR code; use at most ${DISPLAY_LIMITS.qrChars} bytes`] : [];
  if (element.type === 'choices') return choicesProblems(elementId, element);
  if (element.type === 'page' && !('source' in element) && element.path !== undefined && element.port !== undefined) return [`page ${elementId} cannot take both path and port`];
  if (element.type === 'code') {
    const lineCount = element.code.split('\n').length;
    if (lineCount > DISPLAY_LIMITS.codeLines) return [`code ${elementId} has ${lineCount} lines; show at most ${DISPLAY_LIMITS.codeLines}, the lines that matter`];
    const firstLine = element.firstLine ?? 1;
    const outsideMarks = (element.marks ?? []).filter((mark) => mark.line < firstLine || mark.line >= firstLine + lineCount);
    const markedLines = (element.marks ?? []).map((mark) => mark.line);
    const repeatedLines = markedLines.filter((line, index) => markedLines.indexOf(line) !== index);
    return [
      ...outsideMarks.map((mark) => `code ${elementId} marks line ${mark.line}, outside its lines ${firstLine} to ${firstLine + lineCount - 1}`),
      ...repeatedLines.map((line) => `code ${elementId} marks line ${line} twice; give each line one note`),
    ];
  }
  if (element.type === 'tree') {
    if (element.nodes[0]?.depth !== 0) return [`tree ${elementId} starts at depth ${element.nodes[0]?.depth}; its first node is a root at depth 0`];
    const jumpIndex = element.nodes.findIndex((node, index) => index > 0 && node.depth > (element.nodes[index - 1]?.depth ?? 0) + 1);
    return jumpIndex === -1 ? [] : [`tree ${elementId} node ${jumpIndex} jumps more than one level deeper than the node before it`];
  }
  return componentShapeProblems(elementId, element);
}

function sectionProblems(root: string, elements: Readonly<Record<string, AnyDisplayElement>>, parentById: ReadonlyMap<string, string>): string[] {
  const problems: string[] = [];
  const sectionIdByZone = new Map<DisplayZone, string>();
  for (const [elementId, element] of Object.entries(elements)) {
    if (element.type !== 'section') continue;
    const isUnderRootStack = parentById.get(elementId) === root && elements[root]?.type === 'stack';
    if (elementId === root) problems.push(`section ${elementId} is the root; put sections in a root stack`);
    if (elementId !== root && !isUnderRootStack) problems.push(`section ${elementId} must be a direct child of a root stack`);
    const earlierId = sectionIdByZone.get(element.zone);
    if (earlierId !== undefined) problems.push(`sections ${earlierId} and ${elementId} both have zone ${element.zone}; give each zone one section`);
    sectionIdByZone.set(element.zone, elementId);
  }
  return problems;
}

function withoutOperatorComments(element: AnyDisplayElement): AnyDisplayElement {
  return element.type === 'comments' && 'outcome' in element ? { ...element, outcome: undefined } : element;
}

function displayTreeProblems(root: string, elements: Readonly<Record<string, AnyDisplayElement>>): string[] {
  const elementIds = Object.keys(elements);
  if (elementIds.length > DISPLAY_LIMITS.elements) return [`a display holds at most ${DISPLAY_LIMITS.elements} elements, this one has ${elementIds.length}`];
  const imageCount = Object.values(elements).reduce((total, element) => total + pictureCountOf(element), 0);
  if (imageCount > DISPLAY_LIMITS.images) return [`a display holds at most ${DISPLAY_LIMITS.images} pictures, this one has ${imageCount}`];
  const pageCount = Object.values(elements).filter((element) => element.type === 'page').length;
  if (pageCount > DISPLAY_LIMITS.pages) return [`a display holds at most ${DISPLAY_LIMITS.pages} live pages, this one has ${pageCount}`];
  if (!Object.hasOwn(elements, root)) return [`root names ${root}, which is not in elements`];
  const agentElements = Object.fromEntries(Object.entries(elements).map(([elementId, element]) => [elementId, withoutOperatorComments(element)]));
  const viewBytes = new TextEncoder().encode(JSON.stringify(agentElements)).byteLength;
  if (viewBytes > DISPLAY_LIMITS.viewBytes) return [`a display's elements carry at most ${DISPLAY_LIMITS.viewBytes} bytes of JSON, these carry ${viewBytes}; show fewer or smaller tables`];
  const problems: string[] = [];
  const parentById = new Map<string, string>();
  for (const [elementId, element] of Object.entries(elements)) {
    if (element.type === 'tabs' && element.labels.length !== element.children.length) problems.push(`tabs ${elementId} has ${element.labels.length} labels for ${element.children.length} children`);
    if (element.type === 'table' && element.rows.some((row) => row.length > element.columns.length)) problems.push(`table ${elementId} has a row with more cells than its ${element.columns.length} columns`);
    problems.push(...elementShapeProblems(elementId, element));
    for (const childId of childIdsOf(element)) {
      if (!Object.hasOwn(elements, childId)) problems.push(`${elementId} names child ${childId}, which is not in elements`);
      if (childId === root) problems.push(`${elementId} names the root ${root} as a child`);
      const earlierParent = parentById.get(childId);
      if (earlierParent !== undefined) problems.push(`${childId} is a child of both ${earlierParent} and ${elementId}; give each element one parent`);
      parentById.set(childId, elementId);
    }
  }
  problems.push(...sectionProblems(root, elements, parentById));
  if (problems.length > 0) return problems;
  const depthById = new Map<string, number>([[root, 1]]);
  const pending = [root];
  for (let elementId = pending.pop(); elementId !== undefined; elementId = pending.pop()) {
    const depth = depthById.get(elementId) ?? 1;
    if (depth > DISPLAY_LIMITS.depth) return [`${elementId} sits ${depth} levels deep; a display nests at most ${DISPLAY_LIMITS.depth}`];
    for (const childId of childIdsOf(elements[elementId] as AnyDisplayElement)) {
      depthById.set(childId, depth + 1);
      pending.push(childId);
    }
  }
  const unreachableIds = elementIds.filter((elementId) => !depthById.has(elementId));
  if (unreachableIds.length > 0) return [`${unreachableIds.join(', ')} cannot be reached from root ${root}`];
  return [];
}

const ELEMENTS_DESCRIPTION = 'Every element by its id; containers name their children by id';
const DISPLAY_HEAD_SHAPE = {
  title: DisplayLabel.describe('The title over the display'),
  root: ElementId.describe('The id of the element the display starts from'),
};
const DISPLAY_REQUEST_TREE_SHAPE = { ...DISPLAY_HEAD_SHAPE, elements: z.record(ElementId, DisplayRequestElement).describe(ELEMENTS_DESCRIPTION) };
const DISPLAY_TREE_SHAPE = { ...DISPLAY_HEAD_SHAPE, elements: z.record(ElementId, DisplayElement).describe(ELEMENTS_DESCRIPTION) };

function refineTree(tree: { root: string; elements: Record<string, AnyDisplayElement> }, context: z.RefinementCtx): void {
  for (const problem of displayTreeProblems(tree.root, tree.elements)) context.addIssue({ code: 'custom', message: problem, path: ['elements'] });
}

export const DisplayStepsBack = z.number().int().nonnegative();
export const AgentDisplayRequest = z.discriminatedUnion('command', [
  z.strictObject({ command: z.literal('show'), ...DISPLAY_REQUEST_TREE_SHAPE }).superRefine(refineTree),
  z.strictObject({ command: z.literal('clear') }),
  z.strictObject({ command: z.literal('restore'), stepsBack: DisplayStepsBack.optional() }),
]);
export type AgentDisplayRequest = z.infer<typeof AgentDisplayRequest>;

export const AgentDisplayReply = z.strictObject({ ok: z.literal(true), note: z.string() });
export type AgentDisplayReply = z.infer<typeof AgentDisplayReply>;

export const SessionDisplay = z.strictObject({ ...DISPLAY_TREE_SHAPE, postedAt: z.number().finite() }).superRefine(refineTree);
export type SessionDisplay = z.infer<typeof SessionDisplay>;

const KeptViewCount = z.number().int().nonnegative();
export const SessionDisplayState = z.strictObject({ display: SessionDisplay.nullable(), closedAt: z.number().finite().nullable(), olderCount: KeptViewCount, newerCount: KeptViewCount });
export type SessionDisplayState = z.infer<typeof SessionDisplayState>;

export const DisplayViewMove = z.enum(['last', 'older', 'newer', 'newest']);
export type DisplayViewMove = z.infer<typeof DisplayViewMove>;

export const SessionDisplaysBySession = z.record(z.string(), SessionDisplayState);

export const DISPLAY_FIELD_SCHEMAS = Object.freeze(DISPLAY_REQUEST_TREE_SHAPE);

export const DISPLAY_PICKER_MODE_MESSAGE = 'glimmervoid-display-picker-mode';
export const DISPLAY_PICKER_PICKED_MESSAGE = 'glimmervoid-display-picker-picked';
export const DISPLAY_PICKER_CANCEL_MESSAGE = 'glimmervoid-display-picker-cancel';
export const DISPLAY_PICKER_ARMED_MESSAGE = 'glimmervoid-display-picker-armed';

export const DISPLAY_PICKER_LIMITS = Object.freeze({
  selectorChars: 300,
  tagChars: 32,
  textSnippetChars: 120,
  noteChars: 2000,
});

export const DISPLAY_PICKER_TAG_PATTERN = new RegExp(`^[a-z][a-z0-9-]{0,${DISPLAY_PICKER_LIMITS.tagChars - 1}}$`);
const NO_CONTROL_CHARS = /^[^\u0000-\u001f\u007f-\u009f]+$/;
const NO_NON_NEWLINE_CONTROL_CHARS = /^[^\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]*$/;

export const DisplayPickerTag = z.string().regex(DISPLAY_PICKER_TAG_PATTERN);
export const DisplayPickerSelector = z.string().trim().min(1).max(DISPLAY_PICKER_LIMITS.selectorChars).regex(NO_CONTROL_CHARS);
export const DisplayPickerTextSnippet = z.string().max(DISPLAY_PICKER_LIMITS.textSnippetChars).regex(NO_NON_NEWLINE_CONTROL_CHARS);
export const DisplayPickerNote = z.string().max(DISPLAY_PICKER_LIMITS.noteChars);

export const DisplayReplyKind = z.enum(['choice', 'compare', 'neither']);
export type DisplayReplyKind = z.infer<typeof DisplayReplyKind>;
export const DisplayReplyIndex = z.number().int().min(1).max(DISPLAY_LIMITS.choices);

export const DisplayPickerPickedMessage = z.strictObject({
  type: z.literal(DISPLAY_PICKER_PICKED_MESSAGE),
  selector: DisplayPickerSelector,
  tag: DisplayPickerTag,
  textSnippet: DisplayPickerTextSnippet.optional(),
});

export const DisplayPickerCancelMessage = z.strictObject({
  type: z.literal(DISPLAY_PICKER_CANCEL_MESSAGE),
});

export const DisplayPickerArmedMessage = z.strictObject({
  type: z.literal(DISPLAY_PICKER_ARMED_MESSAGE),
});

export function isStructuredChoicesElement(element: DisplayElement): boolean {
  if (element.type !== 'choices') return false;
  return element.prompt !== undefined || element.allowNote === true || element.allowMultiple === true || element.answer !== undefined;
}

export function displayHasPickablePage(display: SessionDisplay | null): boolean {
  if (display === null) return false;
  return Object.values(display.elements).some((element) => element.type === 'page');
}
