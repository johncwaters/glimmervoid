import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';

import {
  BRACKETED_PASTE_END,
  BRACKETED_PASTE_START,
  LARGE_PASTE_FILENAME,
  LARGE_PASTE_MIME_TYPE,
  LARGE_PASTE_THRESHOLD_CHARS,
  MAX_TERMINAL_INPUT_CHUNK_CHARS,
  createTerminalInputQueue,
  dropUnsentSubmitOnlyEntries,
  enqueueTerminalInput,
  formatLargePasteNotice,
  isOversizedPasteText,
  isSubmitOnlyQueuedInput,
  stripBracketedPaste,
  stripTrailingSubmitFromUnsentEntries,
  takeUnsentEntries,
  unwrapTerminalPaste,
} from '../public/session-card/terminal-input-core.ts';
import { formatDeliveredUploadPath } from '../server/core/upload-core.ts';
import { createBackend } from '../server/backend/backend.ts';
import { glimmervoidStatePath } from '../server/glimmervoid-state.ts';
import type { Session } from '../session/sessions.ts';
import { capturingPty } from './helpers/fake-pty.ts';
import { boundPort, closeServer, listenOnLoopback } from './helpers/http-server.ts';
import type { Backend } from './helpers/lanes.ts';
import { settleBackendShutdown } from './helpers/lanes.ts';

const SESSION_ID = 'a0000000-0000-4000-8000-000000000042';

function restoreConfigEnv(previousConfigPath: string | undefined): void {
  if (previousConfigPath === undefined) {
    delete process.env.GLIMMERVOID_CONFIG;
    return;
  }
  process.env.GLIMMERVOID_CONFIG = previousConfigPath;
}

test('isOversizedPasteText reserves room for bracketed paste framing under the 16384-char limit', () => {
  assert.equal(
    LARGE_PASTE_THRESHOLD_CHARS,
    MAX_TERMINAL_INPUT_CHUNK_CHARS - BRACKETED_PASTE_START.length - BRACKETED_PASTE_END.length,
  );
  assert.equal(isOversizedPasteText(''), false);
  assert.equal(isOversizedPasteText('a'.repeat(LARGE_PASTE_THRESHOLD_CHARS)), false);
  assert.equal(isOversizedPasteText('a'.repeat(LARGE_PASTE_THRESHOLD_CHARS + 1)), true);
  assert.equal(isOversizedPasteText('a'.repeat(MAX_TERMINAL_INPUT_CHUNK_CHARS + 1)), true);
});

test('stripBracketedPaste unwraps only complete bracketed paste envelopes', () => {
  const html = '<html><body><div>hello</div></body></html>';
  assert.equal(stripBracketedPaste(`${BRACKETED_PASTE_START}${html}${BRACKETED_PASTE_END}`), html);
  assert.equal(stripBracketedPaste(html), html);
  assert.equal(stripBracketedPaste(`${BRACKETED_PASTE_START}${html}`), `${BRACKETED_PASTE_START}${html}`);
  assert.equal(stripBracketedPaste(`${html}${BRACKETED_PASTE_END}`), `${html}${BRACKETED_PASTE_END}`);
});

test('unwrapTerminalPaste unwraps bracketed paste and restores LF line endings from xterm CR output', () => {
  assert.equal(
    unwrapTerminalPaste(`${BRACKETED_PASTE_START}<div>\r  <p>one</p>\r\n  <p>two</p>\r</div>${BRACKETED_PASTE_END}`),
    '<div>\n  <p>one</p>\n  <p>two</p>\n</div>',
  );
  assert.equal(unwrapTerminalPaste('line1\rline2\rline3'), 'line1\nline2\nline3');
});

test('isSubmitOnlyQueuedInput distinguishes bare Enter presses from typed follow-up text', () => {
  assert.equal(isSubmitOnlyQueuedInput([]), false);
  assert.equal(isSubmitOnlyQueuedInput([{ bytes: '\r' }]), true);
  assert.equal(isSubmitOnlyQueuedInput([{ bytes: ' ' }, { bytes: '\r\n' }]), true);
  assert.equal(isSubmitOnlyQueuedInput([{ bytes: 'explain this' }, { bytes: '\r' }]), false);
});

test('dropUnsentSubmitOnlyEntries drops held Enter while preserving already-sent unacked pre-paste input', () => {
  const queue = createTerminalInputQueue('client-1');
  enqueueTerminalInput(queue, 'review this: ', 16);
  takeUnsentEntries(queue, 1);
  enqueueTerminalInput(queue, '\r', 16);

  assert.equal(dropUnsentSubmitOnlyEntries(queue), true);
  assert.deepEqual(queue.entries.map((entry) => entry.bytes), ['review this: ']);
  assert.equal(queue.entries[0].sentOnSocketId, 1);

  enqueueTerminalInput(queue, 'more context', 16);
  enqueueTerminalInput(queue, '\r', 16);
  assert.equal(dropUnsentSubmitOnlyEntries(queue), false);
  assert.deepEqual(queue.entries.map((entry) => entry.bytes), ['review this: ', 'more context', '\r']);
});

test('stripTrailingSubmitFromUnsentEntries keeps follow-up text unsubmitted and drops net-empty backspace+Enter', () => {
  const followUpQueue = createTerminalInputQueue('client-2');
  enqueueTerminalInput(followUpQueue, 'explain this\r', 16);
  assert.equal(stripTrailingSubmitFromUnsentEntries(followUpQueue), true);
  assert.deepEqual(followUpQueue.entries.map((entry) => entry.bytes), ['explain this']);

  const netEmptyQueue = createTerminalInputQueue('client-3');
  enqueueTerminalInput(netEmptyQueue, 'x', 16);
  enqueueTerminalInput(netEmptyQueue, '\x7f', 16);
  enqueueTerminalInput(netEmptyQueue, '\r', 16);
  assert.equal(stripTrailingSubmitFromUnsentEntries(netEmptyQueue), true);
  assert.deepEqual(netEmptyQueue.entries, []);

  const trailingSpaceQueue = createTerminalInputQueue('client-4');
  enqueueTerminalInput(trailingSpaceQueue, 'review this', 16);
  enqueueTerminalInput(trailingSpaceQueue, '\r', 16);
  enqueueTerminalInput(trailingSpaceQueue, ' ', 16);
  assert.equal(stripTrailingSubmitFromUnsentEntries(trailingSpaceQueue), true);
  assert.deepEqual(trailingSpaceQueue.entries.map((entry) => entry.bytes), ['review this', ' ']);

  const altEnterQueue = createTerminalInputQueue('client-5');
  enqueueTerminalInput(altEnterQueue, 'line 1', 16);
  enqueueTerminalInput(altEnterQueue, '\x1b\r', 16);
  assert.equal(stripTrailingSubmitFromUnsentEntries(altEnterQueue), false);
  assert.deepEqual(altEnterQueue.entries.map((entry) => entry.bytes), ['line 1', '\x1b\r']);
});

test('formatDeliveredUploadPath quotes paths containing spaces without altering normal paths', () => {
  assert.equal(formatDeliveredUploadPath('/home/user/.glimmervoid/uploads/a/file.txt', 'linux'), '/home/user/.glimmervoid/uploads/a/file.txt');
  assert.equal(formatDeliveredUploadPath('/Users/Jane Doe/.glimmervoid/uploads/a/file.txt', 'darwin'), "'/Users/Jane Doe/.glimmervoid/uploads/a/file.txt'");
  assert.equal(formatDeliveredUploadPath('C:\\Users\\Jane\\.glimmervoid\\uploads\\a\\file.txt', 'win32'), 'C:\\Users\\Jane\\.glimmervoid\\uploads\\a\\file.txt');
  assert.equal(formatDeliveredUploadPath('C:\\Users\\Jane Doe\\.glimmervoid\\uploads\\a\\file.txt', 'win32'), '"C:\\Users\\Jane Doe\\.glimmervoid\\uploads\\a\\file.txt"');
});

test('formatLargePasteNotice reports KB and MB sizes cleanly', () => {
  assert.equal(formatLargePasteNotice(200), 'Large paste (1 KB) saved to a file and inserted as a path.');
  assert.equal(formatLargePasteNotice(24 * 1024), 'Large paste (24 KB) saved to a file and inserted as a path.');
  assert.equal(formatLargePasteNotice(1.5 * 1024 * 1024), 'Large paste (1.5 MB) saved to a file and inserted as a path.');
});

test('uploading an oversized HTML paste as pasted.txt writes it to session uploads and delivers its path to the PTY', async () => {
  const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-large-paste-'));
  const projectDirectory = path.join(tempDirectory, 'project');
  fs.mkdirSync(projectDirectory);
  const configFilePath = path.join(tempDirectory, 'config.json');
  fs.writeFileSync(
    configFilePath,
    JSON.stringify({ projects: [{ id: SESSION_ID, name: 'paste-target', path: projectDirectory }], teams: [], repoRoots: [] }, null, 2),
    'utf8',
  );
  const previousConfigPath = process.env.GLIMMERVOID_CONFIG;
  process.env.GLIMMERVOID_CONFIG = configFilePath;

  const clientDirectory = path.join(tempDirectory, 'client');
  fs.mkdirSync(clientDirectory, { recursive: true });
  const server: Server = http.createServer();
  const backend: Backend = createBackend(server, { staticDir: clientDirectory });
  server.on('request', backend.app);
  await listenOnLoopback(server);

  const ptyWrites: string[] = [];
  try {
    const session = backend.getSession(SESSION_ID) as Session;
    assert.ok(session);
    session.ptyProcess = capturingPty(ptyWrites);
    session._ptyAlive = true;

    const largeHtml = `<!doctype html><html><body>${'<section><p>Large pasted HTML block</p></section>\n'.repeat(600)}</body></html>`;
    assert.equal(isOversizedPasteText(largeHtml), true);

    const response = await fetch(`http://127.0.0.1:${boundPort(server)}/upload/${SESSION_ID}`, {
      method: 'POST',
      headers: {
        'content-type': LARGE_PASTE_MIME_TYPE,
        'x-glimmervoid-upload-name': encodeURIComponent(LARGE_PASTE_FILENAME),
      },
      body: largeHtml,
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as { ok: boolean; path: string };
    assert.equal(body.ok, true);
    assert.ok(body.path.startsWith(path.join(glimmervoidStatePath('uploads'), SESSION_ID)));
    assert.ok(body.path.endsWith('.txt'));
    assert.equal(fs.readFileSync(body.path, 'utf8'), largeHtml);
    assert.equal(ptyWrites.join(''), `${BRACKETED_PASTE_START}${body.path} ${BRACKETED_PASTE_END}`);
  } finally {
    await settleBackendShutdown(backend);
    await closeServer(server);
    restoreConfigEnv(previousConfigPath);
    fs.rmSync(tempDirectory, { recursive: true, force: true });
  }
});
