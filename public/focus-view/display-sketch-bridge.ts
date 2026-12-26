import { uploadFileToSession } from '../session-upload.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import type { DisplaySketchEvent, DisplaySketchState, SketchPoint, SketchStroke } from './display-sketch-core.ts';
import {
  INITIAL_SKETCH_STATE,
  SKETCH_FALLBACK_BG,
  SKETCH_FALLBACK_INK,
  canvasPointFromClient,
  opaqueSketchColor,
  reduceSketchState,
} from './display-sketch-core.ts';

export interface DisplaySketchBridge {
  state: () => DisplaySketchState;
  toggle: () => void;
  close: () => void;
  reset: () => void;
  addStroke: (stroke: SketchStroke) => void;
  undo: () => void;
  clear: () => void;
  send: (canvas: HTMLCanvasElement) => void;
}

function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob((blob) => resolve(blob), 'image/png'));
}

export function createDisplaySketchBridge(readSessionId: () => string | null): DisplaySketchBridge {
  const sketchState = createSyncedSignal<DisplaySketchState>(INITIAL_SKETCH_STATE);
  let uploadGeneration = 0;

  const dispatch = (event: DisplaySketchEvent): void => {
    const previous = sketchState.peek();
    const next = reduceSketchState(previous, event);
    if (next === previous) return;
    if (event.type === 'reset' || event.type === 'close') uploadGeneration += 1;
    sketchState.update(next);
  };

  const uploadSketch = async (canvas: HTMLCanvasElement, sessionId: string, generation: number): Promise<void> => {
    try {
      const blob = await canvasToPngBlob(canvas);
      if (generation !== uploadGeneration) return;
      if (blob === null) {
        dispatch({ type: 'failed', error: 'Could not export the sketch as PNG.' });
        return;
      }
      const file = new File([blob], 'display-sketch.png', { type: 'image/png' });
      const didUpload = await uploadFileToSession(sessionId, file);
      if (generation !== uploadGeneration) return;
      dispatch(didUpload ? { type: 'uploaded' } : { type: 'failed', error: 'Could not upload the sketch to this session.' });
    } catch {
      if (generation === uploadGeneration) dispatch({ type: 'failed', error: 'Could not upload the sketch to this session.' });
    }
  };

  const send = (canvas: HTMLCanvasElement): void => {
    const sessionId = readSessionId();
    const current = sketchState.peek();
    if (sessionId === null || current.phase !== 'open' || current.strokes.length === 0) return;
    const generation = ++uploadGeneration;
    dispatch({ type: 'submit' });
    uploadSketch(canvas, sessionId, generation).catch(() => {
      if (generation === uploadGeneration) dispatch({ type: 'failed', error: 'Could not upload the sketch to this session.' });
    });
  };

  return {
    state: sketchState.read,
    toggle: () => dispatch({ type: 'toggle' }),
    close: () => dispatch({ type: 'close' }),
    reset: () => dispatch({ type: 'reset' }),
    addStroke: (stroke) => dispatch({ type: 'add-stroke', stroke }),
    undo: () => dispatch({ type: 'undo' }),
    clear: () => dispatch({ type: 'clear' }),
    send,
  };
}

function drawStroke(context: CanvasRenderingContext2D, stroke: SketchStroke): void {
  const firstPoint = stroke[0];
  if (firstPoint === undefined) return;
  context.beginPath();
  context.moveTo(firstPoint.x, firstPoint.y);
  if (stroke.length === 1) {
    context.lineTo(firstPoint.x + 0.1, firstPoint.y + 0.1);
  }
  for (let i = 1; i < stroke.length; i += 1) {
    const point = stroke[i];
    if (point !== undefined) context.lineTo(point.x, point.y);
  }
  context.stroke();
}

export function repaintSketchCanvas(canvas: HTMLCanvasElement, strokes: readonly SketchStroke[], activeStroke: SketchStroke | null): void {
  const context = canvas.getContext('2d');
  if (context === null) return;
  const computed = getComputedStyle(canvas);
  context.clearRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = opaqueSketchColor(computed.backgroundColor, SKETCH_FALLBACK_BG);
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.strokeStyle = opaqueSketchColor(computed.color, SKETCH_FALLBACK_INK);
  context.lineWidth = 2.5;
  context.lineCap = 'round';
  context.lineJoin = 'round';
  for (const stroke of strokes) drawStroke(context, stroke);
  if (activeStroke !== null) drawStroke(context, activeStroke);
}

export function bindSketchCanvas(canvas: HTMLCanvasElement, bridge: DisplaySketchBridge): { detach: () => void; readActive: () => SketchStroke | null } {
  let activePoints: SketchPoint[] | null = null;
  let activePointerId: number | null = null;
  repaintSketchCanvas(canvas, bridge.state().strokes, null);

  const onPointerDown = (event: PointerEvent): void => {
    if (bridge.state().phase !== 'open' || event.button !== 0 || activePointerId !== null) return;
    activePointerId = event.pointerId;
    canvas.setPointerCapture(event.pointerId);
    activePoints = [canvasPointFromClient(canvas.getBoundingClientRect(), event.clientX, event.clientY)];
    repaintSketchCanvas(canvas, bridge.state().strokes, activePoints);
  };

  const onPointerMove = (event: PointerEvent): void => {
    if (activePoints === null || event.pointerId !== activePointerId) return;
    activePoints.push(canvasPointFromClient(canvas.getBoundingClientRect(), event.clientX, event.clientY));
    repaintSketchCanvas(canvas, bridge.state().strokes, activePoints);
  };

  const finishStroke = (event: PointerEvent): void => {
    if (activePoints === null || event.pointerId !== activePointerId) return;
    const completed = activePoints;
    activePoints = null;
    activePointerId = null;
    bridge.addStroke(completed);
  };

  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerup', finishStroke);
  canvas.addEventListener('pointercancel', finishStroke);
  return {
    readActive: () => activePoints,
    detach: () => {
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerup', finishStroke);
      canvas.removeEventListener('pointercancel', finishStroke);
    },
  };
}
