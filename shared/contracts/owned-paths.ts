import { z } from 'zod';
import { VersionOneEntriesDocument } from './versioned-entries.ts';

export const OwnedPathOwner = z.string().regex(/^(session|lane):[A-Za-z0-9._:#-]+$/);
export type OwnedPathOwner = z.infer<typeof OwnedPathOwner>;

export const OwnedPathEntry = z.strictObject({
  path: z.string().min(1),
  owner: OwnedPathOwner,
  kind: z.enum(['git-worktree', 'folder']),
  projectPath: z.string().min(1).nullable(),
  branch: z.string().min(1).nullable(),
});
export type OwnedPathEntry = z.infer<typeof OwnedPathEntry>;

export const OwnedPathsLedger = VersionOneEntriesDocument;
export type OwnedPathsLedger = VersionOneEntriesDocument;
