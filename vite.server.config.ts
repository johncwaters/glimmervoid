
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const repoRoot = path.dirname(fileURLToPath(import.meta.url));

function isExternal(id: string): boolean {
  if (id.startsWith('#')) return false;
  if (id.startsWith('.')) return false;
  return !path.isAbsolute(id);
}

export default defineConfig({
  root: repoRoot,
  publicDir: false,
  resolve: {
    alias: [{ find: /^#shared\//, replacement: `${path.join(repoRoot, 'shared')}/` }],
  },
  build: {
    ssr: true,
    target: 'node22',
    outDir: 'dist',
    emptyOutDir: false,
    minify: false,
    sourcemap: false,
    rolldownOptions: {
      external: isExternal,
      input: {
        'server/index': path.join(repoRoot, 'server', 'index.ts'),
        'bin/glimmervoid': path.join(repoRoot, 'bin', 'glimmervoid.ts'),
        'bin/binary-main': path.join(repoRoot, 'bin', 'binary-main.ts'),
        'server/watch-worker': path.join(repoRoot, 'server', 'watch-worker.ts'),
        'server/hang-watchdog-worker': path.join(repoRoot, 'server', 'hang-watchdog-worker.ts'),
        'server/usage/usage-scan-worker': path.join(repoRoot, 'server', 'usage', 'usage-scan-worker.ts'),
        'server/whiteboard/board-store-worker': path.join(repoRoot, 'server', 'whiteboard', 'board-store-worker.ts'),
        'server/whiteboard/layout-worker': path.join(repoRoot, 'server', 'whiteboard', 'layout-worker.ts'),
        'server/whiteboard/workbook-worker': path.join(repoRoot, 'server', 'whiteboard', 'workbook-worker.ts'),
        'server/sandbox/seatbelt-launcher': path.join(repoRoot, 'server', 'sandbox', 'seatbelt-launcher.ts'),
        'session/hook-relay': path.join(repoRoot, 'session', 'hook-relay.ts'),
        'session/command-hook-relay': path.join(repoRoot, 'session', 'command-hook-relay.ts'),
        'session/statusline-relay': path.join(repoRoot, 'session', 'statusline-relay.ts'),
        'session/hook-tool-relay': path.join(repoRoot, 'session', 'hook-tool-relay.ts'),
        'session/mcp-bridge': path.join(repoRoot, 'session', 'mcp-bridge.ts'),
        'session/posthog-read-gate': path.join(repoRoot, 'session', 'posthog-read-gate.ts'),
        'session/process-launcher': path.join(repoRoot, 'session', 'process-launcher.ts'),
        'scripts/postinstall-path-check': path.join(repoRoot, 'scripts', 'postinstall-path-check.ts'),
      },
      output: {
        format: 'es',
        entryFileNames: '[name].js',
        chunkFileNames: 'chunks/[name]-[hash].js',
      },
    },
  },
});
