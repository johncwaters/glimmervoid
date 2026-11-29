import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { createPinnedArchiveStore } from '../server/pinned-archive.ts';
import { closeServer, listenOnLoopback } from './helpers/http-server.ts';

const FIXTURE_SCRIPT = '#!/bin/sh\necho fixture-tool\n';
const ASSET_NAME = 'fixture-tool.tar.gz';
const EXECUTABLE_FILE_NAME = process.platform === 'win32' ? 'fixture-tool.exe' : 'fixture-tool';

async function servedFixtureArchive(testContext: test.TestContext) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-pinned-archive-'));
  testContext.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const contentDir = path.join(workDir, 'content');
  fs.mkdirSync(contentDir);
  fs.writeFileSync(path.join(contentDir, EXECUTABLE_FILE_NAME), FIXTURE_SCRIPT, { mode: 0o644 });
  const assetPath = path.join(workDir, ASSET_NAME);
  execFileSync('tar', ['-czf', assetPath, '-C', contentDir, EXECUTABLE_FILE_NAME]);
  const assetBytes = fs.readFileSync(assetPath);
  const requestedPaths: string[] = [];
  const server = http.createServer((request, response) => {
    requestedPaths.push(request.url ?? '');
    if (request.url !== `/releases/${ASSET_NAME}`) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { 'content-type': 'application/gzip' }).end(assetBytes);
  });
  const port = await listenOnLoopback(server);
  testContext.after(() => closeServer(server));
  const origin = `http://127.0.0.1:${port}/`;
  const actualSha256 = crypto.createHash('sha256').update(assetBytes).digest('hex');
  const archiveWithPin = (pinnedAsset: { sha256: string; bytes?: number }) => ({
    name: 'fixture-tool',
    version: 'v1.0.0',
    urlPrefix: `${origin}releases/`,
    executable: 'fixture-tool',
    assetByHost: { [`${process.platform}-${process.arch}`]: { asset: ASSET_NAME, ...pinnedAsset } },
  });
  return {
    rootDir: path.join(workDir, 'store'),
    origin,
    requestedPaths,
    pinnedArchive: archiveWithPin({ sha256: actualSha256 }),
    wronglyPinnedArchive: archiveWithPin({ sha256: '0'.repeat(64) }),
    undersizedArchive: archiveWithPin({ sha256: actualSha256, bytes: 16 }),
  };
}

test('ensure downloads, verifies and unpacks the archive once, and a ready archive is found again without a request', async (testContext) => {
  const fixture = await servedFixtureArchive(testContext);
  const store = createPinnedArchiveStore(fixture.rootDir, { allowedUrlPrefixes: [fixture.origin] });

  const [firstOutcome, concurrentOutcome] = await Promise.all([store.ensure(fixture.pinnedArchive, { deadlineMs: 10_000 }), store.ensure(fixture.pinnedArchive, { deadlineMs: 10_000 })]);

  assert.ok(firstOutcome.ok, firstOutcome.ok ? '' : firstOutcome.reason);
  assert.deepEqual(concurrentOutcome, firstOutcome);
  assert.equal(fixture.requestedPaths.length, 1);
  assert.equal(fs.readFileSync(firstOutcome.executablePath, 'utf8'), FIXTURE_SCRIPT);
  fs.accessSync(firstOutcome.executablePath, fs.constants.X_OK);
  assert.equal(store.readyExecutablePath(fixture.pinnedArchive), firstOutcome.executablePath);

  const restartedStore = createPinnedArchiveStore(fixture.rootDir, { allowedUrlPrefixes: [fixture.origin] });
  assert.deepEqual(await restartedStore.ensure(fixture.pinnedArchive, { deadlineMs: 10_000 }), firstOutcome);
  assert.equal(fixture.requestedPaths.length, 1);
});

test('an archive whose digest differs from its pin is refused, leaving nothing unpacked, no ready folder and an empty staging folder', async (testContext) => {
  const fixture = await servedFixtureArchive(testContext);
  const store = createPinnedArchiveStore(fixture.rootDir, { allowedUrlPrefixes: [fixture.origin] });

  const outcome = await store.ensure(fixture.wronglyPinnedArchive, { deadlineMs: 10_000 });

  assert.equal(outcome.ok, false);
  assert.match(outcome.ok ? '' : outcome.reason, new RegExp(`has sha256 [0-9a-f]{64}, pinned ${'0'.repeat(64)}`));
  assert.equal(fixture.requestedPaths.length, 1);
  assert.equal(store.readyExecutablePath(fixture.wronglyPinnedArchive), null);
  assert.equal(fs.existsSync(path.join(fixture.rootDir, 'fixture-tool')), false);
  assert.deepEqual(fs.readdirSync(path.join(fixture.rootDir, '.staging')), []);
});

test('an archive larger than its byte ceiling is refused mid-download, leaving nothing unpacked and no staging file', async (testContext) => {
  const fixture = await servedFixtureArchive(testContext);
  const store = createPinnedArchiveStore(fixture.rootDir, { allowedUrlPrefixes: [fixture.origin] });

  const outcome = await store.ensure(fixture.undersizedArchive, { deadlineMs: 10_000 });

  assert.equal(outcome.ok, false);
  assert.match(outcome.ok ? '' : outcome.reason, /more than the ceiling of 16 bytes arrived/);
  assert.equal(store.readyExecutablePath(fixture.undersizedArchive), null);
  assert.equal(fs.existsSync(path.join(fixture.rootDir, 'fixture-tool')), false);
  assert.deepEqual(fs.readdirSync(path.join(fixture.rootDir, '.staging')), []);
});
