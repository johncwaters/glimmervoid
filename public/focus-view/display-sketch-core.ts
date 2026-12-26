export const SKETCH_CANVAS_WIDTH = 640;
export const SKETCH_CANVAS_HEIGHT = 280;
export const SKETCH_FALLBACK_BG = '#15131b';
export const SKETCH_FALLBACK_INK = '#f0edf7';

const TRANSPARENT_COLOR_PATTERN = /^(?:transparent|rgba?\([^)]*,\s*0(?:\.0+)?\))$/i;

export function opaqueSketchColor(color: string, fallback: string): string {
  const trimmed = color.trim();
  if (trimmed === '' || TRANSPARENT_COLOR_PATTERN.test(trimmed)) return fallback;
  return trimmed;
}

export interface SketchPoint {
  x: number;
  y: number;
}

export type SketchStroke = readonly SketchPoint[];

type SketchPhase = 'closed' | 'open' | 'uploading';

export interface DisplaySketchState {
  phase: SketchPhase;
  strokes: readonly SketchStroke[];
  error: string;
}

export const INITIAL_SKETCH_STATE: DisplaySketchState = Object.freeze({
  phase: 'closed',
  strokes: [],
  error: '',
});

export type DisplaySketchEvent =
  | { type: 'toggle' }
  | { type: 'close' }
  | { type: 'reset' }
  | { type: 'add-stroke'; stroke: SketchStroke }
  | { type: 'undo' }
  | { type: 'clear' }
  | { type: 'submit' }
  | { type: 'uploaded' }
  | { type: 'failed'; error: string };

function toggleSketchState(state: DisplaySketchState): DisplaySketchState {
  if (state.phase === 'uploading') return state;
  if (state.phase === 'open') return INITIAL_SKETCH_STATE;
  return { phase: 'open', strokes: [], error: '' };
}

function addStrokeState(state: DisplaySketchState, stroke: SketchStroke): DisplaySketchState {
  if (state.phase !== 'open' || stroke.length === 0) return state;
  return { ...state, strokes: [...state.strokes, stroke], error: '' };
}

function undoSketchState(state: DisplaySketchState): DisplaySketchState {
  if (state.phase !== 'open' || state.strokes.length === 0) return state;
  return { ...state, strokes: state.strokes.slice(0, -1), error: '' };
}

function submitSketchState(state: DisplaySketchState): DisplaySketchState {
  if (state.phase !== 'open' || state.strokes.length === 0) return state;
  return { ...state, phase: 'uploading', error: '' };
}

export function reduceSketchState(state: DisplaySketchState, event: DisplaySketchEvent): DisplaySketchState {
  switch (event.type) {
    case 'toggle':
      return toggleSketchState(state);
    case 'close':
    case 'reset':
    case 'uploaded':
      return INITIAL_SKETCH_STATE;
    case 'add-stroke':
      return addStrokeState(state, event.stroke);
    case 'undo':
      return undoSketchState(state);
    case 'clear':
      return state.phase === 'open' ? { ...state, strokes: [], error: '' } : state;
    case 'submit':
      return submitSketchState(state);
    case 'failed':
      return state.phase === 'uploading' ? { ...state, phase: 'open', error: event.error } : state;
  }
}

export function canvasPointFromClient(
  rect: { left: number; top: number; width: number; height: number },
  clientX: number,
  clientY: number,
): SketchPoint {
  const safeWidth = Math.max(rect.width, 1);
  const safeHeight = Math.max(rect.height, 1);
  const canvasX = Math.max(0, Math.min(SKETCH_CANVAS_WIDTH, ((clientX - rect.left) / safeWidth) * SKETCH_CANVAS_WIDTH));
  const canvasY = Math.max(0, Math.min(SKETCH_CANVAS_HEIGHT, ((clientY - rect.top) / safeHeight) * SKETCH_CANVAS_HEIGHT));
  return { x: Math.round(canvasX * 10) / 10, y: Math.round(canvasY * 10) / 10 };
}
