import { z } from 'zod';

import { STORED_OUTPUT_CONTRACT_DIALECTS } from './agent-spawn.ts';
import { ProjectConfig } from './config.ts';
import { CHILD_MESSAGE_LIMITS, LinkedHomeId, PlacedChildId } from './machines.ts';
import { ChildStopReason } from './session.ts';

export const StoredMailbox = z.strictObject({
  unread: z.array(z.strictObject({
    author: z.enum(['parent', 'child', 'sibling', 'peer', 'glimmervoid']),
    text: z.string(),
    at: z.number(),
    wakes: z.boolean(),
    stopReason: ChildStopReason.optional(),
    seq: z.number().int().positive(),
    readOffset: z.number().int().nonnegative(),
  })),
  nextSeq: z.number().int().positive(),
  droppedCount: z.number().int().nonnegative(),
});

export const LinkedHomeKind = z.enum(['inbound', 'hand']);
export type LinkedHomeKind = z.infer<typeof LinkedHomeKind>;

const StoredHeldFor = z.strictObject({
  homeId: LinkedHomeId,
  deviceId: z.string().min(1),
  linkKind: LinkedHomeKind.optional(),
  parentName: z.string(),
  isWorktreeKept: z.boolean(),
  withdrawnSeqs: z.array(z.number().int().positive()).max(CHILD_MESSAGE_LIMITS.withdrawnSeqs),
});
export type StoredHeldFor = z.infer<typeof StoredHeldFor>;

export const WaitCause = z.enum(['agent-missing', 'home-unpaired']);
export type WaitCause = z.infer<typeof WaitCause>;

export const StoredOutputContract = z.strictObject({
  target: z.enum(STORED_OUTPUT_CONTRACT_DIALECTS),
  schema: z.record(z.string(), z.unknown()),
});
export type StoredOutputContract = z.infer<typeof StoredOutputContract>;

const StoredSpawnedChild = z.strictObject({
  project: ProjectConfig.safeExtend({ id: PlacedChildId, name: z.string().min(1) }),
  agentId: z.string().min(1),
  agentDepth: z.number().int().positive(),
  parentId: z.string().min(1),
  brief: z.string(),
  doneMeans: z.array(z.string()),
  outputContract: StoredOutputContract.optional(),
  usesBrowserExtension: z.boolean(),
  hadWorktree: z.boolean(),
  ending: z.strictObject({ cause: z.enum(['exited', 'operator', 'parent-closed', 'parent-ended']), isSettled: z.boolean(), isDiscardRequested: z.literal(true).optional() }).nullable(),
  reportPhase: z.enum(['open', 'reported']),
  toldWaitCause: WaitCause.optional(),
  toParent: StoredMailbox,
  toChild: StoredMailbox,
  heldFor: StoredHeldFor.optional(),
  isHomeEgress: z.boolean().optional(),
});
export type StoredSpawnedChild = z.infer<typeof StoredSpawnedChild>;

export const SpawnedChildFile = z.strictObject({ version: z.literal(1), child: StoredSpawnedChild });
export type SpawnedChildFile = z.infer<typeof SpawnedChildFile>;
