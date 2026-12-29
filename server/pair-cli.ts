import fs from 'node:fs';

import { glimmervoidHomeDir, resolveConfigPath } from './config-store.ts';
import { normalizeRemoteConfig, pairUrlOf, remoteListenerPortPath, resolveLocalPort } from './core/remote-config.ts';
import { DEFAULT_CONFIG } from './config/config-defaults.ts';
import {
  REVOCATION_PROPAGATION_SECONDS,
  createPairingsStore, createSeenStore, defaultPairingsPath, defaultSeenPath,
} from './pairings-store.ts';
import type { PairingsStore, SeenStore } from './pairings-store.ts';
import { checkRemoteRouting } from './tailscale-serve.ts';
import { isIdleDevice } from './core/pairing-token.ts';
import { clock } from '../shared/clock.ts';
import { formatTimestamp } from './text-format.ts';
import { errorMessage } from '../shared/text.ts';

const PASSWORD_WARNING = [
  'Treat this link like a password. Anyone who opens it gets full control of this',
  'machine through Glimmervoid (it can start Claude Code sessions in any directory).',
  'It works once and expires in 10 minutes.',
].join('\n');

interface RemoteSettings {
  port: number | null;
  publicHost: string;
}

function readConfig(configPath: string): { remote?: unknown; port?: unknown } | null {
  try {
    return JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (err) {
    console.error(`Could not read ${configPath}: ${errorMessage(err)}`);
    return null;
  }
}

function readBoundRemotePort(localPort: number): number | null {
  try {
    const boundPort = Number.parseInt(fs.readFileSync(remoteListenerPortPath(glimmervoidHomeDir(), localPort), 'utf8').trim(), 10);
    return Number.isInteger(boundPort) ? boundPort : null;
  } catch {
    return null;
  }
}

function runMint(store: PairingsStore, remote: RemoteSettings, name: string | null): number {
  if (!remote.publicHost && remote.port === null) {
    console.error('The remote listener port is not known yet, so a pairing link cannot be built.');
    console.error('Start Glimmervoid first, or set remote.port (and remote.publicHost for a shareable link) in config.json.');
    return 1;
  }
  const minted = store.mintPending({ name: name || '' });
  if (!minted) {
    console.error('Failed to write the pairing file - no token was created.');
    return 1;
  }
  console.log('');
  console.log(`  ${pairUrlOf(remote, minted.token)}`);
  console.log('');
  console.log(PASSWORD_WARNING);
  if (!remote.publicHost) {
    console.log('');
    console.log('remote.publicHost is not set, so the link above points at loopback.');
    console.log('Set it to the hostname your reverse proxy serves to get a shareable link.');
  }
  return 0;
}

function runList(store: PairingsStore, seenStore: SeenStore): number {
  const devices = store.listDevices();
  if (devices.length === 0) {
    console.log('No paired devices.');
    return 0;
  }
  const now = clock.nowMs();
  console.log(`${'ID'.padEnd(14)}${'NAME'.padEnd(22)}${'PAIRED'.padEnd(21)}${'LAST SEEN'.padEnd(21)}STATUS`);
  for (const device of devices) {
    const lastSeen = seenStore.lastSeen(device.id);
    const activity = isIdleDevice(device.createdAt, lastSeen, now) ? 'expired' : 'active';
    const status = device.revokedAt ? `revoked ${formatTimestamp(device.revokedAt)}` : activity;
    console.log(
      device.id.padEnd(14)
      + (device.name || '-').padEnd(22)
      + formatTimestamp(device.createdAt).padEnd(21)
      + formatTimestamp(lastSeen).padEnd(21)
      + status,
    );
  }
  return 0;
}

function runRevoke(store: PairingsStore, id: string): number {
  const outcome = store.revokeDevice(id);
  if (outcome.ok) {
    console.log(`Revoked ${id} and cancelled every pairing link not yet used. A running Glimmervoid applies this within ${REVOCATION_PROPAGATION_SECONDS} seconds, no restart needed.`);
    console.log('A paired device can pair others. If someone else may have used that device, run "glimmervoid pair --list" and revoke any device you do not recognize.');
    return 0;
  }
  if (outcome.reason === 'unknown') {
    console.error(`No paired device with id ${id}. Run "glimmervoid pair --list" to see the ids.`);
    return 1;
  }
  console.error('Failed to write the pairing file - nothing was revoked.');
  return 1;
}

interface PairRequest {
  isListing: boolean;
  revokeDeviceId: string | null;
  deviceName: string | null;
}

function pairingSettings(configPath: string) {
  const config = readConfig(configPath);
  if (!config) return null;
  const configuredRemote = normalizeRemoteConfig(config.remote);
  const localPort = resolveLocalPort({ envPort: process.env.GLIMMERVOID_PORT, configPort: config.port, defaultPort: DEFAULT_CONFIG.port });
  const boundPort = readBoundRemotePort(localPort);
  return { localPort, boundPort, remote: { ...configuredRemote, port: configuredRemote.port ?? boundPort } };
}

export async function runRemoteDoctor(configPath: string | null): Promise<number> {
  if (!configPath) {
    console.error('No Glimmervoid configuration found.');
    return 1;
  }
  const settings = pairingSettings(configPath);
  if (!settings) return 1;
  const { remote, localPort, boundPort } = settings;
  if (!remote.publicHost || !remote.port || boundPort !== remote.port) {
    console.error('Check remote.publicHost and start Glimmervoid on the configured port before checking the remote listener.');
    return 1;
  }
  const problem = await checkRemoteRouting(remote.publicHost, localPort, remote.port);
  if (problem) {
    console.error(`Remote check failed: ${problem}`);
    return 1;
  }
  console.log('Both listeners are loopback only. Tailscale Serve routes private HTTPS to the paired listener.');
  if (remote.trustTailscaleLogin) {
    console.error('Automatic pairing is enabled. Require explicit pairing for linked hosts.');
    return 1;
  }
  console.log(remote.ownerLogin ? 'Tailscale owner check configured.' : 'Review: remote.ownerLogin is unset. Require a matching login where both machines have one.');
  const seen = createSeenStore();
  if (!seen.readable) {
    console.error('Cannot verify device activity.');
    return 1;
  }
  const now = clock.nowMs();
  let isReadable = true;
  const store = createPairingsStore({ warn: () => { isReadable = false; } });
  if (!isReadable) {
    console.error('Cannot verify paired devices.');
    return 1;
  }
  const devices = store.listDevices().filter((device) => !device.revokedAt);
  const idle = devices.filter((device) => isIdleDevice(device.createdAt, seen.lastSeen(device.id), now));
  console.log(`Unrevoked pairings: ${devices.length}. Idle over 30 days: ${idle.length}.`);
  return 0;
}

function runPairCli({ isListing, revokeDeviceId, deviceName }: PairRequest): number {
  const settings = pairingSettings(resolveConfigPath());
  if (!settings) return 1;
  const { remote } = settings;
  const store = createPairingsStore({ filePath: defaultPairingsPath() });
  const seenStore = createSeenStore({ filePath: defaultSeenPath() });

  if (isListing) return runList(store, seenStore);
  if (revokeDeviceId !== null) return runRevoke(store, revokeDeviceId);

  store.prunePending();
  return runMint(store, remote, deviceName);
}

export { runPairCli };
