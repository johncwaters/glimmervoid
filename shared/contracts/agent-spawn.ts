import { z } from 'zod';

import { SAFE_LAUNCH_ARGUMENT_PATTERN } from './agent-models.ts';
import {
  compileStoredOutputContract,
  OUTPUT_CONTRACT_DIALECT,
  OUTPUT_CONTRACT_WIRE_PROFILE,
  OutputContractSchema,
  STORED_OUTPUT_CONTRACT_DIALECTS,
  WireOutputContractSchema,
} from './output-contract-schema.ts';
import type { OutputContract, StoredOutputContractDialect, WireOutputContract } from './output-contract-schema.ts';

export const DONE_MEANS_MAX_LINES = 12;
export { compileStoredOutputContract, OUTPUT_CONTRACT_DIALECT, OUTPUT_CONTRACT_WIRE_PROFILE, STORED_OUTPUT_CONTRACT_DIALECTS, WireOutputContractSchema };
export type { OutputContract, StoredOutputContractDialect, WireOutputContract };

export const DoneMeansLine = z.string({ error: 'each done line must be a string' })
  .trim()
  .min(1, { error: 'a done line must not be empty' })
  .max(200, { error: 'a done line must be at most 200 characters' })
  .regex(/^[^\r\n]*$/, { error: 'a done line must be one line' });

const DoneMeansLines = z.array(DoneMeansLine, { error: 'done must be a list of lines' }).min(1, { error: 'done needs at least one line' }).max(DONE_MEANS_MAX_LINES, { error: `done takes at most ${DONE_MEANS_MAX_LINES} lines` });

export const RESUME_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;

export const SpawnEgress = z.enum(['machine', 'home']);
export type SpawnEgress = z.infer<typeof SpawnEgress>;

export const AgentSpawnRequest = z.object({
  prompt: z.string({ error: 'prompt must be a string' })
    .min(1, { error: 'prompt must not be empty' })
    .max(20000, { error: 'prompt must be at most 20000 characters' })
    .regex(/^(?!\s*-)/, { error: 'prompt must not start with a dash, which the agent CLI would read as an option' }),
  name: z.string({ error: 'name must be a string' }).min(1, { error: 'name must not be empty' }).max(200, { error: 'name must be at most 200 characters' }).optional(),
  agent: z.string({ error: 'agent must be a string' }).min(1, { error: 'agent must not be empty' }).max(40, { error: 'agent must be at most 40 characters' }).optional(),
  model: z.string({ error: 'model must be a string' }).max(200, { error: 'model must be at most 200 characters' }).regex(SAFE_LAUNCH_ARGUMENT_PATTERN, { error: 'model uses only letters, digits and . _ : / [ ] -, because it reaches the agent command line' }).optional(),
  effort: z.string({ error: 'effort must be a string' }).max(40, { error: 'effort must be at most 40 characters' }).regex(SAFE_LAUNCH_ARGUMENT_PATTERN, { error: 'effort uses only letters, digits and . _ : / [ ] -, because it reaches the agent command line' }).optional(),
  done: DoneMeansLines.optional(),
  outputContract: OutputContractSchema.optional(),
  account: z.string({ error: 'account must be a string' }).trim().min(1, { error: 'account must not be empty' }).max(60, { error: 'account must be at most 60 characters' }).optional(),
  resume: z.string({ error: 'resume must be a string' }).regex(RESUME_ID_RE, { error: 'resume must be a conversation id: letters, digits, _ and -, starting with a letter or digit' }).optional(),
  chrome: z.boolean({ error: 'chrome must be true or false' }).optional(),
  machine: z.string({ error: 'machine must be a string' }).trim().min(1, { error: 'machine must not be empty' }).max(40, { error: 'machine must be at most 40 characters' }).optional(),
  egress: SpawnEgress.optional(),
}).strict();
export type AgentSpawnRequest = z.infer<typeof AgentSpawnRequest>;

export const STEERING_MAX_LIMIT = 50;
const OPERATOR_MESSAGES_MAX_COUNT = 10;
const DELEGATION_REF_MAX_COUNT = 20;

export const OperatorMessageSelector = z.union([
  z.literal('latest'),
  z.number().int().positive({ error: 'operatorMessages entry must be a positive integer or "latest"' }),
]);

const DelegationRef = z.string({ error: 'each ref must be a string' })
  .trim()
  .min(1, { error: 'a ref must not be empty' })
  .max(300, { error: 'a ref must be at most 300 characters' })
  .regex(/^[^\r\n]*$/, { error: 'a ref must be one line' });

export const OperatorMessageSelectors = z.array(OperatorMessageSelector, { error: 'operatorMessages must be a list' })
  .min(1, { error: 'operatorMessages needs at least one selector' })
  .max(OPERATOR_MESSAGES_MAX_COUNT, { error: `operatorMessages takes at most ${OPERATOR_MESSAGES_MAX_COUNT} selectors` });

export const DelegationRefs = z.array(DelegationRef, { error: 'refs must be a list' })
  .min(1, { error: 'refs needs at least one entry' })
  .max(DELEGATION_REF_MAX_COUNT, { error: `refs takes at most ${DELEGATION_REF_MAX_COUNT} entries` });

export const AgentSpawnInput = AgentSpawnRequest.extend({
  prompt: z.string({ error: 'prompt must be a string' })
    .min(1, { error: 'prompt must not be empty' })
    .max(20000, { error: 'prompt must be at most 20000 characters' })
    .optional(),
  operatorMessages: OperatorMessageSelectors.optional(),
  refs: DelegationRefs.optional(),
}).strict().superRefine((value, context) => {
  if (!value.prompt?.trim() && !value.operatorMessages) {
    context.addIssue({ code: 'custom', path: ['prompt'], message: 'spawn needs prompt or operatorMessages' });
  }
  if (!value.operatorMessages && value.prompt && /^\s*-/.test(value.prompt)) {
    context.addIssue({ code: 'custom', path: ['prompt'], message: 'prompt must not start with a dash, which the agent CLI would read as an option' });
  }
});

export const AgentSteeringRequest = z.object({
  sinceIndex: z.number().int().nonnegative({ error: 'sinceIndex must be a non-negative integer' }).optional(),
  limit: z.number().int().positive({ error: 'limit must be a positive integer' }).max(STEERING_MAX_LIMIT, { error: `limit must be at most ${STEERING_MAX_LIMIT}` }).optional(),
}).strict();

export const OperatorSteeringPrompt = z.object({
  index: z.number().int().positive(),
  ts: z.number().finite(),
  text: z.string(),
  truncated: z.literal(true).optional(),
}).strict();

export const AgentSteeringReply = z.object({
  ok: z.literal(true),
  rootSessionId: z.string(),
  prompts: z.array(OperatorSteeringPrompt),
  total: z.number().int().nonnegative(),
  truncated: z.boolean(),
}).strict();

export type AgentSpawnInput = z.infer<typeof AgentSpawnInput>;
export type OperatorMessageSelector = z.infer<typeof OperatorMessageSelector>;
export type AgentSteeringRequest = z.infer<typeof AgentSteeringRequest>;
export type OperatorSteeringPrompt = z.infer<typeof OperatorSteeringPrompt>;
export type AgentSteeringReply = z.infer<typeof AgentSteeringReply>;
