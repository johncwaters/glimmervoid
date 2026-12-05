import path from 'node:path';
import { buildInstallerCommand, type InstallFlavor } from './update-core.ts';

interface NativeBindingScope {
  packageDir: string;
  platform: NodeJS.Platform;
  arch: string;
}

interface RebuildAdviceScope {
  platform: NodeJS.Platform;
  flavor: InstallFlavor;
  installPath: string;
}

interface BootRefusalScope {
  platform: NodeJS.Platform;
  packageDir: string;
  reason: string;
  flavor: InstallFlavor;
}

interface RepairCommands {
  globalInstall: string;
  globalInstallFallback: string;
  checkout: string;
  npxCache: string;
}

interface RebuildAdvice {
  hint: string;
  refusalLines: string[];
}

const LINUX_BUILD_FROM_SOURCE_PREFIX = 'npm_config_build_from_source=true ';
const NPX_CACHE_FOLDER_PATTERN = /^(.*?[\\/]_npx[\\/][^\\/]+)/;
const GLOBAL_FLAG_NOTE = '(the flag is required on npm 12, unknown-but-harmless on older npm)';

function npxCacheFolderOf(installPath: string): string | null {
  return NPX_CACHE_FOLDER_PATTERN.exec(installPath)?.[1] ?? null;
}

function repairCommandsFor(platform: NodeJS.Platform, installPath: string): RepairCommands {
  const buildFromSourcePrefix = platform === 'linux' ? LINUX_BUILD_FROM_SOURCE_PREFIX : '';
  const checkout = `${buildFromSourcePrefix}npm rebuild node-pty --dangerously-allow-all-scripts`;
  const npxCacheFolder = npxCacheFolderOf(installPath);
  return {
    globalInstall: `${buildFromSourcePrefix}npm rebuild -g node-pty --allow-scripts=node-pty`,
    globalInstallFallback: `cd "$(npm root -g)/glimmervoid" && ${checkout}`,
    checkout,
    npxCache: npxCacheFolder ? `cd "${npxCacheFolder}" && ${checkout}` : `${checkout}, run from the npx cache folder that holds node_modules/glimmervoid`,
  };
}

function prebuiltBinaryNote(platform: NodeJS.Platform): string[] {
  if (platform !== 'linux') return [];
  return ['  node-pty ships a Linux binary built for glibc 2.28 or newer; npm_config_build_from_source=true compiles it here instead, which a musl host such as Alpine or an older glibc needs.'];
}

function nativeBindingFileName(platform: NodeJS.Platform): string {
  return platform === 'win32' ? 'conpty.node' : 'pty.node';
}

function nativeBindingCandidates({ packageDir, platform, arch }: NativeBindingScope): string[] {
  const bindingFileName = nativeBindingFileName(platform);
  const searchDirs = [
    ['build', 'Release'],
    ['build', 'Debug'],
    ['prebuilds', `${platform}-${arch}`],
  ];
  return searchDirs.flatMap((searchDir) => [
    path.join(packageDir, ...searchDir, bindingFileName),
    path.join(packageDir, 'lib', ...searchDir, bindingFileName),
  ]);
}

function spawnHelperCandidates({ packageDir, platform, arch }: NativeBindingScope): string[] {
  if (platform !== 'darwin') return [];
  return nativeBindingCandidates({ packageDir, platform, arch }).map((bindingPath) =>
    path.join(path.dirname(bindingPath), 'spawn-helper'),
  );
}

function nativeToolchainHint(platform: NodeJS.Platform): string {
  if (platform === 'linux') return 'install build tools: sudo apt install build-essential python3';
  if (platform === 'win32') return 'install Visual Studio Build Tools';
  if (platform === 'darwin') return 'install Xcode Command Line Tools: xcode-select --install';
  return 'install the native build tools for this platform';
}

function reinstallAdvice(reinstallCommand: string): RebuildAdvice {
  return {
    hint: `this install ships node-pty built in; reinstall it: ${reinstallCommand}`,
    refusalLines: ['  This install ships node-pty built in, so a clean reinstall repairs it:', `  ${reinstallCommand}`],
  };
}

function rebuildAdviceFor({ platform, flavor, installPath }: RebuildAdviceScope): RebuildAdvice {
  const toolchainHint = nativeToolchainHint(platform);
  const repairCommands = repairCommandsFor(platform, installPath);
  const globalInstallLines = [
    '  npm 12 blocks dependency install scripts by default, so a global install from a git spec leaves node-pty uncompiled.',
    ...prebuiltBinaryNote(platform),
    `  repair (global install): ${repairCommands.globalInstall}`,
    '    (run it from a directory outside the installed package; from inside it the same command is project-scoped and dies with EALLOWSCRIPTS)',
    '    (name node-pty, not glimmervoid: rebuilding the wrapper exits 0 and rebuilds nothing nested)',
    `  fallback (global install): ${repairCommands.globalInstallFallback}`,
  ];
  const checkoutLines = [
    `  repair (clone or source checkout): ${repairCommands.checkout}`,
    '    (run it from the checkout root; a global rebuild rebuilds nothing in a checkout and exits 0)',
  ];
  switch (flavor) {
    case 'binary':
      return reinstallAdvice(buildInstallerCommand(null, platform));
    case 'homebrew':
      return reinstallAdvice('brew reinstall glimmervoid');
    case 'npx':
      return {
        hint: `${toolchainHint}; then rebuild the copy npx runs: ${repairCommands.npxCache}`,
        refusalLines: [
          '  npx runs Glimmervoid from its own folder in the npm cache, so node-pty is rebuilt there; a global rebuild never reaches it.',
          ...prebuiltBinaryNote(platform),
          `  repair (npx): ${repairCommands.npxCache}`,
          `  ${toolchainHint}`,
        ],
      };
    case 'clone':
      return {
        hint: `${toolchainHint}; then rebuild from the checkout root: ${repairCommands.checkout}`,
        refusalLines: [...prebuiltBinaryNote(platform), ...checkoutLines, `  ${toolchainHint}`],
      };
    case 'npm-global':
      return {
        hint: `${toolchainHint}; then rebuild: ${repairCommands.globalInstall} ${GLOBAL_FLAG_NOTE}`,
        refusalLines: [...globalInstallLines, `  ${toolchainHint}`],
      };
    case 'unknown':
      return {
        hint: `${toolchainHint}; then rebuild. global install: ${repairCommands.globalInstall} ${GLOBAL_FLAG_NOTE}. clone or source checkout, from the checkout root: ${repairCommands.checkout}`,
        refusalLines: [...globalInstallLines, ...checkoutLines, `  ${toolchainHint}`],
      };
  }
}

function nodePtyRebuildHint(scope: RebuildAdviceScope): string {
  return rebuildAdviceFor(scope).hint;
}

function formatNodePtyBootRefusal({ platform, packageDir, reason, flavor }: BootRefusalScope): string {
  return [
    'Refusing to start: the node-pty native binding did not load, so Glimmervoid cannot spawn a terminal for any session.',
    `  reason: ${reason}`,
    `  node-pty package: ${packageDir}`,
    ...rebuildAdviceFor({ platform, flavor, installPath: packageDir }).refusalLines,
    '  Run "glimmervoid doctor" for the same check plus the rest of your install.',
  ].join('\n');
}

export { nativeBindingFileName, nativeBindingCandidates, spawnHelperCandidates, nodePtyRebuildHint, formatNodePtyBootRefusal };
