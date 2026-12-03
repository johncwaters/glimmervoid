import { z } from 'zod';
import { DEVICE_FITS } from '../whiteboard-devices.ts';
import { BOX_SHAPES } from '../whiteboard-shapes.ts';
import { BLOCK_RASTER_PX } from '../whiteboard-constants.ts';
import { BOX_CHANGES, BOX_ROLES, BoxMedia, DeviceName, DialValue, Element, IconName, LINE_STYLES, NOTE_TONES, STEP_STATUSES, STROKE_TONES, TEXT_SIZES, Wire } from './whiteboard.ts';

export const TILE_LODS = ['full', 'titles', 'blocks'] as const;
export { BLOCK_RASTER_PX };

const LayoutPoint = z.object({ x: z.number(), y: z.number() });
const rectShape = { x: z.number(), y: z.number(), width: z.number(), height: z.number() };
export const LayoutRect = z.object(rectShape);

export const LineLink = z.object({ start: z.number().int().min(0), end: z.number().int().min(0), url: z.string() });

export const LaidOutLine = z.object({
  text: z.string(),
  muted: z.boolean(),
  style: z.enum(LINE_STYLES),
  marker: z.string().nullable(),
  indentChars: z.number(),
  isFirstRow: z.boolean(),
  links: z.array(LineLink),
});

export const LaidOutMedia = z.object({
  ...rectShape,
  kind: BoxMedia.shape.kind,
  asset: z.string(),
  mime: BoxMedia.shape.mime,
  hasPreview: z.boolean(),
  alt: z.string(),
  fit: z.enum(DEVICE_FITS),
  dialValues: z.record(z.string(), DialValue),
});

export const LaidOutDevice = z.object({ ...rectShape, name: DeviceName, scale: z.number(), screen: LayoutRect });

export const LaidOutBox = z.object({
  ...rectShape,
  kind: z.literal('box'),
  id: z.string(),
  titleLines: z.array(z.string()),
  icon: IconName.nullable(),
  bodyLines: z.array(LaidOutLine),
  change: z.enum(BOX_CHANGES),
  wasLines: z.array(z.string()),
  shape: z.enum(BOX_SHAPES),
  tone: z.enum(NOTE_TONES).nullable().default(null),
  textSize: z.enum(TEXT_SIZES).default('M'),
  hasTitleGradient: z.boolean().default(false),
  isFullBleed: z.boolean().default(false),
  isAutoplay: z.boolean().default(false),
  isSessionFed: z.boolean().default(false),
  angle: z.number().default(0),
  isBorderless: z.boolean().default(false),
  headerHeight: z.number(),
  media: LaidOutMedia.nullable(),
  device: LaidOutDevice.nullable(),
  step: z.object({ label: z.string(), status: z.enum(STEP_STATUSES) }).nullable(),
});

export const LaidOutFrame = z.object({ ...rectShape, kind: z.literal('frame'), id: z.string(), title: z.string(), stackedBoxCount: z.number().int().nullable().default(null), titleObstacle: LayoutRect });

export const LaidOutWire = z.object({
  kind: z.literal('wire'),
  id: z.string(),
  path: z.string(),
  start: LayoutPoint,
  end: LayoutPoint,
  label: z.string().nullable(),
  labelAt: LayoutPoint,
  isDashed: z.boolean(),
  isFlowing: z.boolean().default(false),
  isBold: z.boolean().default(false),
  tone: Wire.shape.tone.unwrap(),
  hasArrowhead: z.boolean(),
  hasStartArrowhead: z.boolean().default(false),
  route: Wire.shape.route.unwrap().default('elbow'),
  bends: z.array(LayoutPoint).default([]),
  joinAt: LayoutPoint.nullable(),
});

export const LaidOutStroke = z.object({ ...rectShape, kind: z.literal('stroke'), id: z.string(), points: z.array(z.number()), strokeWidth: z.number(), tone: z.enum(STROKE_TONES) });
export const LaidOutElement = z.discriminatedUnion('kind', [LaidOutBox, LaidOutFrame, LaidOutWire, LaidOutStroke]);

export const PlacedBox = LaidOutBox.omit({ titleLines: true, bodyLines: true, wasLines: true });
export const PlacedElement = z.discriminatedUnion('kind', [PlacedBox, LaidOutFrame, LaidOutWire, LaidOutStroke]);

const LegendSwatch = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('wire'), tone: Wire.shape.tone.unwrap(), isDashed: z.boolean() }),
  z.object({ kind: z.literal('change'), change: z.enum(['added', 'removed', 'relabeled']) }),
  z.object({ kind: z.literal('status'), status: z.enum(STEP_STATUSES) }),
  z.object({ kind: z.literal('role'), role: z.enum(BOX_ROLES), icon: IconName, tone: z.enum(NOTE_TONES).nullable() }),
]);

export const LegendRow = z.object({ label: z.string(), x: z.number(), y: z.number(), swatch: LegendSwatch });
export const PlanColumn = z.object({ x: z.number(), bottom: z.number(), boxCount: z.number().int().positive() });
export const PlanBand = z.object({ titleAt: LayoutPoint, columns: z.array(PlanColumn) });

const BACKDROP_MEDIA_KINDS = ['page', 'video', 'image'] as const;
type BackdropMediaKind = (typeof BACKDROP_MEDIA_KINDS)[number];

export function isBackdropMedia<Media extends { kind: string }>(media: Media | null): media is Media & { kind: BackdropMediaKind } {
  return media !== null && BACKDROP_MEDIA_KINDS.some((kind) => kind === media.kind);
}

export const BoardBackdrop = z.object({
  kind: z.enum(BACKDROP_MEDIA_KINDS),
  asset: z.string(),
  mime: BoxMedia.shape.mime,
  dialValues: z.record(z.string(), DialValue),
  isSessionFed: z.boolean().default(false),
});

export const BoardChrome = z.object({
  legend: z.array(LegendRow),
  caption: z.object({ text: z.string(), x: z.number(), y: z.number() }).nullable(),
  plan: PlanBand.nullable(),
  pinnedOffsetY: z.number(),
  bounds: LayoutRect,
});

export const TileKey = z.object({ chunkX: z.number().int(), chunkY: z.number().int(), lod: z.enum(TILE_LODS), level: z.number().int().min(0).max(30) });

export const PaintedElement = z.object({ paintOrder: z.number().int().min(0), element: LaidOutElement, record: Element.optional() });
export const PlacedPaint = z.object({ paintOrder: z.number().int().min(0), element: PlacedElement });

const RouteSide = z.enum(['left', 'right', 'top', 'bottom']);
export const LayoutWarning = z.strictObject({ text: z.string(), elementIds: z.array(z.string()), kind: z.enum(['plain', 'pair', 'crowded-side']), mirrorText: z.string().nullable() });
export const RememberedRoute = z.object({ wireKey: z.string(), exitSide: RouteSide, entrySide: RouteSide, start: LayoutPoint, end: LayoutPoint, points: z.array(LayoutPoint), isRouted: z.boolean() });

export const Tile = z.object({
  key: TileKey,
  elements: z.array(PaintedElement),
  raster: z.string().max(Math.ceil((BLOCK_RASTER_PX * BLOCK_RASTER_PX * 4) / 3) * 4 + 4).nullable(),
});

export const TileDiff = z.object({
  changed: z.array(PaintedElement),
  removedIds: z.array(z.string()),
  rasters: z.array(Tile),
  chrome: BoardChrome.nullable(),
});

export type LineLink = z.infer<typeof LineLink>;
export type LaidOutLine = z.infer<typeof LaidOutLine>;
export type LaidOutMedia = z.infer<typeof LaidOutMedia>;
export type LaidOutDevice = z.infer<typeof LaidOutDevice>;
export type LaidOutBox = z.infer<typeof LaidOutBox>;
export type LaidOutFrame = z.infer<typeof LaidOutFrame>;
export type LaidOutWire = z.infer<typeof LaidOutWire>;
export type LaidOutStroke = z.infer<typeof LaidOutStroke>;
export type LaidOutElement = z.infer<typeof LaidOutElement>;
export type PlacedBox = z.infer<typeof PlacedBox>;
export type PlacedElement = z.infer<typeof PlacedElement>;
export type PlacedPaint = z.infer<typeof PlacedPaint>;
export type RememberedRoute = z.infer<typeof RememberedRoute>;
export type LayoutWarning = z.infer<typeof LayoutWarning>;
export type LegendRow = z.infer<typeof LegendRow>;
export type PlanBand = z.infer<typeof PlanBand>;
export type PlanColumn = z.infer<typeof PlanColumn>;
export type BoardChrome = z.infer<typeof BoardChrome>;
export type BoardBackdrop = z.infer<typeof BoardBackdrop>;
export type TileKey = z.infer<typeof TileKey>;
export type TileLod = TileKey['lod'];
export type PaintedElement = z.infer<typeof PaintedElement>;
export type Tile = z.infer<typeof Tile>;
export type TileDiff = z.infer<typeof TileDiff>;
export type LaidOutStep = NonNullable<LaidOutBox['step']>;
