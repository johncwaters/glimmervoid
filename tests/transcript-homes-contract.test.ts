import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import nodeFsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createUsageScanner } from '../server/usage/usage-scanner.ts';
import { isPathInside } from '../shared/paths.ts';
import { isolateTranscriptHomes } from './helpers/transcript-homes.ts';

function fileSystemRecordingEveryPath(touchedPaths: string[]): typeof nodeFsPromises {
  return new Proxy(nodeFsPromises, {
    get(target, property, receiver) {
      const member = Reflect.get(target, property, receiver);
      if (typeof member !== 'function') return member;
      return (...callArguments: unknown[]) => {
        if (typeof callArguments[0] === 'string') touchedPaths.push(path.resolve(callArguments[0]));
        return member.apply(target, callArguments);
      };
    },
  });
}

test('the usage scan under isolated transcript homes touches nothing outside the isolation folder', async (testContext) => {
  const realHome = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-real-home-'));
  const isolationFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-transcript-isolation-'));
  testContext.after(() => {
    fs.rmSync(realHome, { recursive: true, force: true });
    fs.rmSync(isolationFolder, { recursive: true, force: true });
  });
  const scanEnvironment: NodeJS.ProcessEnv = { HOME: realHome };
  isolateTranscriptHomes(isolationFolder, scanEnvironment);
  const touchedPaths: string[] = [];

  const scanner = createUsageScanner({ env: scanEnvironment, homeDir: realHome, fsPromises: fileSystemRecordingEveryPath(touchedPaths) });
  await scanner.runPass({ force: true });

  assert.ok(touchedPaths.length > 0, 'the scan never reached the file system');
  assert.deepEqual(touchedPaths.filter((touchedPath) => !isPathInside(isolationFolder, touchedPath)), []);
});
