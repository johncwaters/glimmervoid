import { fileURLToPath } from 'node:url';
import { defineConfig } from 'astro/config';

const siteDirectory = fileURLToPath(new URL('.', import.meta.url));
const dashboardDirectory = fileURLToPath(new URL('../public', import.meta.url));
const sharedDirectory = fileURLToPath(new URL('../shared', import.meta.url));

export default defineConfig({
  site: 'https://glimmervoid.dev',
  vite: {
    build: {
      assetsInlineLimit: (file) => (file.endsWith('.js') ? false : undefined),
    },
    server: {
      fs: {
        allow: [siteDirectory, dashboardDirectory, sharedDirectory],
      },
    },
  },
});
