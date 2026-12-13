import crypto from 'node:crypto';
import type { WebPushStoreFile, WebPushSubscription } from '../../shared/contracts/web-push.ts';

type VapidKey = WebPushStoreFile['vapidKey'];

const CURVE = 'prime256v1';
const RECORD_SIZE = 4096;
const SALT_BYTES = 16;
const LAST_RECORD_DELIMITER = 2;
const VAPID_CONTACT_URL = 'https://glimmervoid.dev';
const VAPID_TOKEN_LIFETIME_SECONDS = 12 * 60 * 60;
const VAPID_TOKEN_RENEWAL_MARGIN_SECONDS = 60 * 60;

function hmacSha256(key: Buffer, ...parts: Buffer[]): Buffer {
  return crypto.createHmac('sha256', key).update(Buffer.concat(parts)).digest();
}

function generateSenderPrivateKey(): Buffer {
  const senderKey = crypto.createECDH(CURVE);
  senderKey.generateKeys();
  return senderKey.getPrivateKey();
}

function encryptPushPayload({ plaintext, p256dh, auth, salt = crypto.randomBytes(SALT_BYTES), senderPrivateKey = generateSenderPrivateKey() }: {
  plaintext: string;
  salt?: Buffer;
  senderPrivateKey?: Buffer;
} & Pick<WebPushSubscription, 'p256dh' | 'auth'>): Buffer {
  const receiverPublicKey = Buffer.from(p256dh, 'base64url');
  const senderKey = crypto.createECDH(CURVE);
  senderKey.setPrivateKey(senderPrivateKey);
  const senderPublicKey = senderKey.getPublicKey();

  const agreementSecret = hmacSha256(Buffer.from(auth, 'base64url'), senderKey.computeSecret(receiverPublicKey));
  const inputKeyingMaterial = hmacSha256(agreementSecret, Buffer.from('WebPush: info\0'), receiverPublicKey, senderPublicKey, Buffer.of(1));
  const contentSecret = hmacSha256(salt, inputKeyingMaterial);
  const contentKey = hmacSha256(contentSecret, Buffer.from('Content-Encoding: aes128gcm\0'), Buffer.of(1)).subarray(0, 16);
  const nonce = hmacSha256(contentSecret, Buffer.from('Content-Encoding: nonce\0'), Buffer.of(1)).subarray(0, 12);

  const cipher = crypto.createCipheriv('aes-128-gcm', contentKey, nonce);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.update(Buffer.of(LAST_RECORD_DELIMITER)), cipher.final()]);
  const recordSize = Buffer.alloc(4);
  recordSize.writeUInt32BE(RECORD_SIZE);
  return Buffer.concat([salt, recordSize, Buffer.of(senderPublicKey.length), senderPublicKey, ciphertext, cipher.getAuthTag()]);
}

function generateVapidKey(): VapidKey {
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: CURVE });
  const { x = '', y = '', d = '' } = privateKey.export({ format: 'jwk' });
  return { kty: 'EC', crv: 'P-256', x, y, d };
}

function vapidPublicKeyOf({ x, y }: VapidKey): string {
  return Buffer.concat([Buffer.of(4), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')]).toString('base64url');
}

function createVapidAuthorizer(nowMs: () => number): (endpoint: string, vapidKey: VapidKey) => string {
  const issuedByAudience = new Map<string, { authorization: string; expiresAtSeconds: number }>();

  return function vapidAuthorization(endpoint, vapidKey) {
    const audience = new URL(endpoint).origin;
    const nowSeconds = Math.floor(nowMs() / 1000);
    const issued = issuedByAudience.get(audience);
    const remainingSeconds = issued ? issued.expiresAtSeconds - nowSeconds : 0;
    const isReusable = remainingSeconds > VAPID_TOKEN_RENEWAL_MARGIN_SECONDS && remainingSeconds <= VAPID_TOKEN_LIFETIME_SECONDS;
    if (issued && isReusable) return issued.authorization;
    const expiresAtSeconds = nowSeconds + VAPID_TOKEN_LIFETIME_SECONDS;
    const unsignedToken = [{ typ: 'JWT', alg: 'ES256' }, { aud: audience, exp: expiresAtSeconds, sub: VAPID_CONTACT_URL }]
      .map((tokenPart) => Buffer.from(JSON.stringify(tokenPart)).toString('base64url'))
      .join('.');
    const signingKey = crypto.createPrivateKey({ key: vapidKey, format: 'jwk' });
    const signature = crypto.sign('sha256', Buffer.from(unsignedToken), { key: signingKey, dsaEncoding: 'ieee-p1363' });
    const authorization = `vapid t=${unsignedToken}.${signature.toString('base64url')}, k=${vapidPublicKeyOf(vapidKey)}`;
    issuedByAudience.set(audience, { authorization, expiresAtSeconds });
    return authorization;
  };
}

export { createVapidAuthorizer, encryptPushPayload, generateVapidKey, vapidPublicKeyOf };
