const VAULT_ROUTES = { need: 'vault-need', secrets: 'command-secrets' } as const;

export function vaultRouteFor(verb: string): string {
  return verb === 'need' || verb === 'secrets' ? VAULT_ROUTES[verb] : verb;
}

export function verbOfRoute(route: string): string {
  if (route === VAULT_ROUTES.need) return 'need';
  if (route === VAULT_ROUTES.secrets) return 'secrets';
  return route;
}

export const SECRETS_COMMAND_HELP = {
  usage: 'secrets run --only NAME,... [--binary] -- <command>',
  whenToUse: 'Ask for access with need first. Only the named keys reach the command',
  summary: "Run a command with approved secrets in its environment and return the command's exit code",
  subcommands: [{
    name: 'run',
    summary: 'Mask exact secret values in piped output. Interactive terminals stay unchanged.',
    positionals: { usage: '--only NAME,... [--binary] -- <command> [<argument>...]', min: 1, max: null },
    options: [
      { name: 'binary', type: 'boolean', summary: 'Pass stdout through unchanged for binary data. Piped stderr stays masked.' },
      { name: 'only', type: 'string', valueName: 'NAME,...', summary: 'Required. Select keys approved through need in this session.' },
    ],
    missingArgumentHint: 'run needs a command, for example "glimmervoid secrets run --only API_KEY -- npm test"',
  }],
  missingArgumentHint: 'this command needs run and a command, for example "glimmervoid secrets run --only API_KEY -- npm test"',
} as const;

const LINUX_ENTRY_BYTES = 32 * 4096;
const WINDOWS_VALUE_CHARS = 32_767;

export function commandValueProblem(name: string, value: string, platform: string): string | null {
  if (value === '' || value.includes('\0')) return 'The vault value cannot be used in a command environment';
  const tooLarge = platform === 'win32' ? value.length > WINDOWS_VALUE_CHARS : platform === 'linux' && name.length + Buffer.byteLength(value) + 2 > LINUX_ENTRY_BYTES;
  return tooLarge ? 'The vault value is too large for a command environment' : null;
}
