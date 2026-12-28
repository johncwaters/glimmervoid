import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { fetchFnox, hostTarget } from './fetch-fnox.ts';
import { fetchNox, removeUnpinnedCompanionJs } from './fetch-nox.ts';
import { assertBinariesFitGlibcFloor } from './check-glibc-floor.ts';
import { packJsonSchemaText } from '../shared/contracts/pack.ts';
import { shippedProgramFileNames } from '../server/core/runtime-paths.ts';

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const distDir = path.join(repoRoot, 'dist');

const REQUIRED_OUTPUTS = [
  'client/index.html',
  'server/index.js',
  'server/watch-worker.js',
  'server/hang-watchdog-worker.js',
  'server/usage/usage-scan-worker.js',
  'server/whiteboard/board-store-worker.js',
  'server/whiteboard/layout-worker.js',
  'server/whiteboard/workbook-worker.js',
  'server/sandbox/seatbelt-launcher.js',
  'bin/glimmervoid.js',
  'session/hook-relay.js',
  'session/command-hook-relay.js',
  'session/statusline-relay.js',
  'session/hook-tool-relay.js',
  'session/mcp-bridge.js',
  'session/process-launcher.js',
  'session/remote-setup/SKILL.md',
  'session/remote-setup/glimmervoid.service',
  'session/remote-setup/app-glimmervoid.slice',
  'scripts/postinstall-path-check.js',
  'schema/pack.v1.json',
  'examples/packs/session-board/pack.json',
];

const ENTRY_CHUNK_BUDGET_BYTES = 1176 * 1024;

function fail(message) {
  console.error(`build: ${message}`);
  process.exit(1);
}

const PKG_PLATFORM_BY_NODE_PLATFORM = { linux: 'linux', darwin: 'macos', win32: 'win' };
const BINARY_NODE_MAJOR = 24;

function optionValue(optionName) {
  const optionIndex = process.argv.indexOf(optionName);
  if (optionIndex === -1) return null;
  const value = process.argv[optionIndex + 1];
  if (!value || value.startsWith('--')) fail(`${optionName} needs a directory`);
  return value;
}

async function buildBinary() {
  const pkgPlatform = PKG_PLATFORM_BY_NODE_PLATFORM[process.platform];
  if (!pkgPlatform) fail(`no standalone binary target for platform ${process.platform}`);
  const npmShapeModuleFiles = new Set(nodeOutputFiles(distDir, '.mjs'));
  await build({
    configFile: path.join(repoRoot, 'vite.server.config.ts'),
    build: { rolldownOptions: { output: { entryFileNames: '[name].mjs', chunkFileNames: 'chunks/[name]-[hash].mjs' } } },
  });
  await build({
    configFile: false,
    root: repoRoot,
    publicDir: false,
    logLevel: 'warn',
    ssr: { noExternal: true },
    build: {
      ssr: path.join(repoRoot, 'node_modules', '@anthropic-ai', 'sandbox-runtime', 'dist', 'cli.js'),
      outDir: path.join(distDir, 'sandbox'),
      emptyOutDir: false,
      target: 'node22',
      minify: false,
      sourcemap: false,
      rolldownOptions: {
        external: (id) => id.startsWith('node:'),
        output: { format: 'es', entryFileNames: 'srt-cli.mjs', inlineDynamicImports: true },
      },
    },
  });
  const [binaryName, , fnoxName] = shippedProgramFileNames(process.platform);
  const binaryOutputDirectory = path.resolve(repoRoot, optionValue('--binary-out') ?? 'dist-binary');
  const binaryPath = path.join(binaryOutputDirectory, binaryName);
  fs.rmSync(binaryPath, { force: true });
  const { exec: packageExecutable } = await import('@yao-pkg/pkg');
  const pkgTarget = `node${BINARY_NODE_MAJOR}-${pkgPlatform}-${process.arch}`;
  const binaryPkgConfigPath = path.join(repoRoot, 'pkg.binary.json');
  const packageManifest = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  const binaryPkgConfig = { ...packageManifest, pkg: { ...packageManifest.pkg, ignore: binaryPackageIgnores(process.platform, process.arch, process.argv.includes('--profiling')) } };
  fs.writeFileSync(binaryPkgConfigPath, `${JSON.stringify(binaryPkgConfig, null, 2)}\n`);
  try {
    await packageExecutable([
      path.join(distDir, 'bin', 'binary-main.mjs'),
      '--sea',
      '--config', binaryPkgConfigPath,
      '--targets', pkgTarget,
      '--output', binaryPath,
    ]);
  } finally {
    fs.rmSync(binaryPkgConfigPath, { force: true });
  }
  if (!fs.existsSync(binaryPath)) fail(`pkg wrote no binary at ${binaryPath}`);
  for (const moduleFile of nodeOutputFiles(distDir, '.mjs')) {
    if (!npmShapeModuleFiles.has(moduleFile)) fs.rmSync(moduleFile);
  }
  console.log(`build: standalone binary at ${path.relative(repoRoot, binaryPath)}`);
  await buildRelayBinary(packageExecutable, pkgTarget, binaryOutputDirectory);
  await fetchFnox({ target: hostTarget(), outputPath: path.join(binaryOutputDirectory, fnoxName) });
  if (process.platform !== 'linux') return;
  const builtBinaryPaths = shippedProgramFileNames(process.platform).map((fileName) => path.join(binaryOutputDirectory, fileName));
  try {
    assertBinariesFitGlibcFloor({ repoRoot, builtBinaryPaths });
  } catch (error) {
    fail(error.message);
  }
  console.log('build: every shipped Linux binary and native module fits the dist glibc floor');
}

function asLiteralGlob(text) {
  return text.replace(/[()[\]{}*?!+@|]/g, (globCharacter) => `[${globCharacter}]`);
}

function binaryPackageIgnores(platform, arch, shouldIncludeProfiler) {
  const target = `${platform}-${arch}`;
  const otherArchitectures = `!(${arch})`;
  const windowsHelperArchitectures = platform === 'win32' ? otherArchitectures : '*';
  const seccompArchitectures = platform === 'linux' ? otherArchitectures : '*';
  const nodeModulesGlobRoot = asLiteralGlob(fs.realpathSync(path.join(repoRoot, 'node_modules')).split(path.sep).join('/'));
  return [
    '**/*.map',
    '**/*.d.{ts,mts,cts}',
    `@img/sharp-!(${target}|libvips-${target})/**`,
    `node-pty/prebuilds/!(${target})/**`,
    ...(shouldIncludeProfiler ? [`@datadog/pprof/prebuilds/!(${target})/**`] : ['@pyroscope/**', '@datadog/pprof/**', 'pprof-format/**']),
    ...(platform === 'win32' ? [] : ['node-pty/third_party/**']),
    `@anthropic-ai/sandbox-runtime/vendor/srt-win/${windowsHelperArchitectures}/**`,
    `@anthropic-ai/sandbox-runtime/vendor/seccomp/${seccompArchitectures}/**`,
  ].map((pathUnderNodeModules) => `${nodeModulesGlobRoot}/${pathUnderNodeModules}`);
}

async function buildRelayBinary(packageExecutable, pkgTarget, binaryOutputDirectory) {
  const relayBundleDirectory = path.join(distDir, 'relay-binary');
  await build({
    configFile: false,
    root: repoRoot,
    publicDir: false,
    logLevel: 'warn',
    ssr: { noExternal: true },
    resolve: { alias: [{ find: /^cc-safety-net-cli$/, replacement: path.join(repoRoot, 'node_modules', 'cc-safety-net', 'dist', 'bin', 'cc-safety-net.js') }] },
    build: {
      ssr: path.join(repoRoot, 'bin', 'glimmervoid-relay.ts'),
      outDir: relayBundleDirectory,
      emptyOutDir: true,
      target: 'node22',
      minify: false,
      sourcemap: false,
      rolldownOptions: {
        external: (id) => id.startsWith('node:'),
        output: { format: 'es', entryFileNames: 'glimmervoid-relay.mjs', chunkFileNames: 'chunks/[name]-[hash].mjs' },
      },
    },
  });
  const relayPkgConfigPath = path.join(relayBundleDirectory, 'pkg.json');
  fs.writeFileSync(relayPkgConfigPath, `${JSON.stringify({ name: 'glimmervoid-relay', pkg: { scripts: ['**/*.mjs'] } }, null, 2)}\n`);
  const [, relayName] = shippedProgramFileNames(process.platform);
  const relayBinaryPath = path.join(binaryOutputDirectory, relayName);
  fs.rmSync(relayBinaryPath, { force: true });
  await packageExecutable([
    path.join(relayBundleDirectory, 'glimmervoid-relay.mjs'),
    '--sea',
    '--config', relayPkgConfigPath,
    '--targets', pkgTarget,
    '--output', relayBinaryPath,
  ]);
  fs.rmSync(relayBundleDirectory, { recursive: true, force: true });
  if (!fs.existsSync(relayBinaryPath)) fail(`pkg wrote no relay binary at ${relayBinaryPath}`);
  console.log(`build: relay binary at ${path.relative(repoRoot, relayBinaryPath)}`);
}

function nodeOutputFiles(directory, extension = '.js', found = []) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const absolutePath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'client') nodeOutputFiles(absolutePath, extension, found);
      continue;
    }
    if (entry.name.endsWith(extension)) found.push(absolutePath);
  }
  return found;
}

function assertImportMetaSurvived() {
  const resolvers = nodeOutputFiles(distDir)
    .map((filePath) => ({ filePath, source: fs.readFileSync(filePath, 'utf8') }))
    .filter((file) => /(?<!function )computeRuntimePaths\(/.test(file.source));
  if (resolvers.length === 0) fail('no dist/ output calls computeRuntimePaths: the runtime path resolver was tree-shaken away');
  for (const resolver of resolvers) {
    if (resolver.source.includes('import.meta.url')) continue;
    fail(`${path.relative(distDir, resolver.filePath)} calls computeRuntimePaths with no import.meta.url left: the ES-format SSR output rewrote it`);
  }
}

function assertLazyViewsStayOutOfEntry() {
  const viteMetadataDir = path.join(distDir, 'client', '.vite');
  const manifest = JSON.parse(fs.readFileSync(path.join(viteMetadataDir, 'manifest.json'), 'utf8'));
  fs.rmSync(viteMetadataDir, { recursive: true, force: true });
  const entryKey = Object.keys(manifest).find((key) => manifest[key].isEntry);
  if (!entryKey) fail('the client manifest names no entry chunk');
  const entryChunkBytes = fs.statSync(path.join(distDir, 'client', manifest[entryKey].file)).size;
  if (entryChunkBytes > ENTRY_CHUNK_BUDGET_BYTES) fail(`the entry chunk is ${entryChunkBytes} bytes, over the ${ENTRY_CHUNK_BUDGET_BYTES} byte budget; load a view through load() or move code out of the entry`);
  const staticallyReachedFiles = new Set();
  const pendingKeys = [entryKey];
  while (pendingKeys.length > 0) {
    const chunk = manifest[pendingKeys.pop()];
    if (!chunk || staticallyReachedFiles.has(chunk.file)) continue;
    staticallyReachedFiles.add(chunk.file);
    pendingKeys.push(...(chunk.imports ?? []));
  }
  const registrySource = fs.readFileSync(path.join(repoRoot, 'public', 'boot', 'view-registry.ts'), 'utf8');
  const lazyViewSources = [...registrySource.matchAll(/import\('\.\.\/([^']+)'\)/g)].map((match) => match[1]);
  if (lazyViewSources.length === 0) fail('public/boot/view-registry.ts loads no view through load()');
  for (const source of lazyViewSources) {
    const chunk = manifest[source];
    if (!chunk?.isDynamicEntry || staticallyReachedFiles.has(chunk.file)) fail(`public/${source} is statically reachable from the entry chunk; import its store instead of the panel`);
  }
}

fs.rmSync(distDir, { recursive: true, force: true });

let hasNoxBundle = false;
try {
  await fetchNox();
  hasNoxBundle = true;
} catch (error) {
  removeUnpinnedCompanionJs();
  const message = error instanceof Error ? error.message : JSON.stringify(error);
  if (process.argv.includes('--require-nox')) fail(message);
  console.warn(`build: skipping Nox companion bundle (${message}); the dashboard builds without /nox/companion.js until Nightglass is reachable or cached`);
}
await build({ configFile: path.join(repoRoot, 'vite.config.ts') });
assertLazyViewsStayOutOfEntry();
await build({ configFile: path.join(repoRoot, 'vite.server.config.ts') });
assertImportMetaSurvived();

fs.cpSync(path.join(repoRoot, 'session', 'remote-setup'), path.join(distDir, 'session', 'remote-setup'), { recursive: true });

fs.writeFileSync(path.join(distDir, 'package.json'), `${JSON.stringify({ type: 'module' }, null, 2)}\n`);
fs.mkdirSync(path.join(distDir, 'schema'), { recursive: true });
fs.writeFileSync(path.join(distDir, 'schema', 'pack.v1.json'), packJsonSchemaText());
fs.cpSync(path.join(repoRoot, 'examples', 'packs'), path.join(distDir, 'examples', 'packs'), { recursive: true });

const expectedOutputs = hasNoxBundle
  ? [...REQUIRED_OUTPUTS, 'client/nox/companion.js', 'client/nox/companion.js.br']
  : REQUIRED_OUTPUTS;
const missing = expectedOutputs.filter((relativePath) => !fs.existsSync(path.join(distDir, relativePath)));
if (missing.length > 0) fail(`missing from dist/: ${missing.join(', ')}`);

const declaredBin = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')).bin;
const declaredBins = typeof declaredBin === 'string' ? [declaredBin] : Object.values(declaredBin ?? {});
const declaredProgramNames = Object.keys(declaredBin ?? {}).toSorted();
const shippedProgramNames = shippedProgramFileNames('linux').toSorted();
if (declaredProgramNames.join() !== shippedProgramNames.join()) fail(`package.json bin names ${declaredProgramNames.join(', ')} but server/core/runtime-paths.ts ships ${shippedProgramNames.join(', ')}; the Windows update sets aside and the glibc check covers only the second list`);
const builtBins = declaredBins.filter((relativePath) => fs.existsSync(path.join(repoRoot, relativePath)));
for (const relativePath of builtBins) fs.chmodSync(path.join(repoRoot, relativePath), 0o755);

console.log(`build: dist/ complete (${REQUIRED_OUTPUTS.length} load-bearing outputs present)`);

if (process.argv.includes('--binary')) await buildBinary();
