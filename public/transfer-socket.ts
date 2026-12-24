import { TRANSFER_CHUNK_BYTES, TRANSFER_COMPLETE_CLOSE_CODE, TRANSFER_PATH, TransferReply, parseTransferFrame } from '#shared/contracts/transfer-messages.ts';
import type { TransferRequest } from '#shared/contracts/transfer-messages.ts';
import { HOME_SERVER, serverSocketUrl } from './server-url.ts';
import type { ServerKey } from './server-url.ts';
import { loadPageToken, withPageToken } from './ws-token.ts';

const MAX_UNSENT_BYTES = 1024 * 1024;
const PROGRESS_CHECK_MS = 50;

type TransferOutcome = { kind: 'answered'; status: number; body: Blob } | { kind: 'lost' };

interface TransferOptions {
  server?: ServerKey;
  silenceLimitMs: number;
  file?: File;
  signal?: AbortSignal;
}

export async function transferOverSocket(request: TransferRequest, options: TransferOptions): Promise<TransferOutcome> {
  const server = options.server ?? HOME_SERVER;
  const token = await loadPageToken(server);
  if (options.signal?.aborted || (server !== HOME_SERVER && !token)) return { kind: 'lost' };
  return runTransfer(request, options);
}

function runTransfer(request: TransferRequest, { server = HOME_SERVER, silenceLimitMs, file, signal }: TransferOptions): Promise<TransferOutcome> {
  return new Promise((resolve) => {
    const socket = new WebSocket(serverSocketUrl(withPageToken(TRANSFER_PATH, server), server));
    socket.binaryType = 'arraybuffer';
    const receivedChunks: ArrayBuffer[] = [];
    let reply: TransferReply | null = null;
    let sentBytes = 0;
    let isReadingFile = false;
    let lastUnsentBytes = 0;
    let lastProgressAtMs = performance.now();

    const noteProgress = (): void => { lastProgressAtMs = performance.now(); };
    const finish = (outcome: TransferOutcome): void => {
      window.clearInterval(progressTimer);
      socket.close();
      resolve(outcome);
    };
    const giveUp = (): void => finish({ kind: 'lost' });

    const sendFileChunks = async (): Promise<void> => {
      if (!file || isReadingFile) return;
      isReadingFile = true;
      while (sentBytes < file.size && socket.readyState === WebSocket.OPEN && socket.bufferedAmount < MAX_UNSENT_BYTES && reply === null) {
        const chunk = await file.slice(sentBytes, sentBytes + TRANSFER_CHUNK_BYTES).arrayBuffer();
        socket.send(chunk);
        sentBytes += chunk.byteLength;
      }
      isReadingFile = false;
    };
    const checkProgress = (): void => {
      if (socket.bufferedAmount < lastUnsentBytes) noteProgress();
      lastUnsentBytes = socket.bufferedAmount;
      if (signal?.aborted || performance.now() - lastProgressAtMs > silenceLimitMs) {
        giveUp();
        return;
      }
      if (socket.readyState === WebSocket.OPEN) sendFileChunks().catch(giveUp);
    };
    const progressTimer = window.setInterval(checkProgress, PROGRESS_CHECK_MS);

    socket.onopen = () => {
      noteProgress();
      socket.send(JSON.stringify(request));
      sendFileChunks().catch(giveUp);
    };
    socket.onmessage = (event: MessageEvent<string | ArrayBuffer>) => {
      noteProgress();
      if (typeof event.data === 'string') {
        reply = parseTransferFrame(TransferReply, event.data);
        return;
      }
      receivedChunks.push(event.data);
    };
    socket.onclose = (event) => {
      if (reply === null || event.code !== TRANSFER_COMPLETE_CLOSE_CODE) {
        giveUp();
        return;
      }
      finish({ kind: 'answered', status: reply.status, body: new Blob(receivedChunks, { type: reply.contentType }) });
    };
  });
}
