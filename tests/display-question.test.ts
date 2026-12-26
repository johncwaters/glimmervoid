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

      const componentsRequest = AgentDisplayRequest.parse({
        command: 'show',
        title: 'Release prep',
        root: 'stack',
        elements: {
          stack: { type: 'stack', children: ['meta', 'gate', 'steps', 'ro', 'cfg'] },
          meta: { type: 'kv', title: 'Context', rows: [{ key: 'Branch', value: 'main', copyable: true }] },
          gate: { type: 'confirm', title: 'Prune branches', prompt: 'Delete 12 merged branches?', confirmLabel: 'Delete branches', cancelLabel: 'Keep all', tone: 'bad' },
          steps: { type: 'checklist', title: 'Preflight', interactive: true, items: [{ id: 'a', label: 'Run tests', status: 'done' }, { id: 'b', label: 'Tag release', status: 'todo' }] },
          ro: { type: 'checklist', interactive: false, items: [{ id: 'x', label: 'Read only', status: 'todo' }] },
          cfg: {
            type: 'form',
            title: 'Release config',
            fields: [
              { name: 'tag', kind: 'text', label: 'Tag', required: true },
              { name: 'retries', kind: 'number', label: 'Retries', min: 1, max: 5 },
              { name: 'env', kind: 'select', label: 'Env', options: ['staging', 'prod'], required: true },
              { name: 'dry', kind: 'toggle', label: 'Dry run' },
            ],
          },
        },
      });
      const shownComponents = await displays.handle({ id: 'sess-1', cwd: folder }, componentsRequest);
      assert.equal(shownComponents.ok, true);

      const confirmResult = displays.submitElement('sess-1', 'gate', { kind: 'confirm', confirmed: true }, (format) => {
        delivered.push(format(['secret-val']));
        return { ok: true };
      });
      assert.deepEqual(confirmResult, { ok: true });
      assert.match(delivered[1] ?? '', /Display confirm \(Prune branches\): Delete branches/);

      const duplicateConfirm = displays.submitElement('sess-1', 'gate', { kind: 'confirm', confirmed: false }, () => ({ ok: true }));
      assert.deepEqual(duplicateConfirm, { ok: false, error: 'This confirmation has already been answered' });

      const roResult = displays.submitElement('sess-1', 'ro', { kind: 'checklist', checkedIds: ['x'] }, () => ({ ok: true }));
      assert.deepEqual(roResult, { ok: false, error: 'That checklist is read-only' });

      const checkResult = displays.submitElement('sess-1', 'steps', { kind: 'checklist', checkedIds: ['a', 'b'] }, (format) => {
        delivered.push(format([]));
        return { ok: true };
      });
      assert.deepEqual(checkResult, { ok: true });
      assert.match(delivered[2] ?? '', /Display checklist \(Preflight\): 2\/2 checked \(Run tests, Tag release\)/);

      const badForm = displays.submitElement('sess-1', 'cfg', { kind: 'form', values: { tag: '', retries: 9, env: 'prod', dry: true } }, () => ({ ok: true }));
      assert.equal(badForm.ok, false);

      const goodForm = displays.submitElement('sess-1', 'cfg', { kind: 'form', values: { tag: 'v1.2.3 secret-val', retries: 3, env: 'prod', dry: false } }, (format) => {
        delivered.push(format(['secret-val']));
        return { ok: true };
      });
      assert.deepEqual(goodForm, { ok: true });
      assert.ok(!(delivered[3] ?? '').includes('secret-val'));
      assert.match(delivered[3] ?? '', /Display form \(Release config\):\n- Tag: v1\.2\.3 .+\n- Retries: 3\n- Env: prod\n- Dry run: false/);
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
