import { z } from 'zod';
import { Board, BOARD_DOC_CAP_BYTES, BoardHead, BoardReview, BoardSummary, BoxMedia, Element, OperatorOp, RestoreRun, WHITEBOARD_LIMITS } from '../whiteboard.ts';
import { BoardBackdrop, BoardChrome, LayoutRect, Tile, TileDiff, TILE_LODS } from '../whiteboard-tiles.ts';
import { requestId, loose, looseCollection, looseMutatingReply, optionalError } from './control-fields.ts';

export const ElementChange = z.union([
  z.tuple([z.literal('put'), Element]),
  z.tuple([z.literal('patch'), z.record(z.string(), z.unknown())]),
  z.tuple([z.literal('remove')]),
]);

export const BoardDiff = z.object({
  fields: z.object({
    title: Board.shape.title.optional(),
    caption: Board.shape.caption.optional(),
    legend: Board.shape.legend.unwrap().optional(),
    codeSessionId: Board.shape.codeSessionId.unwrap().optional(),
    link: Board.shape.link.unwrap().optional(),
  }).strict(),
  elements: z.record(z.string(), ElementChange),
}).strict();

export const DiffBefore = z.object({ fields: BoardDiff.shape.fields, elements: z.record(z.string(), Element.nullable()) }).strict();

export const WhiteboardPatch = z.object({
  boardId: z.string(),
  fromVersion: z.number().int(),
  toVersion: z.number().int(),
  author: z.object({ id: z.string(), name: z.string() }),
  updatedAt: z.number(),
  diff: BoardDiff,
  before: DiffBefore,
  places: z.array(RestoreRun),
});

export const SlideChain = z.object({
  boxes: z.array(z.object({ id: z.string(), rect: LayoutRect })),
  wires: z.array(z.object({ from: z.string(), to: z.string() })),
});

export const LocatedBoxes = z.array(z.object({ id: z.string(), rect: LayoutRect }));

export const AGENT_CHANGE_BOXES_MAX = 50;

export const AgentChange = z.object({
  author: z.object({ id: z.string(), name: z.string() }),
  boxes: z.array(z.object({ id: z.string(), title: z.string(), rect: LayoutRect })).min(1).max(AGENT_CHANGE_BOXES_MAX),
}).strict();

export type ElementChange = z.infer<typeof ElementChange>;
export type BoardDiff = z.infer<typeof BoardDiff>;
export type DiffBefore = z.infer<typeof DiffBefore>;
export type WhiteboardPatch = z.infer<typeof WhiteboardPatch>;
export type AgentChange = z.infer<typeof AgentChange>;
export type SlideChain = z.infer<typeof SlideChain>;
export type LocatedBoxes = z.infer<typeof LocatedBoxes>;

export const whiteboardClientVariants = [
  loose('whiteboard-create', { title: Board.shape.title, project: Board.shape.project.optional(), requestId }),
  loose('whiteboard-op', { boardId: Board.shape.id, ops: z.array(OperatorOp).min(1).max(WHITEBOARD_LIMITS.opsPerPut + 1), expected: DiffBefore.optional(), requestId }),
  loose('whiteboard-delete', { boardId: Board.shape.id, requestId }),
  loose('whiteboard-get', { boardId: Board.shape.id, requestId }),
  loose('whiteboard-review', { boardId: Board.shape.id, requestId }),
  loose('whiteboard-slides', { boardId: Board.shape.id, requestId }),
  loose('whiteboard-locate', { boardId: Board.shape.id, boxIds: z.array(z.string().min(1)).min(1).max(AGENT_CHANGE_BOXES_MAX), requestId }),
  loose('whiteboard-connect', { boardId: Board.shape.id, sessionId: z.string().min(1), requestId }),
  loose('whiteboard-disconnect', { boardId: Board.shape.id, sessionId: z.string().min(1), requestId }),
  loose('whiteboard-detach', { boardId: Board.shape.id, sessionId: z.string().min(1), requestId }),
  loose('whiteboard-linked-doc-save', { boardId: Board.shape.id, boxId: z.string().min(1), text: z.string().max(BOARD_DOC_CAP_BYTES), baseAsset: BoxMedia.shape.asset, requestId }),
  loose('whiteboard-view', { boardId: Board.shape.id, view: LayoutRect, lod: z.enum(TILE_LODS), scale: z.number().positive().nullable().default(null), knownVersion: z.number().int().nullable(), requestId }),
] as const;

const whiteboardResultShape = {
  requestId,
  ok: z.boolean(),
  error: optionalError,
  board: Board.optional(),
  summary: BoardSummary.optional(),
  review: BoardReview.optional(),
  slides: SlideChain.optional(),
  located: LocatedBoxes.optional(),
  patch: WhiteboardPatch.optional(),
  isConflict: z.boolean().optional(),
  savedMedia: BoxMedia.optional(),
  warnings: z.array(z.string()).optional(),
};

export const whiteboardServerVariants = [
  looseCollection('whiteboards-snapshot', { boards: z.array(BoardSummary), projectBoardIds: z.array(z.string()) }),
  looseCollection('whiteboard-removed', { boardId: z.string() }),
  looseCollection('whiteboard-tiles', { boardId: z.string(), version: z.number().int(), head: BoardHead, elementCount: z.number().int().nonnegative(), backdrop: BoardBackdrop.nullable().default(null), chrome: BoardChrome.nullable(), elementsInView: z.number().int().nonnegative().nullable().default(null), latestAgentChange: z.object({ at: z.number().finite(), change: AgentChange }).nullable().default(null), tiles: z.array(Tile) }),
  looseCollection('whiteboard-tile-diff', { boardId: z.string(), fromVersion: z.number().int(), toVersion: z.number().int(), head: BoardHead, elementCount: z.number().int().nonnegative(), backdrop: BoardBackdrop.nullable().default(null), diff: TileDiff }),
  looseCollection('whiteboard-agent-change', { boardId: z.string(), version: z.number().int(), at: z.number().finite(), change: AgentChange }),
  loose('whiteboard-read-result', whiteboardResultShape),
  looseMutatingReply('whiteboard-result', whiteboardResultShape),
] as const;
