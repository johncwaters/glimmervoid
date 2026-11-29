import fs from 'node:fs';
import path from 'node:path';

const TRANSCRIPT_LOCATION_VARIABLES = Object.freeze([
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
  'GROK_HOME',
  'KIMI_CODE_HOME',
  'ANTIGRAVITY_BRAIN_DIR',
  'PI_CODING_AGENT_DIR',
  'PI_CODING_AGENT_SESSION_DIR',
  'OPENCODE_DB',
]);

function isolateTranscriptHomes(dir: string, env: NodeJS.ProcessEnv = process.env): () => void {
  const previous = new Map<string, string | undefined>(TRANSCRIPT_LOCATION_VARIABLES.map((name) => [name, env[name]]));
  const home = path.join(dir, 'vendor-homes');
  fs.mkdirSync(home, { recursive: true });
  for (const name of TRANSCRIPT_LOCATION_VARIABLES) env[name] = path.join(home, name.toLowerCase());
  return function restore() {
    for (const [name, value] of previous) {
      if (value == null) delete env[name];
      if (value != null) env[name] = value;
    }
  };
}

export { TRANSCRIPT_LOCATION_VARIABLES, isolateTranscriptHomes };
