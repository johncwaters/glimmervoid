import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { chromium } from 'playwright-core';

interface BenchLongTask {
  duration: number;
  startTime: number;
}

interface BenchControlSocket {
  emitMessage(payload: string): void;
}

interface BenchHook {
  controlSockets: BenchControlSocket[];
  getDataSocketCount(): number;
  longTasks: BenchLongTask[];
}

declare global {
  interface Window {
    __bench?: BenchHook;
  }
}

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const CLIENT_DIR = path.join(REPO_ROOT, 'dist', 'client');
const FIXTURE_DIR = path.join(REPO_ROOT, 'harness', 'browser', 'fixtures', 'gestures');

function logPhase(name: string, startedAtMs: number, extra = '') {
  const elapsedMs = Math.round(performance.now() - startedAtMs);
  const heapMb = (process.memoryUsage().heapUsed / (1024 * 1024)).toFixed(1);
  console.log(`[phase] ${name} elapsed=${elapsedMs}ms heap=${heapMb}MB${extra ? ` ${extra}` : ''}`);
}

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.wasm': 'application/wasm',
  '.task': 'application/octet-stream',
  '.woff2': 'font/woff2',
  '.json': 'application/json',
};

function startStaticServer(): Promise<{ server: http.Server; port: number }> {
  return new Promise((resolve) => {
    const server = http.createServer((request, response) => {
      const urlPath = (request.url ?? '/').split('?')[0] ?? '/';
      if (urlPath === '/control-token' || urlPath === '/api/ws-token' || urlPath === '/ws-token') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ token: 'bench-token' }));
        return;
      }
      if (urlPath === '/custom-sounds') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ sounds: [] }));
        return;
      }
      if (urlPath.startsWith('/__fixtures__/')) {
        const filePath = path.join(FIXTURE_DIR, path.basename(urlPath));
        if (fs.existsSync(filePath)) {
          response.writeHead(200, { 'content-type': 'image/jpeg' });
          fs.createReadStream(filePath).pipe(response);
          return;
        }
      }
      const relativePath = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
      const fullPath = path.join(CLIENT_DIR, relativePath);
      if (!fullPath.startsWith(CLIENT_DIR) || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
        response.writeHead(404);
        response.end('Not found');
        return;
      }
      const extension = path.extname(fullPath);
      response.writeHead(200, { 'content-type': MIME_BY_EXTENSION[extension] ?? 'application/octet-stream' });
      fs.createReadStream(fullPath).pipe(response);
    });
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Expected TCP port for static bench server');
      resolve({ server, port: address.port });
    });
  });
}

function metricMap(metrics: readonly { name: string; value: number }[]): Record<string, number> {
  const mapped: Record<string, number> = {};
  for (const metric of metrics) mapped[metric.name] = metric.value;
  return mapped;
}

function percentile(sortedValues: readonly number[], rank: number): number {
  if (sortedValues.length === 0) return 0;
  const index = Math.min(sortedValues.length - 1, Math.floor((rank / 100) * sortedValues.length));
  return sortedValues[index] ?? 0;
}

async function run() {
  const skipGestures = process.argv.includes('--skip-gestures');
  const runStartedAtMs = performance.now();
  logPhase('start', runStartedAtMs);

  const manifestPath = path.join(CLIENT_DIR, '.vite', 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, { file: string; imports?: string[] }>;
  const visitedChunks = new Set<string>();
  let initialJsRawBytes = 0;
  let initialJsBrotliBytes = 0;
  function walkManifest(key: string) {
    if (visitedChunks.has(key)) return;
    visitedChunks.add(key);
    const entry = manifest[key];
    if (!entry) return;
    const filePath = path.join(CLIENT_DIR, entry.file);
    const rawSize = fs.statSync(filePath).size;
    initialJsRawBytes += rawSize;
    initialJsBrotliBytes += fs.existsSync(`${filePath}.br`) ? fs.statSync(`${filePath}.br`).size : rawSize;
    for (const importedKey of entry.imports ?? []) walkManifest(importedKey);
  }
  walkManifest('index.html');
  logPhase(
    'bundle-audit',
    runStartedAtMs,
    `initialJsChunks=${visitedChunks.size} rawKB=${(initialJsRawBytes / 1024).toFixed(1)} brKB=${(initialJsBrotliBytes / 1024).toFixed(1)}`,
  );

  const { server, port } = await startStaticServer();
  const browser = await chromium.launch({
    headless: true,
    args: ['--enable-unsafe-swiftshader', '--use-gl=angle', '--use-angle=swiftshader'],
  });

  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send('Performance.enable');

    await page.addInitScript(() => {
      const controlSockets: BenchWebSocket[] = [];
      let dataSocketCount = 0;
      const longTasks: { duration: number; startTime: number }[] = [];
      const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          longTasks.push({ duration: entry.duration, startTime: entry.startTime });
        }
      });
      observer.observe({ entryTypes: ['longtask'] });

      class BenchWebSocket extends EventTarget {
        static CONNECTING = 0;
        static OPEN = 1;
        static CLOSING = 2;
        static CLOSED = 3;
        CONNECTING = 0;
        OPEN = 1;
        CLOSING = 2;
        CLOSED = 3;
        readyState = 0;
        url: string;
        binaryType = 'blob';
        bufferedAmount = 0;
        extensions = '';
        protocol = '';
        onopen: ((event: Event) => void) | null = null;
        onmessage: ((event: MessageEvent) => void) | null = null;
        onclose: ((event: CloseEvent) => void) | null = null;
        onerror: ((event: Event) => void) | null = null;
        constructor(url: string) {
          super();
          this.url = String(url);
          const isControl = this.url.includes('/ws/control') || this.url.includes('/control');
          if (isControl) controlSockets.push(this);
          if (!isControl) dataSocketCount += 1;
          queueMicrotask(() => {
            this.readyState = 1;
            const openEvent = new Event('open');
            this.onopen?.(openEvent);
            this.dispatchEvent(openEvent);
          });
        }
        send(_payload: string | ArrayBuffer) {
          return;
        }
        close(code = 1000, reason = '') {
          this.readyState = 3;
          const closeEvent = new CloseEvent('close', { code, reason, wasClean: true });
          this.onclose?.(closeEvent);
          this.dispatchEvent(closeEvent);
        }
        emitMessage(payload: string) {
          const messageEvent = new MessageEvent('message', { data: payload });
          this.onmessage?.(messageEvent);
          this.dispatchEvent(messageEvent);
        }
      }
      window.__bench = {
        controlSockets,
        getDataSocketCount: () => dataSocketCount,
        longTasks,
      };
      Object.defineProperty(window, 'WebSocket', { value: BenchWebSocket, writable: true, configurable: true });
    });

    const bootStartedAtMs = performance.now();
    await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'load' });
    await page.waitForFunction(() => (window.__bench?.controlSockets.length ?? 0) > 0);
    const metricsAfterBoot = metricMap((await cdp.send('Performance.getMetrics')).metrics);
    const bootLongTasks = await page.evaluate(() => {
      const recorded = window.__bench?.longTasks ?? [];
      const summary = {
        count: recorded.length,
        maxMs: Math.round(Math.max(0, ...recorded.map((entry) => entry.duration))),
      };
      recorded.length = 0;
      return summary;
    });
    logPhase(
      'cold-boot',
      bootStartedAtMs,
      `scriptMs=${((metricsAfterBoot.ScriptDuration ?? 0) * 1000).toFixed(1)} layoutMs=${((metricsAfterBoot.LayoutDuration ?? 0) * 1000).toFixed(1)} styleMs=${((metricsAfterBoot.RecalcStyleDuration ?? 0) * 1000).toFixed(1)} nodes=${metricsAfterBoot.Nodes ?? 0} heapMB=${((metricsAfterBoot.JSHeapUsedSize ?? 0) / 1048576).toFixed(1)} longTasks=${bootLongTasks.count}(max=${bootLongTasks.maxMs}ms)`,
    );

    const metricsBeforeSnapshot = metricMap((await cdp.send('Performance.getMetrics')).metrics);
    const snapshotStartedAtMs = performance.now();
    await page.evaluate(async () => {
      const bench = window.__bench;
      if (!bench) throw new Error('missing bench hook');
      const controlSocket = bench.controlSockets[bench.controlSockets.length - 1];
      const now = Date.now();
      const sessions = Array.from({ length: 25 }, (_, index) => ({
        id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
        name: `session-${index + 1}`,
        state: index % 3 === 0 ? 'RUNNING' : index % 3 === 1 ? 'WAITING' : 'IDLE',
        stateSince: now - (index + 1) * 10_000,
        workElapsedMs: index * 5000,
        workSince: index % 3 === 0 ? now - 10_000 : null,
        path: `/tmp/project-${index % 4}`,
        agent: 'claude',
        hasTerminal: true,
        isWorktree: index % 2 === 0,
        dangerouslySkipPermissions: false,
        saneYolo: true,
        taskTitle: `Task ${index + 1}: optimize dashboard hot path`,
        taskTitleIsCustom: false,
        linkedPrs: [],
        attentionNotes: [],
        activeAgents: 0,
        awaitingBackgroundTasks: false,
        mergeStatus: null,
        mergeReason: null,
        failureReason: null,
        planGate: null,
        pendingPromptKind: null,
        usageLimit: null,
        unseenOutcome: null,
        parent: null,
        attentionOwner: 'operator',
        accountId: null,
        isWorkspace: false,
        ephemeral: false,
        resumeSessionId: '',
        worktreeNotice: '',
        effectiveBase: 'main',
        auditLog: [],
      }));
      controlSocket.emitMessage(JSON.stringify({ type: 'snapshot', seq: 1, sessions, serverBuild: 'bench-1' }));
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      await new Promise((resolve) => setTimeout(resolve, 400));
    });
    const metricsAfterSnapshot = metricMap((await cdp.send('Performance.getMetrics')).metrics);
    const snapshotStats = await page.evaluate(() => {
      const bench = window.__bench;
      if (!bench) throw new Error('missing bench hook');
      const recorded = bench.longTasks;
      const summary = {
        dataSockets: bench.getDataSocketCount(),
        longTasks: recorded.length,
        maxLongTaskMs: Math.round(Math.max(0, ...recorded.map((entry) => entry.duration))),
        totalLongTaskMs: Math.round(recorded.reduce((sum, entry) => sum + entry.duration, 0)),
      };
      recorded.length = 0;
      return summary;
    });
    logPhase(
      'snapshot-25-active-sessions',
      snapshotStartedAtMs,
      `scriptMs=${(((metricsAfterSnapshot.ScriptDuration ?? 0) - (metricsBeforeSnapshot.ScriptDuration ?? 0)) * 1000).toFixed(1)} layoutMs=${(((metricsAfterSnapshot.LayoutDuration ?? 0) - (metricsBeforeSnapshot.LayoutDuration ?? 0)) * 1000).toFixed(1)} styleMs=${(((metricsAfterSnapshot.RecalcStyleDuration ?? 0) - (metricsBeforeSnapshot.RecalcStyleDuration ?? 0)) * 1000).toFixed(1)} nodes=${metricsAfterSnapshot.Nodes ?? 0} heapMB=${((metricsAfterSnapshot.JSHeapUsedSize ?? 0) / 1048576).toFixed(1)} dataWs=${snapshotStats.dataSockets} longTasks=${snapshotStats.longTasks}(max=${snapshotStats.maxLongTaskMs}ms,sum=${snapshotStats.totalLongTaskMs}ms)`,
    );

    const metricsBeforeBurst = metricMap((await cdp.send('Performance.getMetrics')).metrics);
    const burstStartedAtMs = performance.now();
    const burstStats = await page.evaluate(async () => {
      const bench = window.__bench;
      if (!bench) throw new Error('missing bench hook');
      const controlSocket = bench.controlSockets[bench.controlSockets.length - 1];
      let mutationCount = 0;
      const mutationObserver = new MutationObserver((records) => { mutationCount += records.length; });
      mutationObserver.observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
      const states = ['RUNNING', 'WAITING', 'IDLE', 'RUNNING'];
      let seq = 2;
      for (let step = 0; step < 120; step += 1) {
        const sessionNumber = (step % 25) + 1;
        const sessionId = `00000000-0000-4000-8000-${String(sessionNumber).padStart(12, '0')}`;
        const state = states[step % states.length];
        controlSocket.emitMessage(JSON.stringify({
          type: 'session-status',
          seq: seq++,
          id: sessionId,
          session: `session-${sessionNumber}`,
          timestamp: Date.now(),
          state,
          stateSince: Date.now(),
          workElapsedMs: step * 1000,
          workSince: state === 'RUNNING' ? Date.now() : null,
        }));
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }
      mutationObserver.disconnect();
      const recorded = bench.longTasks;
      const summary = {
        mutations: mutationCount,
        longTasks: recorded.length,
        maxLongTaskMs: Math.round(Math.max(0, ...recorded.map((entry) => entry.duration))),
      };
      recorded.length = 0;
      return summary;
    });
    const metricsAfterBurst = metricMap((await cdp.send('Performance.getMetrics')).metrics);
    const burstScriptMs = ((metricsAfterBurst.ScriptDuration ?? 0) - (metricsBeforeBurst.ScriptDuration ?? 0)) * 1000;
    logPhase(
      'status-burst-120',
      burstStartedAtMs,
      `scriptMs=${burstScriptMs.toFixed(1)} (${(burstScriptMs / 120).toFixed(2)}ms/msg) layoutMs=${(((metricsAfterBurst.LayoutDuration ?? 0) - (metricsBeforeBurst.LayoutDuration ?? 0)) * 1000).toFixed(1)} styleMs=${(((metricsAfterBurst.RecalcStyleDuration ?? 0) - (metricsBeforeBurst.RecalcStyleDuration ?? 0)) * 1000).toFixed(1)} mutations=${burstStats.mutations} (${(burstStats.mutations / 120).toFixed(1)}/msg) longTasks=${burstStats.longTasks}(max=${burstStats.maxLongTaskMs}ms)`,
    );

    const metricsBeforeSwitch = metricMap((await cdp.send('Performance.getMetrics')).metrics);
    const switchStartedAtMs = performance.now();
    const switchStats = await page.evaluate(async () => {
      const bench = window.__bench;
      if (!bench) throw new Error('missing bench hook');
      const rows = [...document.querySelectorAll<HTMLElement>('.rail-pill, [data-session-id], [data-id].session-row')];
      let switchedCount = 0;
      for (let index = 0; index < Math.min(15, rows.length); index += 1) {
        rows[index].click();
        switchedCount += 1;
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      }
      const recorded = bench.longTasks;
      const summary = {
        switched: switchedCount,
        longTasks: recorded.length,
        maxLongTaskMs: Math.round(Math.max(0, ...recorded.map((entry) => entry.duration))),
      };
      recorded.length = 0;
      return summary;
    });
    const metricsAfterSwitch = metricMap((await cdp.send('Performance.getMetrics')).metrics);
    logPhase(
      'session-switch-15',
      switchStartedAtMs,
      `switched=${switchStats.switched} scriptMs=${(((metricsAfterSwitch.ScriptDuration ?? 0) - (metricsBeforeSwitch.ScriptDuration ?? 0)) * 1000).toFixed(1)} layoutMs=${(((metricsAfterSwitch.LayoutDuration ?? 0) - (metricsBeforeSwitch.LayoutDuration ?? 0)) * 1000).toFixed(1)} styleMs=${(((metricsAfterSwitch.RecalcStyleDuration ?? 0) - (metricsBeforeSwitch.RecalcStyleDuration ?? 0)) * 1000).toFixed(1)} longTasks=${switchStats.longTasks}(max=${switchStats.maxLongTaskMs}ms)`,
    );

    await cdp.send('HeapProfiler.enable');
    await cdp.send('HeapProfiler.collectGarbage');
    const metricsBeforeMemory = metricMap((await cdp.send('Performance.getMetrics')).metrics);
    const memoryStartedAtMs = performance.now();
    await page.evaluate(async () => {
      const bench = window.__bench;
      if (!bench) throw new Error('missing bench hook');
      const controlSocket = bench.controlSockets[bench.controlSockets.length - 1];
      let seq = 1000;
      for (let cycle = 0; cycle < 20; cycle += 1) {
        const sessionId = `00000000-0000-4000-9000-${String(cycle + 1).padStart(12, '0')}`;
        controlSocket.emitMessage(JSON.stringify({
          type: 'session-added',
          seq: seq++,
          id: sessionId,
          session: `temp-${cycle}`,
          name: `temp-${cycle}`,
          state: 'RUNNING',
          stateSince: Date.now(),
          workElapsedMs: 0,
          workSince: Date.now(),
          path: '/tmp/project-0',
          agent: 'claude',
          hasTerminal: true,
          worktree: false,
          isWorktree: false,
          skipPerms: false,
          dangerouslySkipPermissions: false,
          saneYolo: false,
          resumeSessionId: '',
        }));
        await new Promise((resolve) => requestAnimationFrame(resolve));
        controlSocket.emitMessage(JSON.stringify({ type: 'session-removed', seq: seq++, id: sessionId, session: `temp-${cycle}` }));
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    await cdp.send('HeapProfiler.collectGarbage');
    const metricsAfterMemory = metricMap((await cdp.send('Performance.getMetrics')).metrics);
    logPhase(
      'memory-churn-20-sessions',
      memoryStartedAtMs,
      `heapDeltaMB=${(((metricsAfterMemory.JSHeapUsedSize ?? 0) - (metricsBeforeMemory.JSHeapUsedSize ?? 0)) / 1048576).toFixed(2)} nodesDelta=${(metricsAfterMemory.Nodes ?? 0) - (metricsBeforeMemory.Nodes ?? 0)} listenersDelta=${(metricsAfterMemory.JSEventListeners ?? 0) - (metricsBeforeMemory.JSEventListeners ?? 0)}`,
    );

    await context.close();

    if (!skipGestures) {
      const gestureContext = await browser.newContext({ viewport: { width: 800, height: 600 } });
      const gesturePage = await gestureContext.newPage();
      await gesturePage.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded' });
      const workerAsset = fs.readdirSync(path.join(CLIENT_DIR, 'assets')).find((file) => file.startsWith('gesture-worker-') && file.endsWith('.js'));
      if (!workerAsset) throw new Error('gesture-worker asset not found in dist/client/assets');
      const gestureStartedAtMs = performance.now();
      const gestureResult = await gesturePage.evaluate(async (workerFile: string) => {
        async function loadImage(url: string): Promise<HTMLImageElement> {
          const image = new Image();
          image.src = url;
          await image.decode();
          return image;
        }
        const palm = await loadImage('/__fixtures__/palm.jpg');
        const pointing = await loadImage('/__fixtures__/pointing_up.jpg');
        const canvas = document.createElement('canvas');
        canvas.width = 640;
        canvas.height = 480;
        const pen = canvas.getContext('2d');
        if (!pen) throw new Error('2d canvas unavailable');
        const context2d = pen;

        function drawHands(hands: { image: HTMLImageElement; x: number; y: number }[]) {
          context2d.fillStyle = '#777';
          context2d.fillRect(0, 0, 640, 480);
          for (const hand of hands) {
            const scale = Math.min(640 / hand.image.width, 480 / hand.image.height) * 0.5;
            context2d.drawImage(hand.image, 320 + hand.x - (hand.image.width * scale) / 2, 240 + hand.y - (hand.image.height * scale) / 2, hand.image.width * scale, hand.image.height * scale);
          }
        }

        const loadStartedAtMs = performance.now();
        const worker = new Worker(`/assets/${workerFile}`, { type: 'module' });
        await new Promise<void>((resolve, reject) => {
          worker.onmessage = (event) => {
            if (event.data.kind === 'ready') { resolve(); return; }
            if (event.data.kind === 'failed') reject(new Error(event.data.reason));
          };
          worker.onerror = (event) => reject(new Error(event.message));
        });
        const loadMs = performance.now() - loadStartedAtMs;

        let frameAtMs = 100;
        async function measureScenario(label: string, hands: { image: HTMLImageElement; x: number; y: number }[], frameCount: number) {
          drawHands(hands);
          const readTimes: number[] = [];
          let detectedHands = 0;
          for (let frameIndex = 0; frameIndex < frameCount; frameIndex += 1) {
            const bitmap = await createImageBitmap(canvas);
            frameAtMs += 50;
            const reading = await new Promise<{ readMs: number; hands: unknown[] }>((resolve, reject) => {
              worker.onmessage = (event) => {
                if (event.data.kind === 'reading') { resolve(event.data.reading); return; }
                if (event.data.kind === 'failed') reject(new Error(event.data.reason));
              };
              worker.postMessage({ image: bitmap, atMs: frameAtMs }, [bitmap]);
            });
            if (frameIndex >= 3) {
              readTimes.push(reading.readMs);
              detectedHands = reading.hands.length;
            }
          }
          readTimes.sort((left, right) => left - right);
          return { label, readTimes, detectedHands };
        }

        const empty = await measureScenario('empty', [], 20);
        const oneHand = await measureScenario('one-hand', [{ image: palm, x: 0, y: 0 }], 25);
        const twoHands = await measureScenario('two-hands', [{ image: palm, x: -150, y: 0 }, { image: pointing, x: 150, y: 0 }], 25);
        worker.terminate();
        return { loadMs, cases: [empty, oneHand, twoHands] };
      }, workerAsset);

      for (const scenario of gestureResult.cases) {
        const p50 = percentile(scenario.readTimes, 50).toFixed(1);
        const p95 = percentile(scenario.readTimes, 95).toFixed(1);
        const mean = (scenario.readTimes.reduce((sum, value) => sum + value, 0) / scenario.readTimes.length).toFixed(1);
        logPhase(`gesture-${scenario.label}`, gestureStartedAtMs, `detectedHands=${scenario.detectedHands} p50=${p50}ms p95=${p95}ms mean=${mean}ms`);
      }
      logPhase('gesture-total', gestureStartedAtMs, `loadMs=${gestureResult.loadMs.toFixed(1)}ms`);
      await gestureContext.close();
    }
  } finally {
    await browser.close();
    server.close();
  }
}

run().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
