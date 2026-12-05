import path from 'node:path';
import { buildInstallerCommand, type InstallFlavor } from './update-core.ts';

interface NativeBindingScope {
  packageDir: string;
  platform: NodeJS.Platform;
  arch: string;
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
}

const LINUX_BUILD_FROM_SOURCE_PREFIX = 'npm_config_build_from_source=true ';

function repairCommandsFor(platform: NodeJS.Platform): RepairCommands {
  const buildFromSourcePrefix = platform === 'linux' ? LINUX_BUILD_FROM_SOURCE_PREFIX : '';
  return {
    globalInstall: `${buildFromSourcePrefix}npm rebuild -g node-pty --allow-scripts=node-pty`,
    globalInstallFallback: `cd "$(npm root -g)/glimmervoid" && ${buildFromSourcePrefix}npm rebuild node-pty --dangerously-allow-all-scripts`,
    checkout: `${buildFromSourcePrefix}npm rebuild node-pty --dangerously-allow-all-scripts`,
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

function reinstallCommandFor(flavor: InstallFlavor, platform: NodeJS.Platform): string | null {
  if (flavor === 'binary') return buildInstallerCommand(null, platform);
  if (flavor === 'homebrew') return 'brew reinstall glimmervoid';
  return null;
}

function nodePtyRebuildHint(platform: NodeJS.Platform, flavor: InstallFlavor): string {
  const reinstallCommand = reinstallCommandFor(flavor, platform);
  if (reinstallCommand) return `this install ships node-pty built in; reinstall it: ${reinstallCommand}`;
  const repairCommands = repairCommandsFor(platform);
  return `${nativeToolchainHint(platform)}; then rebuild. global install: ${repairCommands.globalInstall} (the flag is required on npm 12, unknown-but-harmless on older npm). clone or source checkout, from the checkout root: ${repairCommands.checkout}`;
}

function formatNodePtyBootRefusal({ platform, packageDir, reason, flavor }: BootRefusalScope): string {
  const refusalHeader = [
    'Refusing to start: the node-pty native binding did not load, so Glimmervoid cannot spawn a terminal for any session.',
    `  reason: ${reason}`,
    `  node-pty package: ${packageDir}`,
  ];
  const reinstallCommand = reinstallCommandFor(flavor, platform);
  if (reinstallCommand) {
    return [
      ...refusalHeader,
      '  This install ships node-pty built in, so a clean reinstall repairs it:',
      `  ${reinstallCommand}`,
      '  Run "glimmervoid doctor" for the same check plus the rest of your install.',
    ].join('\n');
  }
  const repairCommands = repairCommandsFor(platform);
  return [
    ...refusalHeader,
    '  npm 12 blocks dependency install scripts by default, so a global install from a git spec leaves node-pty uncompiled.',
    ...prebuiltBinaryNote(platform),
    `  repair (global install): ${repairCommands.globalInstall}`,
    '    (run it from a directory outside the installed package; from inside it the same command is project-scoped and dies with EALLOWSCRIPTS)',
    '    (name node-pty, not glimmervoid: rebuilding the wrapper exits 0 and rebuilds nothing nested)',
    `  fallback (global install): ${repairCommands.globalInstallFallback}`,
    `  repair (clone or source checkout): ${repairCommands.checkout}`,
    '    (run it from the checkout root; the global repair above rebuilds nothing in a checkout and exits 0)',
    `  ${nativeToolchainHint(platform)}`,
    '  Run "glimmervoid doctor" for the same check plus the rest of your install.',
  ].join('\n');
}

export { nativeBindingFileName, nativeBindingCandidates, spawnHelperCandidates, nodePtyRebuildHint, formatNodePtyBootRefusal };
