import crypto from 'node:crypto';

const CA_VALIDITY_DAYS = 365;
const LEAF_VALIDITY_DAYS = 7;
const CLOCK_SKEW_MS = 5 * 60 * 1000;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

const OID_ECDSA_WITH_SHA256 = '1.2.840.10045.4.3.2';
const OID_COMMON_NAME = '2.5.4.3';
const OID_SUBJECT_KEY_ID = '2.5.29.14';
const OID_KEY_USAGE = '2.5.29.15';
const OID_SUBJECT_ALT_NAME = '2.5.29.17';
const OID_BASIC_CONSTRAINTS = '2.5.29.19';
const OID_AUTHORITY_KEY_ID = '2.5.29.35';
const OID_EXT_KEY_USAGE = '2.5.29.37';
const OID_SERVER_AUTH = '1.3.6.1.5.5.7.3.1';

const IPV4_PATTERN = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

interface MintedCertificateAuthority {
  readonly certPem: string;
  readonly caKey: crypto.KeyObject;
  readonly caSubjectDer: Buffer;
  readonly caSki: Buffer;
}

interface MintedLeafCertificate {
  readonly keyPem: string;
  readonly certChainPem: string;
  readonly expiresAtMs: number;
}

function derLength(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length]);
  const bytes: number[] = [];
  let remaining = length;
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff);
    remaining >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLength(content.length), content]);
}

function derSequence(parts: readonly Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(parts));
}

function derSet(parts: readonly Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(parts));
}

function derOctetString(bytes: Buffer): Buffer {
  return derTag(0x04, bytes);
}

function derBitString(bytes: Buffer, unusedBits = 0): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([unusedBits]), bytes]));
}

function derInteger(bytes: Buffer): Buffer {
  let offset = 0;
  while (offset < bytes.length - 1 && bytes[offset] === 0) offset += 1;
  const trimmed = bytes.subarray(offset);
  const needsZeroPrefix = trimmed.length === 0 || (trimmed[0] & 0x80) !== 0;
  return derTag(0x02, needsZeroPrefix ? Buffer.concat([Buffer.from([0]), trimmed]) : trimmed);
}

function derSmallInt(value: number): Buffer {
  return derInteger(Buffer.from([value]));
}

function derOid(dotted: string): Buffer {
  const arcs = dotted.split('.').map(Number);
  const encoded: number[] = [arcs[0] * 40 + arcs[1]];
  for (let index = 2; index < arcs.length; index += 1) {
    let arc = arcs[index];
    const groups: number[] = [arc & 0x7f];
    arc >>>= 7;
    while (arc > 0) {
      groups.unshift((arc & 0x7f) | 0x80);
      arc >>>= 7;
    }
    encoded.push(...groups);
  }
  return derTag(0x06, Buffer.from(encoded));
}

function derTime(date: Date): Buffer {
  const pad2 = (value: number) => String(value).padStart(2, '0');
  const year = date.getUTCFullYear();
  const body = `${pad2(date.getUTCMonth() + 1)}${pad2(date.getUTCDate())}${pad2(date.getUTCHours())}${pad2(date.getUTCMinutes())}${pad2(date.getUTCSeconds())}Z`;
  if (year >= 1950 && year < 2050) return derTag(0x17, Buffer.from(`${pad2(year % 100)}${body}`, 'ascii'));
  return derTag(0x18, Buffer.from(`${String(year).padStart(4, '0')}${body}`, 'ascii'));
}

function derCommonName(commonName: string): Buffer {
  return derSequence([derSet([derSequence([derOid(OID_COMMON_NAME), derTag(0x0c, Buffer.from(commonName, 'utf8'))])])]);
}

function derExtension(oid: string, isCritical: boolean, valueDer: Buffer): Buffer {
  const parts: Buffer[] = [derOid(oid)];
  if (isCritical) parts.push(derTag(0x01, Buffer.from([0xff])));
  parts.push(derOctetString(valueDer));
  return derSequence(parts);
}

function spkiSubjectKeyId(spkiDer: Buffer): Buffer {
  const readLength = (start: number): { length: number; next: number } => {
    const first = spkiDer[start];
    if (first < 0x80) return { length: first, next: start + 1 };
    const count = first & 0x7f;
    let length = 0;
    for (let i = 0; i < count; i += 1) length = (length << 8) | spkiDer[start + 1 + i];
    return { length, next: start + 1 + count };
  };
  let position = readLength(1).next;
  const algorithmLen = readLength(position + 1);
  position = algorithmLen.next + algorithmLen.length;
  const bitLen = readLength(position + 1);
  const publicKeyBytes = spkiDer.subarray(bitLen.next + 1, bitLen.next + bitLen.length);
  return crypto.createHash('sha1').update(publicKeyBytes).digest();
}

function parseIpv4Bytes(hostname: string): Buffer | null {
  const matched = IPV4_PATTERN.exec(hostname);
  if (matched === null) return null;
  const octets = matched.slice(1).map(Number);
  return octets.every((octet) => octet >= 0 && octet <= 255) ? Buffer.from(octets) : null;
}

function parseIpv6Bytes(hostname: string): Buffer | null {
  if (!hostname.includes(':') || /[^0-9a-f:]/i.test(hostname)) return null;
  const sections = hostname.split('::');
  if (sections.length > 2) return null;
  const headParts = sections[0] ? sections[0].split(':').map((part) => Number.parseInt(part, 16)) : [];
  const tailParts = sections[1] ? sections[1].split(':').map((part) => Number.parseInt(part, 16)) : [];
  if (headParts.some((word) => Number.isNaN(word) || word > 0xffff) || tailParts.some((word) => Number.isNaN(word) || word > 0xffff)) return null;
  const missingZeros = sections.length === 1 ? 0 : 8 - headParts.length - tailParts.length;
  if (missingZeros < 0 || headParts.length + tailParts.length + missingZeros !== 8) return null;
  const words = [...headParts, ...Array<number>(missingZeros).fill(0), ...tailParts];
  const bytes = Buffer.alloc(16);
  for (let i = 0; i < 8; i += 1) bytes.writeUInt16BE(words[i], i * 2);
  return bytes;
}

function sanExtensionValue(hostname: string): Buffer {
  const ipv4 = parseIpv4Bytes(hostname);
  if (ipv4 !== null) return derSequence([derTag(0x87, ipv4)]);
  const ipv6 = parseIpv6Bytes(hostname);
  if (ipv6 !== null) return derSequence([derTag(0x87, ipv6)]);
  return derSequence([derTag(0x82, Buffer.from(hostname, 'ascii'))]);
}

function randomSerialDer(): Buffer {
  const raw = crypto.randomBytes(16);
  raw[0] = (raw[0] & 0x7f) | 0x01;
  return derInteger(raw);
}

function derToPem(label: string, der: Buffer): string {
  const lines = der.toString('base64').match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

function signCertificateDer({
  subjectDer,
  issuerDer,
  subjectSpkiDer,
  signerKey,
  notBefore,
  notAfter,
  extensions,
}: {
  subjectDer: Buffer;
  issuerDer: Buffer;
  subjectSpkiDer: Buffer;
  signerKey: crypto.KeyObject;
  notBefore: Date;
  notAfter: Date;
  extensions: readonly Buffer[];
}): Buffer {
  const signatureAlgorithm = derSequence([derOid(OID_ECDSA_WITH_SHA256)]);
  const tbs = derSequence([
    derTag(0xa0, derSmallInt(2)),
    randomSerialDer(),
    signatureAlgorithm,
    issuerDer,
    derSequence([derTime(notBefore), derTime(notAfter)]),
    subjectDer,
    subjectSpkiDer,
    derTag(0xa3, derSequence(extensions)),
  ]);
  const signature = crypto.sign('sha256', tbs, signerKey);
  return derSequence([tbs, signatureAlgorithm, derBitString(signature)]);
}

function generateEcKeyPair(): { privateKey: crypto.KeyObject; spkiDer: Buffer; privateKeyPem: string } {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  return { privateKey, spkiDer, privateKeyPem };
}

function mintCertificateAuthority(nowMs: number): MintedCertificateAuthority {
  const { privateKey: caKey, spkiDer: caSpkiDer } = generateEcKeyPair();
  const caSubjectDer = derCommonName('Glimmervoid Remote Egress CA');
  const caSki = spkiSubjectKeyId(caSpkiDer);
  const caExtensions = [
    derExtension(OID_BASIC_CONSTRAINTS, true, derSequence([derTag(0x01, Buffer.from([0xff])), derSmallInt(0)])),
    derExtension(OID_KEY_USAGE, true, derBitString(Buffer.from([0x06]), 1)),
    derExtension(OID_SUBJECT_KEY_ID, false, derOctetString(caSki)),
    derExtension(OID_AUTHORITY_KEY_ID, false, derSequence([derTag(0x80, caSki)])),
  ];
  const certDer = signCertificateDer({
    subjectDer: caSubjectDer,
    issuerDer: caSubjectDer,
    subjectSpkiDer: caSpkiDer,
    signerKey: caKey,
    notBefore: new Date(nowMs - CLOCK_SKEW_MS),
    notAfter: new Date(nowMs + CA_VALIDITY_DAYS * MS_PER_DAY),
    extensions: caExtensions,
  });
  return { certPem: derToPem('CERTIFICATE', certDer), caKey, caSubjectDer, caSki };
}

function mintLeafCertificate(ca: MintedCertificateAuthority, hostname: string, nowMs: number): MintedLeafCertificate {
  const normalizedHost = hostname.trim().toLowerCase();
  const { spkiDer, privateKeyPem } = generateEcKeyPair();
  const leafSki = spkiSubjectKeyId(spkiDer);
  const leafExtensions = [
    derExtension(OID_BASIC_CONSTRAINTS, true, derSequence([])),
    derExtension(OID_KEY_USAGE, true, derBitString(Buffer.from([0x80]), 7)),
    derExtension(OID_EXT_KEY_USAGE, false, derSequence([derOid(OID_SERVER_AUTH)])),
    derExtension(OID_SUBJECT_KEY_ID, false, derOctetString(leafSki)),
    derExtension(OID_AUTHORITY_KEY_ID, false, derSequence([derTag(0x80, ca.caSki)])),
    derExtension(OID_SUBJECT_ALT_NAME, false, sanExtensionValue(normalizedHost)),
  ];
  const expiresAtMs = nowMs + LEAF_VALIDITY_DAYS * MS_PER_DAY;
  const leafCertDer = signCertificateDer({
    subjectDer: derCommonName(normalizedHost.slice(0, 64)),
    issuerDer: ca.caSubjectDer,
    subjectSpkiDer: spkiDer,
    signerKey: ca.caKey,
    notBefore: new Date(nowMs - CLOCK_SKEW_MS),
    notAfter: new Date(expiresAtMs),
    extensions: leafExtensions,
  });
  return { keyPem: privateKeyPem, certChainPem: `${derToPem('CERTIFICATE', leafCertDer)}${ca.certPem}`, expiresAtMs };
}

export { mintCertificateAuthority, mintLeafCertificate };
export type { MintedCertificateAuthority };
