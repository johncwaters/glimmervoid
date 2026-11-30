import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import express from 'express';
import type { Express, Request, Response } from 'express';

import { execFileAsync } from '../child-process-safe.ts';
import { createSerialQueue } from '../spawn-gate.ts';
import { headlessBrowserPathsFor } from '../core/open-launch-core.ts';
import { BOARD_PAGE_ENTRY_PATH, BOARD_PAGE_PARAMS_MESSAGE, BOARD_PAGE_TUNED_QUERY } from '../../shared/contracts/whiteboard.ts';
import type { DialValue } from '../../shared/contracts/whiteboard.ts';
import { errorMessage } from '../../shared/text.ts';

const PAGE_DRAW_TIMEOUT_MS = 15_000;
const PAGE_SCRIPT_BUDGET_MS = 3_000;
const PROFILE_PREFIX = 'glimmervoid-page-drawing-';
const DRAWING_HOST = 'glimmervoid-drawing.invalid';
const PAGE_FOLDER = 'page';
const LOOPBACK_HOST = '127.0.0.1';
const BOARD_BACKGROUND_COLOR = '#15131b';

type PageFileServer = (request: Request, response: Response, assetId: string, memberPath: string) => void;

interface PageDrawing {
  assetId: string;
  dialValues: Readonly<Record<string, DialValue>>;
  screenshotPath: string;
  widthPx: number;
  heightPx: number;
}

type PageDrawer = (drawing: PageDrawing) => Promise<boolean>;

async function firstInstalledBrowserPath(): Promise<string | null> {
  const candidates = headlessBrowserPathsFor({ platform: process.platform, env: process.env, homeDir: os.homedir() });
  for (const candidate of candidates) {
    const isRunnable = await fsp.access(candidate, fs.constants.X_OK).then(() => true, () => false);
    if (isRunnable) return candidate;
  }
  return null;
}

function scriptSafeJson(value: unknown): string {
  return JSON.stringify(value).replaceAll('<', '\\u003c');
}

function tuningPageOf(dialValues: Readonly<Record<string, DialValue>>): string {
  const pageUrl = `/${PAGE_FOLDER}/${BOARD_PAGE_ENTRY_PATH}?${BOARD_PAGE_TUNED_QUERY}`;
  const paramsMessage = scriptSafeJson({ type: BOARD_PAGE_PARAMS_MESSAGE, values: dialValues });
  return `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;height:100%;background:${BOARD_BACKGROUND_COLOR}}iframe{display:block;border:0;width:100%;height:100%}</style></head><body><iframe sandbox="allow-scripts" src="${pageUrl}"></iframe><script>var frame=document.querySelector("iframe");frame.addEventListener("load",function(){frame.contentWindow.postMessage(${paramsMessage},"*")});</script></body></html>`;
}

function drawingHostPathOf(requestUrl: string | undefined): string | null {
  const absoluteUrl = requestUrl ?? '';
  if (!URL.canParse(absoluteUrl)) return null;
  const parsed = new URL(absoluteUrl);
  if (parsed.protocol !== 'http:' || parsed.host !== DRAWING_HOST) return null;
  return `${parsed.pathname}${parsed.search}`;
}

function onePageApp(servePageFile: PageFileServer, assetId: string, tuningPage: string): Express {
  const app = express();
  app.get('/', (_request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.type('html').send(tuningPage);
  });
  app.get(`/${PAGE_FOLDER}/*memberPath`, (request, response) => {
    const memberPath = Array.isArray(request.params.memberPath) ? request.params.memberPath.join('/') : '';
    servePageFile(request, response, assetId, memberPath);
  });
  app.use((_request, response) => {
    response.status(404).end();
  });
  return app;
}

async function startOnePageProxy(app: Express): Promise<http.Server> {
  const server = http.createServer((request, response) => {
    const pathOnDrawingHost = drawingHostPathOf(request.url);
    if (pathOnDrawingHost === null) {
      response.writeHead(403).end();
      return;
    }
    request.url = pathOnDrawingHost;
    app(request, response);
  });
  server.on('connect', (_request, socket) => {
    socket.destroy();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, LOOPBACK_HOST, () => resolve());
  });
  return server;
}

function headlessScreenshotArgs({ profileDir, proxyPort, screenshotPath, widthPx, heightPx }: { profileDir: string; proxyPort: number; screenshotPath: string; widthPx: number; heightPx: number }): string[] {
  return [
    '--headless=new',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-sync',
    '--disable-background-networking',
    '--disable-component-update',
    '--mute-audio',
    '--hide-scrollbars',
    `--proxy-server=http://${LOOPBACK_HOST}:${proxyPort}`,
    '--proxy-bypass-list=<-loopback>',
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    `--user-data-dir=${profileDir}`,
    `--window-size=${Math.round(widthPx)},${Math.round(heightPx)}`,
    `--virtual-time-budget=${PAGE_SCRIPT_BUDGET_MS}`,
    `--screenshot=${screenshotPath}`,
    `http://${DRAWING_HOST}/`,
  ];
}

function createPageDrawer({ servePageFile, logger = console }: { servePageFile: PageFileServer; logger?: Pick<Console, 'warn'> }): PageDrawer {
  const queue = createSerialQueue();
  let browserPathLookup: Promise<string | null> | null = null;
  const installedBrowserPath = (): Promise<string | null> => {
    browserPathLookup ??= firstInstalledBrowserPath();
    return browserPathLookup;
  };

  async function drawPage({ assetId, dialValues, screenshotPath, widthPx, heightPx }: PageDrawing): Promise<boolean> {
    const browserPath = await installedBrowserPath();
    if (browserPath === null) return false;
    const proxy = await startOnePageProxy(onePageApp(servePageFile, assetId, tuningPageOf(dialValues)));
    const profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), PROFILE_PREFIX));
    const args = headlessScreenshotArgs({ profileDir, proxyPort: (proxy.address() as AddressInfo).port, screenshotPath, widthPx, heightPx });
    const runError = await execFileAsync(browserPath, args, { timeout: PAGE_DRAW_TIMEOUT_MS, windowsHide: true }).then(() => null, (error: unknown) => errorMessage(error));
    proxy.closeAllConnections();
    proxy.close();
    await fsp.rm(profileDir, { recursive: true, force: true }).catch(() => {});
    const isDrawn = runError === null && await fsp.stat(screenshotPath).then((stats) => stats.size > 0, () => false);
    if (!isDrawn) logger.warn(`[whiteboard] page ${assetId} could not be drawn for a board picture: ${runError ?? 'the browser wrote no screenshot'}`);
    return isDrawn;
  }

  return (drawing) => queue.run(() => drawPage(drawing));
}

export { createPageDrawer };
export type { PageDrawer, PageFileServer };
