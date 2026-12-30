import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Readable } from 'node:stream';
import type { AddressInfo } from 'node:net';
import { main } from '../session/hook-relay.ts';
import {
  HOOK_URL_ENV,
  MAX_RESPONSE_BYTES,
  POST_TIMEOUT_MS,
} from '../session/core/hook-relay-core.ts';
import { CONVERSATION_PERMISSION_HOOK_EVENT } from '../shared/question-tool-hold.ts';
import { HOOK_BODY_CAP_BYTES, LONG_TEXT_HOOK_BODY_CAP_BYTES } from '../shared/hook-oversize-core.ts';

interface IngressRequest {
  method: string | undefined;
  url: string | undefined;
  body: string;
  contentType: string | undefined;
  proxyAuthorization: string | undefined;
}

interface Ingress {
  server: http.Server;
  received: IngressRequest[];
  port: number;
}

function fakeStdin(text: string) {
  return Readable.from([Buffer.from(text, 'utf8')]);
}

function startIngress({ status = 200, responseBody = JSON.stringify({ ok: true, reason: 'ok' }) }: {
  status?: number;
  responseBody?: string;
} = {}): Promise<Ingress> {
  const received: IngressRequest[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      received.push({ method: req.method, url: req.url, body, contentType: req.headers['content-type'], proxyAuthorization: req.headers['proxy-authorization'] });
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(responseBody);
    });
  });
  return new Promise<Ingress>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, received, port: (server.address() as AddressInfo).port }));
  });
}

async function relayResponse(
  { event = 'UserPromptSubmit', status = 200, responseBody }: { event?: string; status?: number; responseBody?: string },
) {
  const { server, port } = await startIngress({ status, responseBody });
  try {
    return await main([event], fakeStdin('{}'), {
      [HOOK_URL_ENV]: `http://127.0.0.1:${port}/hook/s?t=t`,
    });
  } finally {
    server.close();
  }
}

test('an oversized response is cut off and the relay still exits 0', async () => {
  const result = await relayResponse({ responseBody: 'x'.repeat(MAX_RESPONSE_BYTES + 1) });
  assert.equal(result.code, 0);
  assert.equal(result.reason, 'response-too-large');
});

test('the relay POSTs the stdin bytes untouched to /hook/:glimmervoidId/:event', async () => {
  const { server, received, port } = await startIngress();
  try {
    const payload = '{"sessionId":"abc","backgroundTasks":[],"toolInput":{"file_path":"C:\\\\x"}}';
    const result = await main(['Stop'], fakeStdin(payload), {
      [HOOK_URL_ENV]: `http://127.0.0.1:${port}/hook/sess-42?t=tok123`,
    });
    assert.equal(result.code, 0);
    assert.equal(result.reason, 'status-200');
    assert.equal(received.length, 1);
    assert.equal(received[0].method, 'POST');
    assert.equal(received[0].url, '/hook/sess-42/stop?t=tok123');
    assert.equal(received[0].contentType, 'application/json');
    assert.equal(received[0].body, payload);
  } finally {
    server.close();
  }
});

test('the held permission event outwaits the plain post timeout', async () => {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => setTimeout(() => res.end(JSON.stringify({ ok: true, reason: 'ok' })), POST_TIMEOUT_MS + 300));
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const env = { [HOOK_URL_ENV]: `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook/s?t=t` };
  const stdout = { write: () => {} };
  try {
    const held = await main([CONVERSATION_PERMISSION_HOOK_EVENT], fakeStdin('{}'), env, stdout);
    const plain = await main(['PostToolUse'], fakeStdin('{}'), env, stdout);
    assert.equal(held.reason, 'status-200');
    assert.equal(plain.reason, 'timeout');
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('a refused target posts nothing and still exits 0', async () => {
  const { server, received, port } = await startIngress();
  try {
    const refusals: [string[], Record<string, string>, string][] = [
      [['Stop'], {}, 'no-hook-url'],
      [[], { [HOOK_URL_ENV]: `http://127.0.0.1:${port}/hook/s?t=t` }, 'bad-event'],
      [['Stop'], { [HOOK_URL_ENV]: `http://127.0.0.1:${port}/upload/s?t=t` }, 'not-hook-path'],
      [['Stop'], { [HOOK_URL_ENV]: 'https://example.com/hook/s?t=t' }, 'not-http'],
      [['Stop'], { [HOOK_URL_ENV]: 'http://0.0.0.0:1/hook/s?t=t' }, 'not-loopback'],
    ];
    for (const [argv, env, expectedReason] of refusals) {
      const result = await main(argv, fakeStdin('{}'), env);
      assert.equal(result.code, 0);
      assert.equal(result.reason, expectedReason);
    }
    assert.equal(received.length, 0);
  } finally {
    server.close();
  }
});

test('a report with a long message passes the relay up to the larger cap, and an oversize one is dropped locally rather than cut off mid-JSON by the ingress', async () => {
  const { server, received, port } = await startIngress();
  try {
    const paddedTo = (bytes: number) => fakeStdin(`{"pad":"${'x'.repeat(bytes)}"}`);
    const env = { [HOOK_URL_ENV]: `http://127.0.0.1:${port}/hook/s?t=t` };
    for (const [event, bytes] of [['Notification', HOOK_BODY_CAP_BYTES], ['Stop', LONG_TEXT_HOOK_BODY_CAP_BYTES]] as const) {
      const dropped = await main([event], paddedTo(bytes), env);
      assert.equal(dropped.code, 0);
      assert.equal(dropped.reason, 'payload-too-large');
    }
    assert.equal(received.length, 0);

    const longTextEvents = ['AgentState', 'PermissionRequest', 'Stop', 'SubagentStop', 'PostCompact'];
    for (const event of longTextEvents) {
      const delivered = await main([event], paddedTo(HOOK_BODY_CAP_BYTES), env);
      assert.equal(delivered.code, 0);
      assert.equal(delivered.reason, 'status-200');
    }
    assert.deepEqual(received.map(({ url }) => url), longTextEvents.map((event) => `/hook/s/${event.toLowerCase()}?t=t`));
  } finally {
    server.close();
  }
});

test('nothing listening still exits 0', async () => {
  const result = await main(['Stop'], fakeStdin('{}'), { [HOOK_URL_ENV]: 'http://127.0.0.1:1/hook/s?t=t' });
  assert.equal(result.code, 0);
});
