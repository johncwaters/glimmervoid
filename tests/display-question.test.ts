import './helpers/isolate-home.ts';

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { AgentDisplayRequest } from '../shared/contracts/session-displays.ts';
import { formatDisplayAnswerDelivery } from '../server/core/display-command-core.ts';
import { createSessionDisplays } from '../server/session/session-displays.ts';

describe('display interactive choices', () => {
  it('validates interactive choices, locks on first answer, and rejects duplicate submits', async () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'gv-display-q-'));
    const broadcasts: Record<string, unknown>[] = [];
    const displays = createSessionDisplays({
      broadcastControl: (message) => { broadcasts.push(message); },
      isSessionLive: () => true,
      ingestFile: async () => ({ ok: false, status: 400, error: 'unused' }),
      memberPathsOf: () => [],
      previewBasePathOf: () => '/preview',
      probePreview: async () => null,
      onShownPortsChanged: () => {},
      dashboardOrigin: () => 'http://localhost:3000',
      keptViewsFolder: folder,
      logger: { warn() {} },
      now: () => 10_000,
    });
    try {
      const request = AgentDisplayRequest.parse({
        command: 'show',
        title: 'Branch cleanup',
        root: 'q1',
        elements: {
          q1: {
            type: 'choices',
            prompt: 'How should merged branches be pruned?',
            context: '12 merged branches remain on origin.',
            allowNote: true,
            options: [
              { label: '7-day grace window', detail: 'Keeps recent merges recoverable.', recommended: true },
              { label: 'Delete immediately', detail: 'No stale refs left behind.' },
            ],
          },
        },
      });
      const shown = await displays.handle({ id: 'sess-1', cwd: folder }, request);
      assert.equal(shown.ok, true);

      const failedDelivery = displays.answerChoice('sess-1', 'q1', ['7-day grace window'], 'keep release/*', () => ({ ok: false, error: 'busy' }));
      assert.deepEqual(failedDelivery, { ok: false, error: 'busy' });

      const delivered: string[] = [];
      const answered = displays.answerChoice('sess-1', 'q1', ['7-day grace window'], 'keep release/*', ({ title, prompt }) => {
        delivered.push(formatDisplayAnswerDelivery({ title, prompt, choices: ['7-day grace window'], note: 'keep release/*', deliveredSecretValues: [] }));
        return { ok: true };
      });
      assert.deepEqual(answered, { ok: true });
      assert.equal(delivered.length, 1);
      assert.match(delivered[0] ?? '', /Display answer \(How should merged branches be pruned\?\): 7-day grace window/);
      assert.match(delivered[0] ?? '', /Note: keep release\/\*/);

      const duplicate = displays.answerChoice('sess-1', 'q1', ['Delete immediately'], undefined, () => ({ ok: true }));
      assert.deepEqual(duplicate, { ok: false, error: 'This question has already been answered' });
      assert.ok(broadcasts.length >= 2);
    } finally {
      await displays.stop();
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });

  it('rejects duplicate option labels in choices requests', () => {
    const parsed = AgentDisplayRequest.safeParse({
      command: 'show',
      title: 'Dupes',
      root: 'q1',
      elements: {
        q1: {
          type: 'choices',
          options: [{ label: 'Same' }, { label: 'Same' }],
        },
      },
    });
    assert.equal(parsed.success, false);
  });
});
