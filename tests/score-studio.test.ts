import './helpers/isolate-home.ts';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { z } from 'zod';

const moduleExports: unknown = await import(
  new URL('../examples/packs/score-studio/skills/open-score/serve.mjs', import.meta.url).href
);
assert.ok(moduleExports && typeof moduleExports === 'object' && 'serve' in moduleExports);
function isServe(
  candidate: unknown,
): candidate is (folder: string, draft: undefined, notify: () => Promise<void>) => Promise<unknown> {
  return typeof candidate === 'function';
}
assert.ok(isServe(moduleExports.serve));
const { serve } = moduleExports;
const change = z.object({ tick: z.number() });
const revision = z.object({ revision: z.number() });
const boot = z.object({
  shared: revision.extend({ token: z.string(), notified: z.boolean(), notes: z.array(z.unknown()) }),
});
const savedDraft = z.object({
  changeCount: z.number(),
  midi: z.string(),
  changed: z.array(z.object({ before: change, after: change })),
});
const score = {
  title: 'Fixture',
  ppq: 480,
  tempo: 90,
  bars: [{ name: 'Opening', beats: 3, unit: 8 }],
  tracks: [{ name: 'Keys', color: '#abcdef', channel: 0, program: 0, voice: 'piano' }],
  notes: [{ id: 1, track: 0, tick: 0, length: 240, pitch: 60, velocity: 64 }],
};

test('Display opens an independent score, seeks the movie and persists MIDI across competing previews', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'score-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [file, contents] of Object.entries({
    'score.json': JSON.stringify(score),
    'samples.json': '{"60":[44100,1,"AAA="]}',
    'layout.json': '[{"system":0,"viewBox":[0,0,20,10],"x":0,"x2":20,"y":0,"base":10,"beats":[[0,0]]}]',
    'staves.svg': '<svg><g class="system"/></svg>',
    'clip.webm': 'movie',
  }))
    await writeFile(join(dir, file), contents);
  let notices = 0;
  const noticesSent = new EventEmitter();
  const started = once(noticesSent, 'started');
  async function launch() {
    const server: unknown = await serve(dir, undefined, async () => {
      notices++;
      noticesSent.emit('started');
      await once(noticesSent, 'delivered');
    });
    assert.ok(server instanceof Server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => {
      server.close();
    });
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    return (path: string, body?: unknown) =>
      fetch('http://127.0.0.1:' + addr.port + '/preview/' + path, {
        headers: { 'x-forwarded-prefix': '/preview', ...(path === 'movie' ? { range: 'bytes=1-3' } : {}) },
        ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
      });
  }
  const [request, other] = await Promise.all([launch(), launch()]);
  assert.match(await (await request('')).text(), /start.mjs/);
  assert.deepEqual(await (await request('bank/original')).json(), { '60': [44100, 1, 'AAA='] });
  assert.equal((await request('bank/grand')).status, 404);
  assert.equal((await request('.score-studio/current.json')).status, 404);
  const range = await request('movie');
  assert.equal(range.status, 206);
  assert.equal(await range.text(), 'ovi');
  const { shared } = boot.parse(await (await request('boot')).json());
  const peer = boot.parse(await (await other('boot')).json());
  const notes = [{ ...score.notes[0], pitch: 65, tick: 120 }];
  assert.equal((await request('draft', { ...shared, token: 'bad', notes })).status, 403);
  const saved = await request('draft', { ...shared, notes });
  assert.equal(revision.parse(await saved.json()).revision, 2);
  assert.equal((await other('draft', peer.shared)).status, 409);
  assert.equal((await request('notify', shared)).status, 409);
  const pending = request('notify', { token: shared.token, revision: 2 });
  await started;
  assert.equal(boot.parse(await (await request('boot')).json()).shared.notified, false);
  noticesSent.emit('delivered');
  assert.equal((await pending).status, 200);
  assert.equal(boot.parse(await (await request('boot')).json()).shared.notified, true);
  assert.equal((await request('notify', { token: shared.token, revision: 2 })).status, 200);
  assert.equal(notices, 1);
  const reopened = await launch();
  assert.deepEqual(boot.parse(await (await reopened('boot')).json()).shared.notes, notes);
  const folder = join(dir, '.score-studio');
  const draft = savedDraft.parse(JSON.parse(await readFile(join(folder, 'current.json'), 'utf8')));
  assert.equal(draft.changeCount, 1);
  assert.equal(draft.changed[0].before.tick, 0);
  assert.equal(draft.changed[0].after.tick, 120);
  const midi = await readFile(join(folder, draft.midi));
  assert.equal(midi.toString('ascii', 0, 4), 'MThd');
  assert.ok(midi.includes(Buffer.from([120, 144, 65, 64])));
  assert.equal(
    savedDraft.parse(JSON.parse(await readFile(join(folder, 'revisions/1.json'), 'utf8'))).changeCount,
    0,
  );
  await writeFile(join(dir, 'score.json'), JSON.stringify({ ...score, title: 'Different' }));
  await assert.rejects(launch, /does not match/);
});
