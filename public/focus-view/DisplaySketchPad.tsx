import type { JSX } from '@solidjs/web';
import { Show, createEffect, onCleanup } from 'solid-js';
import { ErrorLine } from '../ui/ActionStatusLine.tsx';
import { Button } from '../ui/Button.tsx';
import type { DisplaySketchBridge } from './display-sketch-bridge.ts';
import { createSketchPointerHandlers, repaintSketchCanvas } from './display-sketch-bridge.ts';
import { SKETCH_CANVAS_HEIGHT, SKETCH_CANVAS_WIDTH } from './display-sketch-core.ts';

interface SketchCanvasProps {
  bridge: DisplaySketchBridge;
  onCanvasReady: (canvas: HTMLCanvasElement | null) => void;
}

function SketchCanvas(props: SketchCanvasProps): JSX.Element {
  let canvasElement: HTMLCanvasElement | null = null;
  const pointer = createSketchPointerHandlers(() => canvasElement, props.bridge);

  onCleanup(() => {
    canvasElement = null;
    props.onCanvasReady(null);
  });

  const attachCanvas = (canvas: HTMLCanvasElement): void => {
    canvasElement = canvas;
    props.onCanvasReady(canvas);
    repaintSketchCanvas(canvas, props.bridge.state().strokes, pointer.readActive());
  };

  createEffect(
    () => props.bridge.state().strokes,
    (strokes) => {
      if (canvasElement !== null) repaintSketchCanvas(canvasElement, strokes, pointer.readActive());
    },
  );

  return (
    <canvas
      class="display-sketch-canvas"
      width={SKETCH_CANVAS_WIDTH}
      height={SKETCH_CANVAS_HEIGHT}
      aria-label="Freehand layout sketch canvas"
      ref={attachCanvas}
      onPointerDown={pointer.onPointerDown}
      onPointerMove={pointer.onPointerMove}
      onPointerUp={pointer.onPointerUp}
      onPointerCancel={pointer.onPointerCancel}
    />
  );
}

interface DisplaySketchPadProps {
  bridge: DisplaySketchBridge;
  resetKey: string;
}

export function DisplaySketchPad(props: DisplaySketchPadProps): JSX.Element {
  let canvasRef: HTMLCanvasElement | null = null;
  createEffect(() => props.resetKey, () => props.bridge.reset(), { defer: true });
  onCleanup(() => props.bridge.reset());

  const isUploading = () => props.bridge.state().phase === 'uploading';
  const hasStrokes = () => props.bridge.state().strokes.length > 0;

  return (
    <Show when={props.bridge.state().phase !== 'closed'}>
      <section class="display-picker-bar display-sketch-pad" aria-label="Layout sketch pad">
        <div class="display-picker-head">
          <p class="display-picker-hint">Draw a rough layout. Send attaches the PNG to this session.</p>
          <Button variant="quiet" size="small" label="Close" action="close-display-sketch" disabled={isUploading()} onClick={() => props.bridge.close()} />
        </div>
        <SketchCanvas bridge={props.bridge} onCanvasReady={(canvas) => { canvasRef = canvas; }} />
        <div class="display-picker-controls">
          <div class="display-sketch-tools">
            <Button variant="quiet" size="small" label="Undo" action="undo-display-sketch" disabled={!hasStrokes() || isUploading()} onClick={() => props.bridge.undo()} />
            <Button variant="quiet" size="small" label="Clear" action="clear-display-sketch" disabled={!hasStrokes() || isUploading()} onClick={() => props.bridge.clear()} />
          </div>
          <div class="display-picker-actions">
            <Button variant="primary" size="small" label="Send sketch" action="send-display-sketch" disabled={!hasStrokes() || isUploading()} onClick={() => { if (canvasRef !== null) props.bridge.send(canvasRef); }} />
          </div>
        </div>
        <p class="display-picker-status" hidden={!isUploading()}>Uploading sketch</p>
        <ErrorLine text={props.bridge.state().error} />
      </section>
    </Show>
  );
}
