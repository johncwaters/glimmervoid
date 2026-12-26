import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { projectSessionCard } from '../session/core/snapshot-projection.ts';
import type { Session } from '../session/sessions.ts';
import { MACHINE_LINK_PROTOCOL_VERSION } from '../shared/contracts/machines.ts';
import type { MachineEntry } from '../shared/contracts/machines.ts';
import { quoteShellArgument } from '../shared/post-turn-leftovers.ts';
import { errorMessage } from '../shared/text.ts';
import type { GlimmervoidConfig, ProjectEntry } from './config-store.ts';
import type { ControlMessageRecord } from './core/control-replay-core.ts';
import { shippedProgramFileNames } from './core/runtime-paths.ts';
import { registerEphemeralSession } from './lanes/ephemeral-session.ts';
import type { RecordLane, SpawnGate } from './lanes/ephemeral-session.ts';
import { withoutControlCharacters } from './machines/core/machine-link-core.ts';
import { selfLaunch } from './runtime-paths.ts';
import type { SessionSpawnOverrides } from './session/session-factory.ts';
import { standaloneExecutableRealpath } from './update-check.ts';

const REMOTE_SETUP_TAG = 'remote-setup';
const REMOTE_SETUP_SESSION_NAME = 'Remote host setup';

interface RunningMain {
  version: string;
  port: number;
}

function factsAboutMain({ version, port }: RunningMain): string {
  const standaloneBinaryPath = standaloneExecutableRealpath();
  const quoted = (argument: string) => quoteShellArgument(argument, process.platform);
  const origin = standaloneBinaryPath === null ? 'not from a standalone binary' : `from the standalone binary ${quoted(standaloneBinaryPath)}`;
  return `This machine is main: it runs Glimmervoid ${version}, link protocol ${MACHINE_LINK_PROTOCOL_VERSION}, on ${process.platform} ${process.arch}, ${origin}. The programs of one install are ${shippedProgramFileNames('linux').join(' ')}. Where the skill says <main glimmervoid>, run ${selfLaunch('cli').map(quoted).join(' ')}; give its machine commands --port ${port}.`;
}

function setupPromptOf(main: RunningMain, machine: MachineEntry | null): string {
  if (machine === null) return `Set up a remote host for Glimmervoid. Read ./SKILL.md in this folder first and follow it; ./glimmervoid.service is the unit template it refers to. Set it up as a linked machine unless I ask for a host with its own dashboard. Start by asking me for the ssh target. ${factsAboutMain(main)}`;
  return `Update Glimmervoid on a machine already linked to this one. Read ./SKILL.md in this folder first and follow its section "Update a linked machine". The machine is named ${JSON.stringify(withoutControlCharacters(machine.name))} and its address is ${machine.url}. ${factsAboutMain(main)}`;
}

async function copySkillFolder(sourceDir: string, targetDir: string): Promise<void> {
  const fileNames = await fs.promises.readdir(sourceDir);
  await fs.promises.mkdir(targetDir, { recursive: true });
  for (const fileName of fileNames) await fs.promises.copyFile(path.join(sourceDir, fileName), path.join(targetDir, fileName));
}

type RemoteSetupAgent = 'claude-code' | 'codex';
type RemoteSetupOutcome = { ok: true; sessionId: string; sessionName: string } | { ok: false; error: string };

interface RemoteSetupWiringOptions {
  config: GlimmervoidConfig;
  agentSessions: Map<string, Session>;
  makeSession: (project: ProjectEntry, config: GlimmervoidConfig, overrides?: SessionSpawnOverrides) => Session;
  wireSessionEvents: (session: Session) => void;
  closeSessionDataClients: (id: string) => void;
  broadcastControl: (message: ControlMessageRecord) => void;
  spawnGate: SpawnGate;
  recordLane?: RecordLane | null;
  setupRootDir: string;
  skillSourceDir: string;
  main: RunningMain;
  linkedMachineOf: (machineId: string) => MachineEntry | null;
}

function createRemoteSetupWiring({
  config, agentSessions, makeSession, wireSessionEvents, closeSessionDataClients, broadcastControl, spawnGate, recordLane = null, setupRootDir, skillSourceDir, main, linkedMachineOf,
}: RemoteSetupWiringOptions) {
  const machineIdsBeingUpdated = new Set<string>();

  async function start(agent: RemoteSetupAgent, machineId?: string): Promise<RemoteSetupOutcome> {
    if (machineId === undefined) return startSession(agent, null, () => {});
    const machine = linkedMachineOf(machineId);
    if (machine === null) return { ok: false, error: 'That machine is no longer linked.' };
    if (machineIdsBeingUpdated.has(machineId)) return { ok: false, error: `A session is already updating ${machine.name}.` };
    machineIdsBeingUpdated.add(machineId);
    return startSession(agent, machine, () => { machineIdsBeingUpdated.delete(machineId); });
  }

  async function startSession(agent: RemoteSetupAgent, machine: MachineEntry | null, noteEnded: () => void): Promise<RemoteSetupOutcome> {
    const sessionName = machine === null ? REMOTE_SETUP_SESSION_NAME : `Update ${withoutControlCharacters(machine.name)}`;
    const id = `${REMOTE_SETUP_TAG}-${crypto.randomUUID()}`;
    const setupDir = path.join(setupRootDir, id);
    const removeSetupDir = () => fs.promises.rm(setupDir, { recursive: true, force: true }).catch((error: unknown) => {
      console.warn(`[${REMOTE_SETUP_TAG}] could not remove ${setupDir}: ${errorMessage(error)}`);
    });
    let session: Session | null = null;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      noteEnded();
      broadcastControl({ type: 'session-removed', id, session: sessionName });
      void removeSetupDir();
    };
    try {
      await copySkillFolder(skillSourceDir, setupDir);
      const project: ProjectEntry = { id, name: sessionName, path: setupDir, dangerouslySkipPermissions: false, unguarded: true };
      session = makeSession(project, config, { agent, ephemeral: true, gitWorkspace: null, dangerouslySkipPermissions: false, initialPrompt: setupPromptOf(main, machine) });
      const startedSession = session;
      wireSessionEvents(startedSession);
      registerEphemeralSession({
        map: agentSessions, id, sess: startedSession, closeSessionDataClients, logPrefix: REMOTE_SETUP_TAG, name: sessionName, recordLane,
      });
      startedSession.on('exit', release);
      startedSession.on('teardown', release);
      await spawnGate.run(() => {
        if (startedSession._destroyed) return undefined;
        broadcastControl({ type: 'session-added', ...projectSessionCard(startedSession, { id, name: sessionName }) });
        return startedSession.start();
      }, { claimant: startedSession });
      if (!startedSession.hasLivePty) throw new Error('the session never reached a live terminal');
      return { ok: true, sessionId: id, sessionName };
    } catch (error) {
      session?.destroy();
      release();
      return { ok: false, error: `Could not start the remote setup session: ${errorMessage(error)}` };
    }
  }

  return { start };
}

export { createRemoteSetupWiring };
export type { RemoteSetupAgent, RemoteSetupOutcome };
