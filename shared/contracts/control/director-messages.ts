import { z } from 'zod';
import { loose, looseCollection, looseMutatingReply, requestId } from './control-fields.ts';
import {
  DIRECTOR_LESSON_MAX_CHARS,
  DIRECTOR_PROMPT_MAX_CHARS,
  DirectorLessonScope,
  DirectorProposalDecision,
  DirectorStateSnapshot,
} from '../director.ts';

export const directorClientVariants = [
  loose('director-decide-proposal', {
    proposalId: z.string().min(1),
    decision: DirectorProposalDecision,
    editedPrompt: z.string().trim().min(1).max(DIRECTOR_PROMPT_MAX_CHARS).optional(),
    lessonNote: z.string().trim().min(1).max(DIRECTOR_LESSON_MAX_CHARS).optional(),
    requestId,
  }),
  loose('director-scan-lessons', {
    sessionIds: z.array(z.string().min(1)).max(30).optional(),
    requestId,
  }),
  loose('director-lesson', {
    action: z.enum(['upsert', 'delete']),
    id: z.string().min(1).optional(),
    scope: DirectorLessonScope.optional(),
    projectPath: z.string().nullable().optional(),
    text: z.string().trim().min(1).max(DIRECTOR_LESSON_MAX_CHARS).optional(),
    enabled: z.boolean().optional(),
    requestId,
  }),
  loose('director-reset-session', {
    sessionId: z.string().min(1),
    requestId,
  }),
] as const;

export const directorServerVariants = [
  looseCollection('director-state', {
    snapshot: DirectorStateSnapshot,
  }),
  looseMutatingReply('director-action-result', {
    ok: z.boolean(),
    error: z.string().optional(),
  }),
] as const;
