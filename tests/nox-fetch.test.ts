import './helpers/isolate-home.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { fetchNox, noxRelease, noxTypesPath, verifyPinnedFile } from '../scripts/fetch-nox.ts';
import type { NoxReleaseManifest } from '../scripts/fetch-nox.ts';

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

interface ServerBehavior {
  companionJsBytes: Buffer;
  companionDtsBytes: Buffer;
  storageStatus?: number;
  publicLoginHtml?: boolean;
}

function startLocalReleaseServer(release: NoxReleaseManifest, behavior: ServerBehavior) {
  const seenRequests: Array<{ pathname: string; authorization: string | null }> = [];
  const server = http.createServer((request, response) => {
    const pathname = request.url ?? '/';
    const authorization = request.headers.authorization ?? null;
    seenRequests.push({ pathname, authorization });

    if (pathname === `/repos/${release.repo}/releases/tags/v${release.version}`) {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      const base = `http://127.0.0.1:${port}`;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        assets: [
          { name: 'companion.js', url: `${base}/assets/companion-js` },
          { name: 'companion.d.ts', url: `${base}/assets/companion-dts` },
        ],
      }));
      return;
    }
    if (pathname === '/assets/companion-js') {
      response.writeHead(302, { location: '/signed/companion.js?sp=r&sig=CANARY_SIGNED_CREDENTIAL' });
      response.end();
      return;
    }
    if (pathname.startsWith('/signed/companion.js')) {
      const status = behavior.storageStatus ?? 200;
      response.writeHead(status, { 'content-type': 'application/octet-stream' });
      response.end(status === 200 ? behavior.companionJsBytes : 'storage error');
      return;
    }
    if (pathname === '/assets/companion-dts') {
      response.writeHead(200, { 'content-type': 'application/octet-stream' });
      response.end(behavior.companionDtsBytes);
      return;
    }
    if (behavior.publicLoginHtml && pathname.includes('/releases/download/')) {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end('<html><body>Sign in</body></html>');
      return;
    }
    response.writeHead(404);
    response.end('not found');
  });

  return new Promise<{ baseUrl: string; seenRequests: typeof seenRequests; close: () => Promise<void> }>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        seenRequests,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

test('fetch-nox downloads via relative redirect without auth leak, falls back cleanly, caches, redacts URLs, and rejects bad CLI flags', async () => {
  const realRelease = noxRelease();
  assert.equal(realRelease.version, '0.2.0');
  assert.equal(realRelease.repo, 'johncwaters/nightglass');
  if (fs.existsSync(noxTypesPath())) {
    assert.equal(verifyPinnedFile(noxTypesPath(), realRelease.assets['companion.d.ts'].sha256), true);
  }

  const syntheticJsBytes = Buffer.from('export async function mountCompanion() { return { destroy() {} }; }\n');
  const syntheticDtsBytes = Buffer.from('export declare function mountCompanion(): Promise<{ destroy(): void }>;\n');
  const syntheticRelease: NoxReleaseManifest = {
    version: '0.2.0',
    repo: 'johncwaters/nightglass',
    assets: {
      'companion.js': { sha256: sha256Hex(syntheticJsBytes) },
      'companion.d.ts': { sha256: sha256Hex(syntheticDtsBytes) },
    },
  };

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-nox-test-'));
  const behavior: ServerBehavior = { companionJsBytes: syntheticJsBytes, companionDtsBytes: syntheticDtsBytes };
  const localServer = await startLocalReleaseServer(syntheticRelease, behavior);
  const previousGhToken = process.env.GH_TOKEN;
  const previousGithubToken = process.env.GITHUB_TOKEN;

  try {
    process.env.GH_TOKEN = '   ';
    process.env.GITHUB_TOKEN = 'ghp_fallback_token';

    const cacheDir = path.join(tempRoot, 'cache');
    const firstOutputDir = path.join(tempRoot, 'out-1');
    const firstTypesPath = path.join(tempRoot, 'types-1', 'companion.d.ts');

    const fetched = await fetchNox({
      outputDir: firstOutputDir,
      typesOutputPath: firstTypesPath,
      cacheDir,
      apiBaseUrl: localServer.baseUrl,
      releaseBaseUrl: localServer.baseUrl,
      releaseOverride: syntheticRelease,
      ghDownload: () => { throw new Error('gh fallback must not run when API download succeeds'); },
    });

    assert.equal(verifyPinnedFile(fetched.companionJsPath, syntheticRelease.assets['companion.js'].sha256), true);
    assert.ok(fetched.companionDtsPath);
    assert.equal(verifyPinnedFile(fetched.companionDtsPath, syntheticRelease.assets['companion.d.ts'].sha256), true);
    assert.ok(localServer.seenRequests.some((entry) => entry.pathname.includes('/releases/tags/') && entry.authorization === 'Bearer ghp_fallback_token'));
    const redirectedRequest = localServer.seenRequests.find((entry) => entry.pathname.startsWith('/signed/companion.js'));
    assert.ok(redirectedRequest, 'relative Location redirect must be resolved against asset URL');
    assert.equal(redirectedRequest.authorization, null, 'redirected asset download must not forward Authorization header');

    const requestsAfterFirst = localServer.seenRequests.length;
    const secondOutputDir = path.join(tempRoot, 'out-2');
    await fetchNox({
      outputDir: secondOutputDir,
      typesOutputPath: path.join(tempRoot, 'types-2', 'companion.d.ts'),
      cacheDir,
      token: null,
      apiBaseUrl: localServer.baseUrl,
      releaseBaseUrl: localServer.baseUrl,
      releaseOverride: syntheticRelease,
      ghDownload: () => { throw new Error('cached fetch must not invoke gh'); },
    });
    assert.equal(localServer.seenRequests.length, requestsAfterFirst, 'second fetch must hit disk cache with zero network requests');

    behavior.publicLoginHtml = true;
    const fallbackOutDir = path.join(tempRoot, 'fallback-out');
    let ghFallbackCount = 0;
    await fetchNox({
      outputDir: fallbackOutDir,
      cacheDir: path.join(tempRoot, 'fallback-cache'),
      token: null,
      apiBaseUrl: localServer.baseUrl,
      releaseBaseUrl: localServer.baseUrl,
      releaseOverride: syntheticRelease,
      ghDownload: ({ assetName, directory }) => {
        ghFallbackCount += 1;
        const payload = assetName === 'companion.js' ? syntheticJsBytes : syntheticDtsBytes;
        fs.writeFileSync(path.join(directory, assetName), payload);
      },
    });
    assert.equal(ghFallbackCount, 2, '200 HTML response on public URL must fall through to ghDownload');

    behavior.storageStatus = 503;
    behavior.publicLoginHtml = false;
    const staleOutDir = path.join(tempRoot, 'stale-out');
    fs.mkdirSync(staleOutDir, { recursive: true });
    const staleJsPath = path.join(staleOutDir, 'companion.js');
    fs.writeFileSync(staleJsPath, '/* stale unpinned bytes */');
    await assert.rejects(
      () => fetchNox({
        outputDir: staleOutDir,
        cacheDir: path.join(tempRoot, 'redacted-cache'),
        token: 'ghp_redact_test',
        apiBaseUrl: localServer.baseUrl,
        releaseBaseUrl: localServer.baseUrl,
        releaseOverride: syntheticRelease,
        ghDownload: ({ assetName, directory }) => {
          fs.writeFileSync(path.join(directory, assetName), 'tampered-bytes');
        },
      }),
      (error: unknown) => {
        const message = error instanceof Error ? error.message : JSON.stringify(error);
        assert.match(message, /answered 503/);
        assert.doesNotMatch(message, /CANARY_SIGNED_CREDENTIAL/, 'signed query credentials must be redacted from error messages');
        assert.match(message, /has sha256 .*, pinned /);
        return true;
      },
    );
    assert.equal(fs.existsSync(staleJsPath), false, 'failed fetch must remove stale unpinned companion.js');

    const badCliDir = path.join(tempRoot, 'bad-cli');
    fs.mkdirSync(badCliDir, { recursive: true });
    fs.writeFileSync(path.join(badCliDir, 'companion.js'), 'tampered');
    assert.throws(
      () => execFileSync(process.execPath, ['scripts/fetch-nox.ts', `--from-dir=${badCliDir}`], { stdio: 'pipe' }),
      'strict CLI must parse --from-dir=value and exit non-zero on tampered bytes',
    );
    assert.throws(
      () => execFileSync(process.execPath, ['scripts/fetch-nox.ts', '--check-only=true'], { stdio: 'pipe' }),
      'strict CLI must reject unknown or malformed flags instead of falling into dev mode',
    );
  } finally {
    if (previousGhToken === undefined) delete process.env.GH_TOKEN;
    if (previousGhToken !== undefined) process.env.GH_TOKEN = previousGhToken;
    if (previousGithubToken === undefined) delete process.env.GITHUB_TOKEN;
    if (previousGithubToken !== undefined) process.env.GITHUB_TOKEN = previousGithubToken;
    await localServer.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
