import './helpers/isolate-home.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { createWebPushTargets } from '../notifications/channels/web-push.ts';
import { createWebPush } from '../server/web-push/web-push.ts';
import { encryptPushPayload } from '../server/web-push/web-push-encryption.ts';

const hmac = (key: Buffer, ...parts: Buffer[]) => crypto.createHmac('sha256', key).update(Buffer.concat(parts)).digest();

function decryptPush(body: Buffer, device: crypto.ECDH, auth: Buffer): string {
  const [salt, senderPublicKey, sealed] = [body.subarray(0, 16), body.subarray(21, 86), body.subarray(86)];
  const agreementSecret = hmac(auth, device.computeSecret(senderPublicKey));
  const contentSecret = hmac(salt, hmac(agreementSecret, Buffer.from('WebPush: info\0'), device.getPublicKey(), senderPublicKey, Buffer.of(1)));
  const contentKey = hmac(contentSecret, Buffer.from('Content-Encoding: aes128gcm\0\x01')).subarray(0, 16);
  const nonce = hmac(contentSecret, Buffer.from('Content-Encoding: nonce\0\x01')).subarray(0, 12);
  const decipher = crypto.createDecipheriv('aes-128-gcm', contentKey, nonce);
  decipher.setAuthTag(sealed.subarray(-16));
  const padded = Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()]);
  assert.equal(padded.at(-1), 2);
  return padded.subarray(0, -1).toString('utf8');
}

async function startPushService(t: { after: (cleanup: () => void) => void }) {
  const received: { headers: IncomingHttpHeaders; body: Buffer }[] = [];
  const service = { statusCode: 201, statusByPath: new Map<string | undefined, number>(), received, origin: '' };
  const server = http.createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    received.push({ headers: request.headers, body: Buffer.concat(chunks) });
    const pinnedStatus = service.statusByPath.get(request.url);
    if (pinnedStatus !== undefined) await delay(LATE_ANSWER_MS);
    response.writeHead(pinnedStatus ?? service.statusCode).end();
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => server.close());
  service.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return service;
}

const LATE_ANSWER_MS = 50;
const NOTICE = { title: 'fix-login', body: 'Needs your answer', tag: 'glimmervoid-session-s1', hash: '#session/s1' };

test('the payload encryption reproduces the RFC 8291 example', () => {
  const body = encryptPushPayload({
    plaintext: 'When I grow up, I want to be a watermelon',
    p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
    auth: 'BTBZMqHH6r4Tts7J_aSIgg',
    salt: Buffer.from('DGv6ra1nlYgDCS1FRnbzlw', 'base64url'),
    senderPrivateKey: Buffer.from('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw', 'base64url'),
  });
  assert.equal(body.toString('base64url'), 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN');
});

test('a push reaches the subscribed device and stops once the subscription is gone or the device is unpaired', async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'web-push-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const pushService = await startPushService(t);
  const storePath = path.join(stateDir, 'web-push.json');
  const trustedDeviceIds = new Set(['phone-1', 'phone-2']);
  const openWebPush = () => createWebPush({ storePath, isDeviceTrusted: (deviceId) => trustedDeviceIds.has(deviceId), warn: () => {} });

  const pushToEveryDevice = async (webPush: ReturnType<typeof openWebPush>) => {
    for (const recipientId of webPush.reachableRecipientIds()) await webPush.send(recipientId, NOTICE);
  };

  const device = crypto.createECDH('prime256v1');
  device.generateKeys();
  const auth = crypto.randomBytes(16);
  const subscriptionAt = (endpointPath: string) => ({
    endpoint: `${pushService.origin}${endpointPath}`,
    p256dh: device.getPublicKey('base64url'),
    auth: auth.toString('base64url'),
    origin: 'https://dashboard.example',
  });

  openWebPush().subscribe(subscriptionAt('/one'), 'phone-1');
  const webPush = openWebPush();
  await pushToEveryDevice(webPush);

  const [push] = pushService.received;
  assert.ok(push);
  assert.deepEqual(JSON.parse(decryptPush(push.body, device, auth)), {
    web_push: 8030,
    notification: { title: 'fix-login', body: 'Needs your answer', navigate: 'https://dashboard.example/#session/s1', tag: 'glimmervoid-session-s1' },
  });
  assert.equal(push.headers['content-encoding'], 'aes128gcm');
  assert.equal(push.headers.urgency, 'high');
  assert.ok(Number(push.headers.ttl) > 0);
  assert.match(String(push.headers.topic), /^[\w-]{1,32}$/);

  const authorization = String(push.headers.authorization);
  assert.match(authorization, /^vapid t=[\w.-]+, k=[\w-]+$/);
  const [token = '', publicKey] = authorization.slice('vapid t='.length).split(', k=');
  const [header, claims = '', signature = ''] = token.split('.');
  assert.equal(publicKey, webPush.publicKey());
  const { x, y } = JSON.parse(fs.readFileSync(storePath, 'utf8')).vapidKey;
  const verifyKey = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x, y }, format: 'jwk' });
  assert.ok(crypto.verify('sha256', Buffer.from(`${header}.${claims}`), { key: verifyKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url')));
  assert.equal(JSON.parse(Buffer.from(claims, 'base64url').toString()).aud, pushService.origin);
  if (process.platform !== 'win32') assert.equal(fs.statSync(storePath).mode & 0o777, 0o600);

  pushService.statusCode = 410;
  await pushToEveryDevice(webPush);
  await pushToEveryDevice(webPush);
  assert.equal(pushService.received.length, 2);
  assert.deepEqual(webPush.reachableRecipientIds(), []);
  assert.match(webPush.lastFailure()?.message ?? '', /no longer subscribed/);

  pushService.statusCode = 201;
  webPush.subscribe(subscriptionAt('/two'), 'phone-2');
  trustedDeviceIds.delete('phone-2');
  assert.deepEqual(webPush.reachableRecipientIds(), []);
  await pushToEveryDevice(webPush);
  assert.equal(pushService.received.length, 2);
  trustedDeviceIds.add('phone-2');
  await pushToEveryDevice(webPush);
  assert.equal(pushService.received.length, 3);
  assert.ok(webPush.lastFailure(), 'another device getting its push does not hide the failure');
  webPush.subscribe(subscriptionAt('/three'), 'phone-1');
  assert.equal(webPush.lastFailure(), null);

  pushService.statusByPath.set('/one', 410);
  webPush.subscribe(subscriptionAt('/one'), 'phone-1');
  assert.equal((await webPush.send('phone-1', NOTICE)).ok, true);
  assert.equal(webPush.lastFailure(), null, 'a device that got the push on its new address is not named as failed');

  pushService.statusByPath.set('/three', 503);
  const sendDuringUnsubscribe = webPush.send('phone-1', NOTICE);
  webPush.unsubscribe(subscriptionAt('/three').endpoint);
  await sendDuringUnsubscribe;
  assert.equal(webPush.lastFailure(), null, 'a device that turned push off mid send is not named as failed');
});

test('a session push names the project, Glimmervoid and the agent, because Chrome flags vague text as spam', async () => {
  const sentTexts: string[] = [];
  const sessionById = new Map([
    ['named', { name: 'fix login', projectName: 'my-app', agentLabel: 'Claude Code' }],
    ['unnamed', { name: 'my-app', projectName: 'my-app', agentLabel: 'Codex CLI' }],
  ]);
  const [target] = createWebPushTargets({
    webPush: {
      reachableRecipientIds: () => ['phone-1'],
      isPhone: () => true,
      send: async (_recipientId, { title, body }) => {
        sentTexts.push(`${title} | ${body}`);
        return { ok: true, isFinal: false, error: null };
      },
    },
    getSession: (sessionId) => sessionById.get(sessionId),
    recordOutcome: () => {},
  })();
  assert.ok(target);
  const push = (sessionId: string, message: string) => target.send([{ sessionId, category: 'waiting', message, raisedAtMs: 0, hasReachedPhone: false, sends: null }]);

  await push('named', 'fix login is waiting for your reply');
  await push('named', 'fix login: Keep the old login page?');
  await push('unnamed', 'my-app failed');
  await push('named', 'old name is waiting for your reply');
  await push('closed', 'fix login is waiting for your reply');

  assert.deepEqual(sentTexts, [
    'fix login (my-app) | Glimmervoid: Claude Code is waiting for your reply',
    'fix login (my-app) | Glimmervoid: Claude Code: Keep the old login page?',
    'my-app | Glimmervoid: Codex CLI failed',
    'fix login (my-app) | Glimmervoid: old name is waiting for your reply',
    'Glimmervoid | fix login is waiting for your reply',
  ]);
});
