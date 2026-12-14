import fs from 'node:fs';
import os from 'node:os';
import { getAdapter } from '../../session/adapters/index.ts';
import { RESUME_ID_RE, resolveResumeTarget } from '../../session/core/auto-resume.ts';
import { projectDirCandidates } from '../core/claude-config-paths-core.ts';

function conversationResumeRefusal(agentId: string, resumeSessionId: string, sessionFolders: readonly string[]): string | null {
  const adapter = getAdapter(agentId);
  if (!adapter?.capabilities.resume) return `A ${adapter?.label ?? agentId} session cannot resume a conversation`;
  if (!RESUME_ID_RE.test(resumeSessionId)) return 'Invalid conversation id';
  if (adapter.usageVendor !== 'claude') return null;
  const projectsDirs = projectDirCandidates(process.env, [], os.homedir());
  const resumeTarget = resolveResumeTarget(
    { resumeSessionId, transcriptPath: null, projectsDirs, cwds: sessionFolders.filter(Boolean) },
    { existsSync: fs.existsSync, readdirSync: fs.readdirSync },
  );
  if (resumeTarget.resumeSessionId) return null;
  return `No conversation ${resumeSessionId} was found under ${projectsDirs.join(', ')}`;
}

export { conversationResumeRefusal };
