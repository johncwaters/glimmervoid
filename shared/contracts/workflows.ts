import { z } from 'zod';
import { CommitSha } from './github-ids.ts';
import { MyPrSearchNode, repositoryName } from './my-prs.ts';
import { GH_SEGMENT } from './github-ids.ts';
import { githubRepoKey } from '../git-text.ts';
import { WORKFLOWS_MAX_CONCURRENT_SESSIONS_RANGE } from '../settings-ranges.ts';

const WORKFLOW_TRIGGERS = Object.freeze(['opened', 'checks-failed', 'review-requested', 'approved', 'commented', 'merged'] as const);
const WORKFLOW_ACTION_TYPES = Object.freeze(['notify', 'spawn', 'label', 'comment', 'deliver'] as const);
const WORKFLOW_PROMPT_TEMPLATE_MAX_CHARACTERS = 20000;
const WORKFLOW_COMMENT_BODY_MAX_CHARACTERS = 65536;
const WORKFLOW_LABEL_NAME_MAX_CHARACTERS = 50;
export const DEFAULT_WORKFLOW_MAX_CONCURRENT_SESSIONS = 2;
export const DEFAULT_WORKFLOW_MAX_ACTIONS_PER_POLL = 20;

const RULE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const UNSAFE_LABEL_NAME = /[\x00-\x1f\x7f,]|^-/;

const integerInRange = (field: string, range: { min: number; max: number }) => {
  const message = `${field} must be an integer between ${range.min} and ${range.max}`;
  return z.number({ error: message }).int({ error: message }).min(range.min, { error: message }).max(range.max, { error: message });
};
const workflowsEnabled = z.boolean({ error: 'workflows.enabled must be a boolean' });
const workflowsMaxConcurrentSessions = integerInRange('workflows.maxConcurrentSessions', WORKFLOWS_MAX_CONCURRENT_SESSIONS_RANGE);

const nonEmptyList = <Item extends z.ZodType>(field: string, item: Item) => z.array(item, { error: `${field} must be an array` })
  .min(1, { error: `${field} must list at least one entry when present` });

export const WorkflowLabelName = z.string({ error: 'a workflow label name must be a string' })
  .trim()
  .min(1, { error: 'a workflow label name must not be empty' })
  .max(WORKFLOW_LABEL_NAME_MAX_CHARACTERS, { error: `a workflow label name must be at most ${WORKFLOW_LABEL_NAME_MAX_CHARACTERS} characters` })
  .refine((name) => !UNSAFE_LABEL_NAME.test(name), { error: 'a workflow label name must not start with a dash or hold a comma or control character' });

export const WorkflowCommentBody = z.string({ error: 'a workflow comment body must be a string' })
  .min(1, { error: 'a workflow comment body must not be empty' })
  .max(WORKFLOW_COMMENT_BODY_MAX_CHARACTERS, { error: `a workflow comment body must be at most ${WORKFLOW_COMMENT_BODY_MAX_CHARACTERS} characters` })
  .refine((body) => body.trim().length > 0, { error: 'a workflow comment body must not be blank' });

export const WorkflowTrigger = z.enum(WORKFLOW_TRIGGERS, { error: `workflows.rules[].trigger must be one of ${WORKFLOW_TRIGGERS.join(', ')}` });
export type WorkflowTrigger = z.infer<typeof WorkflowTrigger>;

const WRITE_PATH_PREFIX = /^(?!\/)(?!.*(?:^|\/)\.\.?(?:\/|$))(?!\.git\/)(?!\.github\/)[A-Za-z0-9._/-]{1,200}\/$/;

export const WorkflowWriteTarget = z.strictObject({
  repo: repositoryName,
  paths: nonEmptyList('workflows.rules[].actions[].writes.paths', z.string({ error: 'workflows.rules[].actions[].writes.paths must hold folder paths' })
    .regex(WRITE_PATH_PREFIX, { error: 'workflows.rules[].actions[].writes.paths must hold relative folder paths ending in /, outside .git/ and .github/, with no . or .. segment' })),
}, { error: 'workflows.rules[].actions[].writes must be an object with repo and paths' });
export type WorkflowWriteTarget = z.infer<typeof WorkflowWriteTarget>;

export const WorkflowAction = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('notify') }),
  z.strictObject({
    type: z.literal('spawn'),
    promptTemplate: z.string({ error: 'a spawn action needs a promptTemplate string' })
      .min(1, { error: 'a spawn action promptTemplate must not be empty' })
      .max(WORKFLOW_PROMPT_TEMPLATE_MAX_CHARACTERS, { error: `a spawn action promptTemplate must be at most ${WORKFLOW_PROMPT_TEMPLATE_MAX_CHARACTERS} characters` })
      .refine((template) => template.trim().length > 0, { error: 'a spawn action promptTemplate must not be blank' }),
    writes: WorkflowWriteTarget.optional(),
  }),
  z.strictObject({ type: z.literal('label'), name: WorkflowLabelName }),
  z.strictObject({ type: z.literal('comment'), body: WorkflowCommentBody }),
  z.strictObject({
    type: z.literal('deliver'),
    submit: z.boolean({ error: 'a deliver action submit must be a boolean' }).default(false),
  }),
], { error: `workflows.rules[].actions[].type must be one of ${WORKFLOW_ACTION_TYPES.join(', ')}` });
export type WorkflowAction = z.infer<typeof WorkflowAction>;

const WorkflowFilters = z.strictObject({
  mine: z.boolean({ error: 'workflows.rules[].filters.mine must be a boolean' }).optional(),
  teamReviewRequested: z.boolean({ error: 'workflows.rules[].filters.teamReviewRequested must be a boolean' }).optional(),
  authors: nonEmptyList('workflows.rules[].filters.authors', z.string({ error: 'workflows.rules[].filters.authors must hold GitHub logins' })
    .regex(GH_SEGMENT, { error: 'workflows.rules[].filters.authors must hold GitHub logins' })).optional(),
  labels: nonEmptyList('workflows.rules[].filters.labels', WorkflowLabelName).optional(),
  baseBranches: nonEmptyList('workflows.rules[].filters.baseBranches', z.string({ error: 'workflows.rules[].filters.baseBranches must hold branch names' })
    .min(1, { error: 'workflows.rules[].filters.baseBranches must hold branch names' })).optional(),
}, { error: 'workflows.rules[].filters must be an object' });

const WorkflowRuleId = z.string({ error: 'workflows.rules[].id must be a string' })
  .regex(RULE_ID, { error: 'workflows.rules[].id must be 1 to 64 lowercase letters, digits and dashes, starting with a letter or digit' });
const WorkflowRuleEnabled = z.boolean({ error: 'workflows.rules[].enabled must be a boolean' });

export const WorkflowRule = z.strictObject({
  id: WorkflowRuleId,
  name: z.string({ error: 'workflows.rules[].name must be a string' })
    .trim()
    .min(1, { error: 'workflows.rules[].name must not be empty' })
    .max(80, { error: 'workflows.rules[].name must be at most 80 characters' }),
  enabled: WorkflowRuleEnabled.default(false),
  repos: nonEmptyList('workflows.rules[].repos', repositoryName),
  filters: WorkflowFilters.default({}),
  trigger: WorkflowTrigger,
  actions: nonEmptyList('workflows.rules[].actions', WorkflowAction),
}, { error: 'workflows.rules[] must be an object' }).superRefine((rule, ctx) => {
  const watchedRepoKeys = new Set(rule.repos.map(githubRepoKey));
  for (const [index, action] of rule.actions.entries()) {
    if (action.type === 'spawn' && action.writes && watchedRepoKeys.has(githubRepoKey(action.writes.repo))) {
      ctx.addIssue({ code: 'custom', path: ['actions', index, 'writes', 'repo'], message: `workflows.rules[].actions[].writes.repo must not be one of the repositories the rule watches, so a pull request can never steer writes to its own repository` });
    }
    if (action.type === 'deliver' && action.submit && rule.filters.mine !== true) {
      ctx.addIssue({ code: 'custom', path: ['actions', index, 'submit'], message: 'workflows.rules[].actions[].submit may be true only when filters.mine is true, so unattended auto-submit never runs on another author\'s pull request' });
    }
  }
});
export type WorkflowRule = z.infer<typeof WorkflowRule>;

export const WorkflowsSettings = z.strictObject({
  enabled: workflowsEnabled.default(true),
  maxConcurrentSessions: workflowsMaxConcurrentSessions.default(DEFAULT_WORKFLOW_MAX_CONCURRENT_SESSIONS),
  rules: z.array(WorkflowRule, { error: 'workflows.rules must be an array' }).default([]),
}, { error: 'workflows must be an object' }).superRefine((settings, ctx) => {
  const claimedIds = new Set<string>();
  for (const [index, rule] of settings.rules.entries()) {
    if (!claimedIds.has(rule.id)) {
      claimedIds.add(rule.id);
      continue;
    }
    ctx.addIssue({ code: 'custom', path: ['rules', index, 'id'], message: `workflows.rules[${index}].id "${rule.id}" is declared more than once` });
  }
});
export type WorkflowsSettings = z.infer<typeof WorkflowsSettings>;

const WorkflowRuleToggle = z.strictObject({
  id: WorkflowRuleId,
  enabled: WorkflowRuleEnabled,
}, { error: 'a dashboard update of workflows.rules[] carries only id and enabled' });

export const WorkflowsSettingsUpdate = z.strictObject({
  enabled: workflowsEnabled.optional(),
  maxConcurrentSessions: workflowsMaxConcurrentSessions.optional(),
  rules: z.array(WorkflowRuleToggle, { error: 'workflows.rules must be an array' }).optional(),
}, { error: 'a dashboard update of workflows carries only enabled, maxConcurrentSessions and rule toggles' });
export type WorkflowsSettingsUpdate = z.infer<typeof WorkflowsSettingsUpdate>;

const nonnegativeInteger = z.number().int().nonnegative();
const checksState = z.enum(['SUCCESS', 'FAILURE', 'PENDING', 'ERROR', 'EXPECTED']).nullable();

export const WorkflowSearchNode = MyPrSearchNode.extend({
  author: z.object({ login: z.string() }).nullable(),
  labels: z.object({ nodes: z.array(z.object({ name: z.string() })) }),
  comments: z.object({ totalCount: nonnegativeInteger }),
});
export type WorkflowSearchNode = z.infer<typeof WorkflowSearchNode>;

export const WorkflowPr = z.strictObject({
  repo: repositoryName,
  number: z.number().int().positive(),
  title: z.string(),
  url: z.url(),
  author: z.string().nullable(),
  state: z.enum(['OPEN', 'MERGED', 'CLOSED']),
  createdAt: z.string(),
  mergedAt: z.string().nullable(),
  isDraft: z.boolean(),
  isCrossRepository: z.boolean(),
  baseRefName: z.string(),
  headRefName: z.string().min(1),
  headRefOid: CommitSha,
  labels: z.array(z.string()),
  commentCount: nonnegativeInteger,
  reviewThreadCommentCounts: z.record(z.string(), nonnegativeInteger).optional(),
  reviewRequests: z.array(z.string()),
  checksState,
  reviewDecision: z.enum(['APPROVED', 'CHANGES_REQUESTED', 'REVIEW_REQUIRED']).nullable(),
});
export type WorkflowPr = z.infer<typeof WorkflowPr>;

export const WorkflowRepoSnapshot = z.strictObject({
  polledAtMs: nonnegativeInteger,
  prs: z.array(WorkflowPr),
});
export type WorkflowRepoSnapshot = z.infer<typeof WorkflowRepoSnapshot>;

export const WorkflowsState = z.strictObject({
  repos: z.record(z.string().regex(/^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/), WorkflowRepoSnapshot),
  deliveries: z.record(z.string(), z.string()).default({}),
});
export type WorkflowsState = z.infer<typeof WorkflowsState>;
