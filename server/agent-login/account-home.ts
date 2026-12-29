import { ADDED_ACCOUNT_RECIPES, CONNECT_RECIPES } from './core/agent-connect-core.ts';
import { prepareAccountHome } from '../../session/agent-home.ts';
import { getAdapter } from '../../session/adapters/index.ts';
import type { ConnectableAgent } from '../../shared/contracts/control-messages.ts';

export interface CommandLaunch {
  file: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

export interface AccountHome {
  agent: ConnectableAgent;
  folder: string;
}

export function launchInHome(launch: CommandLaunch | null, home: AccountHome | null): CommandLaunch | null {
  if (launch === null || home === null) return launch;
  const env = { ...launch.env, [ADDED_ACCOUNT_RECIPES[home.agent].homeEnvKey]: home.folder };
  for (const key of getAdapter(home.agent)?.credentialEnvNames ?? []) delete env[key];
  return { ...launch, env };
}

export async function accountHomeRefusal({ agent, folder }: AccountHome): Promise<string | null> {
  const profile = getAdapter(agent)?.accountHomeProfile;
  if (!profile) return `${CONNECT_RECIPES[agent].displayName} cannot hold an added account yet.`;
  const prepared = await prepareAccountHome(profile, { env: process.env, accountFolder: folder });
  return 'refusal' in prepared ? `Could not set up ${folder}: ${prepared.refusal}` : null;
}
