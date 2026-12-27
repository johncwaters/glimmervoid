import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { open, readdir } from 'node:fs/promises';
import { join, resolve, extname } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { draftStore, loadProject } from './project.mjs';
async function notifySession(draft, folder) {
  const text =
    'MIDI draft r' +
    draft.revision +
    ' has ' +
    draft.changeCount +
    ' changed notes. Check ' +
    JSON.stringify(join(folder, 'current.json')) +
    ' before working on the score. This is a change notice only.';
  const { stdout } = await promisify(execFile)('glimmervoid', ['wake', 'in', '2s', text], {
    timeout: 9000,
  });
  if (!JSON.parse(stdout).ok) throw Error('Notification unavailable');
}
const types = {
  '.vtt': 'text/vtt',
  '.mjs': 'text/javascript',
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
};
async function sendFile(request, response, file) {
  const handle = await open(file);
  try {
    const { size } = await handle.stat();
    const headers = {
      'Content-Type': types[extname(file).toLowerCase()],
      'Accept-Ranges': 'bytes',
    };
    let start = 0;
    let end = size - 1;
    const range = request.headers.range;
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (match?.[1]) {
        start = Number(match[1]);
        if (match[2]) end = Math.min(end, Number(match[2]));
      }
      if (!match?.[1]) start = Math.max(0, size - Number(match?.[2] || 0));
      if (start > end)
        return response
          .writeHead(416, {
            'Content-Range': 'bytes */' + size,
          })
          .end();
      headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + size;
    }
    response.writeHead(range ? 206 : 200, {
      ...headers,
      'Content-Length': end - start + 1,
    });
    if (request.method === 'HEAD' || size === 0) return response.end();
    await pipeline(
      handle.createReadStream({
        start,
        end,
      }),
      response,
    );
  } finally {
    await handle.close();
  }
}
export async function serve(dir, folder, notify) {
  return new Preview().open(dir, folder, notify);
}
class Preview {
  async open(dir, folder = join(dir, '.score-studio'), notify = notifySession) {
    this.folder = folder;
    this.notify = notify;
    const { project, layout, movie, captions, samples } = await loadProject(dir);
    this.project = project;
    this.layout = layout;
    this.captions = captions;
    this.banks = new Map();
    this.sampleKeys = Object.keys(samples);
    for (const key of this.sampleKeys) {
      const fallback = Number.isInteger(Number(key)) ? 'original' : 'ensemble';
      const bank = key.includes('/') ? key.split('/')[0] : fallback;
      if (!this.banks.has(bank)) this.banks.set(bank, Object.create(null));
      this.banks.get(bank)[key] = samples[key];
    }
    for (const [name, bank] of this.banks) this.banks.set(name, JSON.stringify(bank));
    this.store = await draftStore(this.folder, this.project);
    this.token = randomUUID();
    this.notices = new Map();
    this.delivered = new Set();
    this.files = new Map([
      ['/movie', join(dir, movie)],
      ['/staves.svg', join(dir, 'staves.svg')],
      ['/', join(import.meta.dirname, 'index.html')],
      ['/start.mjs', join(import.meta.dirname, 'start.mjs')],
    ]);
    if (this.captions) this.files.set('/captions.vtt', join(dir, 'captions.vtt'));
    for (const name of await readdir(join(import.meta.dirname, 'components'))) {
      if (/\.(mjs|css)$/.test(name))
        this.files.set('/components/' + name, join(import.meta.dirname, 'components', name));
    }
    this.maxBody = 1024 + this.project.notes.length * 180;
    return createServer((request, response) => {
      this.handleRequest(request, response).catch((error) => {
        console.error('Preview request failed', error);
        response.destroy();
      });
    });
  }
  handleRequest = async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    const reply = (status, payload = {}) =>
      response
        .writeHead(status, {
          'Content-Type': 'application/json',
        })
        .end(JSON.stringify(payload));
    const prefix = request.headers['x-forwarded-prefix'] ?? '';
    const url = request.url.split('?')[0];
    if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(request.headers.host ?? '') || !url.startsWith(prefix + '/'))
      return reply(403);
    const path = url.slice(prefix.length);
    try {
      if (request.method === 'GET' || request.method === 'HEAD')
        return await this.readRoute({
          req: request,
          res: response,
          path,
          prefix,
          reply,
        });
      return await this.writeRoute({
        req: request,
        path,
        prefix,
        reply,
      });
    } catch (error) {
      if (response.destroyed) return;
      console.error('Score request failed', error.message);
      if (response.headersSent) return response.destroy();
      reply(400);
    }
  };
  readRoute = async ({ req: request, res: response, path, prefix, reply }) => {
    if (this.files.has(path)) return await sendFile(request, response, this.files.get(path));
    if (path.startsWith('/bank/')) {
      const encoded = this.banks.get(path.slice(6));
      if (!encoded) return reply(404);
      return response
        .writeHead(200, {
          'Content-Type': 'application/json',
        })
        .end(encoded);
    }
    if (path !== '/boot') return reply(404);
    const { revision, notes } = await this.store.current();
    return reply(200, {
      project: this.project,
      layout: this.layout,
      captions: this.captions,
      sampleKeys: this.sampleKeys,
      shared: {
        token: this.token,
        revision,
        notes,
        canNotify: !!prefix && !!this.notify,
        notified: this.delivered.has(revision),
      },
    });
  };
  writeRoute = async ({ req: request, path, prefix, reply }) => {
    if (request.method !== 'POST' || !['/draft', '/notify'].includes(path)) return reply(404);
    let body = '';
    for await (const chunk of request) {
      body += chunk;
      if (body.length > this.maxBody) return reply(413);
    }
    const payload = JSON.parse(body);
    if (payload.token !== this.token) return reply(403);
    const draft =
      path === '/draft' ? await this.store.save(payload.notes, payload.revision) : await this.store.current();
    if (!draft || (path === '/notify' && payload.revision !== draft.revision)) return reply(409);
    const { revision, changeCount } = draft;
    if (path === '/notify') {
      if (!prefix || !this.notify) return reply(403);
      if (!this.notices.has(revision)) this.notices.set(revision, this.notify(draft, this.folder));
      try {
        await this.notices.get(revision);
        this.delivered.add(revision);
      } catch (error) {
        this.notices.delete(revision);
        console.error('Could not queue draft notice', error.message);
        return reply(503);
      }
    }
    reply(200, {
      revision,
      changeCount,
      notified: this.delivered.has(revision),
    });
  };
}
if (import.meta.main) {
  if (!process.argv[2]) throw Error('Expected a prepared score folder');
  const server = await serve(resolve(process.argv[2]), process.argv[3] ? resolve(process.argv[3]) : undefined);
  server.listen(0, '127.0.0.1', () =>
    console.log(
      JSON.stringify({
        port: server.address().port,
      }),
    ),
  );
}
