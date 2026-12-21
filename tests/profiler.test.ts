import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import Pyroscope from '@pyroscope/nodejs';
import { startProfiler } from '../server/profiler.ts';

test('the profiler pushes its profiles to the Pyroscope URL as service glimmervoid', async () => {
  const ingestedNames: string[] = [];
  const pyroscopeStub = http.createServer((request, response) => {
    const ingestUrl = new URL(request.url ?? '', 'http://127.0.0.1');
    if (request.method === 'POST' && ingestUrl.pathname === '/ingest') ingestedNames.push(ingestUrl.searchParams.get('name') ?? '');
    request.resume();
    request.on('end', () => response.end());
  });
  await new Promise<void>((resolve) => pyroscopeStub.listen(0, '127.0.0.1', resolve));
  try {
    startProfiler(`http://127.0.0.1:${(pyroscopeStub.address() as AddressInfo).port}`);
    const busyUntil = Date.now() + 200;
    while (Date.now() < busyUntil) JSON.stringify({ busyUntil });
    await Pyroscope.stop();
  } finally {
    pyroscopeStub.close();
  }
  assert.deepEqual(ingestedNames.map((name) => name.split('{')[0]), ['glimmervoid']);
});
