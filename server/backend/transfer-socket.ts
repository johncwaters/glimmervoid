import http from 'node:http';
import type { IncomingMessage, RequestOptions } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { WebSocket, WebSocketServer } from 'ws';
import { TRANSFER_CHUNK_BYTES, TRANSFER_COMPLETE_CLOSE_CODE, TransferRequest, parseTransferFrame } from '../../shared/contracts/transfer-messages.ts';
import type { TransferReply } from '../../shared/contracts/transfer-messages.ts';
import { WHITEBOARD_ASSET_ROUTE } from '../../shared/contracts/whiteboard.ts';

const REFUSED_CLOSE_CODE = 1008;
const FAILED_CLOSE_CODE = 1011;

const WILDCARD_ADDRESSES: ReadonlySet<string> = new Set(['0.0.0.0', '::']);

interface TransferConnectionDependencies {
  transferWss: WebSocketServer;
  dashboardAddress: () => AddressInfo | null;
  logger: Pick<Console, 'warn'>;
}

const HEADERS_KEEPING_EARLY_REPLIES = { host: 'localhost', connection: 'keep-alive' };

function routeRequestOf(request: TransferRequest): Pick<RequestOptions, 'method' | 'path' | 'headers'> {
  if (request.kind === 'picture') return { method: 'GET', path: `${WHITEBOARD_ASSET_ROUTE}/${request.filename}`, headers: HEADERS_KEEPING_EARLY_REPLIES };
  return {
    method: 'POST',
    path: `/upload/${request.sessionId}`,
    headers: {
      ...HEADERS_KEEPING_EARLY_REPLIES,
      'content-length': request.sizeBytes,
      'x-glimmervoid-upload-name': request.encodedFileName,
      ...(request.contentType === '' ? {} : { 'content-type': request.contentType }),
    },
  };
}

function sendFrame(socket: WebSocket, frame: string | Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.send(frame, (error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

async function relayAnswer(socket: WebSocket, answer: IncomingMessage): Promise<void> {
  const reply: TransferReply = { status: answer.statusCode ?? 502, contentType: answer.headers['content-type'] ?? '' };
  await sendFrame(socket, JSON.stringify(reply));
  for await (const chunk of answer) await sendFrame(socket, chunk as Buffer);
  socket.close(TRANSFER_COMPLETE_CLOSE_CODE);
}

function attachTransferConnections({ transferWss, dashboardAddress, logger }: TransferConnectionDependencies): void {
  transferWss.on('connection', (socket) => {
    let routeRequest: http.ClientRequest | null = null;
    let missingBytes = 0;
    let isAnswered = false;

    function startRouteRequest(request: TransferRequest): void {
      const address = dashboardAddress();
      if (address === null) {
        socket.close(FAILED_CLOSE_CODE);
        return;
      }
      const hostname = WILDCARD_ADDRESSES.has(address.address) ? '127.0.0.1' : address.address;
      const startedRequest = http.request({ ...routeRequestOf(request), hostname, port: address.port, agent: false });
      routeRequest = startedRequest;
      startedRequest.on('response', (answer) => {
        isAnswered = true;
        relayAnswer(socket, answer)
          .catch(() => socket.close(FAILED_CLOSE_CODE))
          .finally(() => startedRequest.destroy());
      });
      startedRequest.on('error', (error) => {
        if (isAnswered) return;
        logger.warn(`[transfer] ${request.kind} failed: ${error.message}`);
        socket.close(FAILED_CLOSE_CODE);
      });
      missingBytes = request.kind === 'upload' ? request.sizeBytes : 0;
      startedRequest.flushHeaders();
      if (missingBytes === 0) startedRequest.end();
    }

    socket.on('error', (error) => logger.warn(`[transfer] socket error: ${error.message}`));
    socket.on('close', () => {
      if (missingBytes > 0) routeRequest?.destroy();
    });
    socket.on('message', (frame: Buffer, isBinary: boolean) => {
      if (isAnswered) return;
      if (routeRequest === null) {
        const request = isBinary ? null : parseTransferFrame(TransferRequest, frame.toString('utf8'));
        if (request === null) {
          socket.close(REFUSED_CLOSE_CODE);
          return;
        }
        startRouteRequest(request);
        return;
      }
      if (!isBinary || frame.length > missingBytes) {
        socket.close(REFUSED_CLOSE_CODE);
        return;
      }
      missingBytes -= frame.length;
      routeRequest.write(frame);
      if (missingBytes === 0) routeRequest.end();
    });
  });
}

const TRANSFER_FRAME_MAX_BYTES = 2 * TRANSFER_CHUNK_BYTES;

export { TRANSFER_FRAME_MAX_BYTES, attachTransferConnections };
