import type { SecretsBroker } from './secrets-broker.ts';

const PACK_SERVER_LAUNCH_REASON = 'a pack MCP server sends it as a bearer token';

type NeedingProject = Parameters<SecretsBroker['holdForLaunch']>[0];
type LaunchSecretsBroker = Pick<SecretsBroker, 'holdForLaunch' | 'deniedLaunchNames'>;
type SecretValues = Readonly<Record<string, string>>;
type SecretValuesHold = { values: SecretValues } | { held: Promise<SecretValues> };

async function settledValuesOf(hold: SecretValuesHold): Promise<SecretValues> {
  return 'held' in hold ? hold.held : hold.values;
}

async function readableLaunchSecrets(project: NeedingProject, secretNames: readonly string[], broker: LaunchSecretsBroker): Promise<SecretValuesHold> {
  const deniedNames = broker.deniedLaunchNames(project, secretNames);
  const askedNames = secretNames.filter((name) => !deniedNames.includes(name));
  if (askedNames.length === 0) return { values: {} };
  const hold = await broker.holdForLaunch(project, askedNames, PACK_SERVER_LAUNCH_REASON);
  if (!('held' in hold)) return { values: 'valuesByName' in hold ? hold.valuesByName : {} };
  const valuesOnceAnswered = hold.held.then(async (outcome) => {
    if ('valuesByName' in outcome) return outcome.valuesByName;
    const isAnyNameNewlyDenied = broker.deniedLaunchNames(project, askedNames).length > 0;
    return isAnyNameNewlyDenied ? settledValuesOf(await readableLaunchSecrets(project, askedNames, broker)) : {};
  });
  return { held: valuesOnceAnswered };
}

export { readableLaunchSecrets, settledValuesOf };
export type { LaunchSecretsBroker, NeedingProject };
