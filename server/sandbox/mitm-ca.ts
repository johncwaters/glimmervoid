import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';

import { clock } from '../../shared/clock.ts';
import { mintCertificateAuthority, mintLeafCertificate } from './core/mitm-cert-core.ts';
import type { MintedCertificateAuthority } from './core/mitm-cert-core.ts';

const MAX_CACHED_LEAF_CONTEXTS = 64;
const LEAF_REFRESH_MARGIN_MS = 12 * 60 * 60 * 1000;
const PEM_CERTIFICATE_PATTERN = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;

interface CachedLeafContext {
  readonly context: tls.SecureContext;
  readonly expiresAtMs: number;
}

interface MitmCertificateAuthority {
  readonly dir: string;
  readonly certPath: string;
  readonly trustBundlePath: string;
  readonly minted: MintedCertificateAuthority;
  readonly leafContexts: Map<string, CachedLeafContext>;
}

async function readPemCertificates(filePath: string | undefined): Promise<string[]> {
  if (!filePath) return [];
  const text = await fsp.readFile(filePath, 'utf8').catch(() => '');
  return text.match(PEM_CERTIFICATE_PATTERN) ?? [];
}

async function createMitmCA(now: () => number = clock.nowMs, env: NodeJS.ProcessEnv = process.env): Promise<MitmCertificateAuthority> {
  const minted = mintCertificateAuthority(now());
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'glimmervoid-egress-ca-'));
  await fsp.chmod(dir, 0o700);
  const certPath = path.join(dir, 'ca.pem');
  const trustBundlePath = path.join(dir, 'trust-bundle.pem');
  const inheritedExtra = await readPemCertificates(env.NODE_EXTRA_CA_CERTS);
  const inheritedBundle = await readPemCertificates(env.SSL_CERT_FILE);
  const caBundlePem = `${[minted.certPem.trim(), ...inheritedExtra.map((pem) => pem.trim())].join('\n')}\n`;
  const trusted = [...new Set([
    minted.certPem.trim(),
    ...tls.rootCertificates,
    ...tls.getCACertificates('system'),
    ...inheritedBundle,
    ...inheritedExtra,
  ].map((certificate) => certificate.trim()))];
  const trustBundlePem = `${trusted.join('\n')}\n`;
  await fsp.writeFile(certPath, caBundlePem, { mode: 0o644 });
  await fsp.writeFile(trustBundlePath, trustBundlePem, { mode: 0o644 });
  return { dir, certPath, trustBundlePath, minted, leafContexts: new Map() };
}

function secureContextFor(ca: MitmCertificateAuthority, hostname: string, now: () => number = clock.nowMs): tls.SecureContext {
  const normalizedHost = hostname.trim().toLowerCase();
  const nowMs = now();
  const cached = ca.leafContexts.get(normalizedHost);
  if (cached !== undefined && nowMs + LEAF_REFRESH_MARGIN_MS < cached.expiresAtMs) return cached.context;
  ca.leafContexts.delete(normalizedHost);
  const leaf = mintLeafCertificate(ca.minted, normalizedHost, nowMs);
  const context = tls.createSecureContext({ key: leaf.keyPem, cert: leaf.certChainPem });
  if (ca.leafContexts.size >= MAX_CACHED_LEAF_CONTEXTS) {
    const oldestHost = ca.leafContexts.keys().next().value;
    if (oldestHost !== undefined) ca.leafContexts.delete(oldestHost);
  }
  ca.leafContexts.set(normalizedHost, { context, expiresAtMs: leaf.expiresAtMs });
  return context;
}

async function disposeMitmCA(ca: MitmCertificateAuthority): Promise<void> {
  ca.leafContexts.clear();
  await fsp.rm(ca.dir, { recursive: true, force: true });
}

export { createMitmCA, disposeMitmCA, secureContextFor };
export type { MitmCertificateAuthority };
