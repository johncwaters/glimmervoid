import fs from 'node:fs';
import path from 'node:path';

import { z } from 'zod';

const CAPTURED_AGENT_PATH = path.join(import.meta.dirname, 'captured-agent-process.ts');

interface CapturedAgent {
  agent: string;
  commandName: string;
  version: string;
  fixturePath: string;
}

const CapturedLaunch = z.object({ agent: z.string(), conversationId: z.string(), words: z.array(z.string()), told: z.array(z.string()), unwiredEvents: z.array(z.string()) });

function installCapturedAgents(binFolder: string, agents: readonly CapturedAgent[]): { launches: () => z.infer<typeof CapturedLaunch>[] } {
  fs.mkdirSync(binFolder, { recursive: true });
  const launchLogPath = path.join(binFolder, 'launches.log');
  for (const { agent, commandName, version, fixturePath } of agents) {
    const agentWords = [CAPTURED_AGENT_PATH, agent, version, fixturePath, launchLogPath];
    fs.writeFileSync(path.join(binFolder, commandName), `#!/bin/sh\nexec '${process.execPath}' ${agentWords.map((word) => `'${word}'`).join(' ')} "$@"\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(binFolder, `${commandName}.cmd`), `@node ${agentWords.map((word) => `"${word}"`).join(' ')} %*\r\n`);
  }
  return { launches: () => (fs.existsSync(launchLogPath) ? fs.readFileSync(launchLogPath, 'utf8').split('\n').slice(0, -1).map((line) => CapturedLaunch.parse(JSON.parse(line))) : []) };
}

export { installCapturedAgents };
