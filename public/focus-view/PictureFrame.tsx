import type { JSX } from '@solidjs/web';
import { createSignal, onCleanup, untrack } from 'solid-js';
import type { DisplayElement } from '#shared/contracts/session-displays.ts';
import { boardMediaDrawnFilename, boardMediaOriginalFilename } from '#shared/contracts/whiteboard.ts';
import { onConnectionReturn } from '../connection-supervisor.ts';
import { nextReconnectDelayMs } from '../reconnect-backoff.ts';
import { HOME_SERVER } from '../server-url.ts';
import type { ServerKey } from '../server-url.ts';
import { transferOverSocket } from '../transfer-socket.ts';
import { mediaDrawnUrlOf, mediaOriginalUrlOf } from '../whiteboard/board-media-url.ts';
import { drawnPictureSizeOf } from './display-pane-core.ts';

type PicturePhase = 'loading' | 'failed' | 'shown';

const PICTURE_STATUS_TEXT: Readonly<Record<PicturePhase, string>> = { loading: 'Loading picture.', failed: 'Not loaded. Trying again.', shown: '' };

const PICTURE_REQUEST_HEAD_START_MS = 1000;
const PICTURE_SILENCE_LIMIT_MS = 5000;

export function PictureFrame(props: { element: Extract<DisplayElement, { type: 'image' }>; server: ServerKey; maxHeight: number }): JSX.Element {
  const [phase, setPhase] = createSignal<PicturePhase>('loading');
  const [transferredUrl, setTransferredUrl] = createSignal<string | null>(null);
  let runningTransfer = new AbortController();
  let failuresInARow = 0;
  let transferTimer: number | null = null;
  const media = () => ({ ...props.element, kind: 'image' as const });
  const drawnFilename = () => boardMediaDrawnFilename(media()) ?? boardMediaOriginalFilename(media());
  const drawnUrl = () => mediaDrawnUrlOf(media(), props.server) ?? mediaOriginalUrlOf(media(), props.server);
  const releaseTransferredUrl = (): void => {
    const url = untrack(transferredUrl);
    if (url !== null) URL.revokeObjectURL(url);
  };
  const stopTransfer = (): void => {
    if (transferTimer !== null) window.clearTimeout(transferTimer);
    transferTimer = null;
    runningTransfer.abort();
  };
  const transferAfter = (delayMs: number): void => {
    stopTransfer();
    transferTimer = window.setTimeout(() => { void transferPicture(); }, delayMs);
  };
  const retryAfterFailure = (): void => {
    setPhase('failed');
    transferAfter(nextReconnectDelayMs(failuresInARow));
    failuresInARow += 1;
  };
  const transferPicture = async (): Promise<void> => {
    stopTransfer();
    const transfer = new AbortController();
    runningTransfer = transfer;
    const outcome = await transferOverSocket({ kind: 'picture', filename: untrack(drawnFilename) }, { server: untrack(() => props.server), silenceLimitMs: PICTURE_SILENCE_LIMIT_MS, signal: transfer.signal });
    if (transfer.signal.aborted) return;
    if (outcome.kind === 'lost' || outcome.status !== 200) {
      retryAfterFailure();
      return;
    }
    releaseTransferredUrl();
    setTransferredUrl(URL.createObjectURL(outcome.body));
  };
  const transferOnReturn = (): void => {
    if (untrack(phase) === 'shown') return;
    failuresInARow = 0;
    setPhase('loading');
    void transferPicture();
  };
  const noteShown = (): void => {
    setPhase('shown');
    stopTransfer();
    releaseTransferredUrl();
  };
  transferAfter(PICTURE_REQUEST_HEAD_START_MS);
  const stopWatchingReturns = onConnectionReturn(transferOnReturn);
  onCleanup(() => {
    stopTransfer();
    stopWatchingReturns();
    releaseTransferredUrl();
  });
  return (
    <a class="display-image" data-phase={phase()} href={props.server === HOME_SERVER ? mediaOriginalUrlOf(media()) : undefined} target="_blank" rel="noopener">
      <img class="display-image-picture" src={transferredUrl() ?? drawnUrl()} {...drawnPictureSizeOf(props.element, props.maxHeight)} alt={props.element.alt} onLoad={noteShown} onError={retryAfterFailure} />
      <span class="display-image-status" hidden={phase() === 'shown'}>{PICTURE_STATUS_TEXT[phase()]}</span>
    </a>
  );
}
