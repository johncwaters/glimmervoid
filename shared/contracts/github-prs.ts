import { z } from 'zod';
import { githubRepoKey } from '../git-text.ts';
import { CommitSha } from './github-ids.ts';
import { GithubPrsFreshness } from './github-polling.ts';
import { MyPr, MyPrSearchNode, pullRequestKeyFormat } from './my-prs.ts';
import { WorkflowPr, WorkflowSearchNode } from './workflows.ts';

export const GithubPrKey = z.string().refine((key) => pullRequestKeyFormat.safeParse(key).success
  && key === key.toLowerCase() && Number.isSafeInteger(Number(key.slice(key.lastIndexOf('#') + 1))));
export type GithubPrKey = z.infer<typeof GithubPrKey>;

export function comparablePrKey(pr: { repo: string; number: number }): string {
  return `${githubRepoKey(pr.repo)}#${pr.number}`;
}

export const GithubPrLightSearchNode = z.object({
  repository: MyPrSearchNode.shape.repository.pick({ nameWithOwner: true }),
  number: MyPrSearchNode.shape.number,
  updatedAt: MyPrSearchNode.shape.updatedAt,
  headRefOid: MyPrSearchNode.shape.headRefOid,
  state: MyPrSearchNode.shape.state,
  commits: z.object({ nodes: z.array(z.object({ commit: z.object({
    statusCheckRollup: z.object({ state: MyPr.shape.checks.shape.state }).nullable(),
  }) })) }),
  reviewDecision: MyPrSearchNode.shape.reviewDecision,
  mergeable: MyPrSearchNode.shape.mergeable,
});
export type GithubPrLightSearchNode = z.infer<typeof GithubPrLightSearchNode>;

const GithubPrDetailReviews = z.object({ nodes: z.array(MyPrSearchNode.shape.latestReviews.shape.nodes.element.extend({
  commit: z.object({ oid: z.string() }).nullable().optional(),
})) });

export const GithubPrDetailNode = MyPrSearchNode.extend({
  author: WorkflowSearchNode.shape.author.unwrap().extend({ __typename: z.string().optional() }).nullable(),
  authorAssociation: z.string().optional(),
  labels: WorkflowSearchNode.shape.labels,
  comments: WorkflowSearchNode.shape.comments,
  latestReviews: GithubPrDetailReviews,
  reviewHistory: GithubPrDetailReviews.optional(),
  writerOpinionatedReviews: MyPrSearchNode.shape.latestOpinionatedReviews.optional(),
  baseRepository: z.object({ defaultBranchRef: z.object({ name: z.string() }).nullable() }).nullable().optional(),
});
export type GithubPrDetailNode = z.infer<typeof GithubPrDetailNode>;

export const GithubPr = z.strictObject({
  key: GithubPrKey, id: MyPrSearchNode.shape.id,
  repo: MyPr.shape.repo, number: MyPr.shape.number, title: MyPr.shape.title, url: MyPr.shape.url,
  author: WorkflowPr.shape.author, isAuthorBot: z.boolean(), isAuthorOrgMember: z.boolean().nullable(), labels: WorkflowPr.shape.labels, commentCount: WorkflowPr.shape.commentCount,
  isDraft: MyPr.shape.isDraft, state: MyPr.shape.state,
  createdAt: MyPr.shape.createdAt, mergedAt: MyPr.shape.mergedAt, updatedAt: MyPr.shape.updatedAt,
  baseRefName: MyPr.shape.baseRefName, baseRefOid: MyPr.shape.baseRefOid, defaultBranch: z.string().nullable().optional(),
  headRefName: MyPr.shape.headRefName, headRefOid: MyPr.shape.headRefOid,
  isCrossRepository: MyPr.shape.isCrossRepository, isInMergeQueue: MyPr.shape.isInMergeQueue,
  mergeMethod: MyPr.shape.mergeMethod, mergeable: MyPr.shape.mergeable, mergeStateStatus: MyPr.shape.mergeStateStatus,
  reviewDecision: MyPr.shape.reviewDecision, checks: MyPr.shape.checks.strict(), rollupState: MyPr.shape.checks.shape.state,
  unresolvedThreads: MyPr.shape.unresolvedThreads, threads: z.array(MyPr.shape.threads.element.strict()), reviewItems: MyPr.shape.reviewItems,
  behindBy: MyPr.shape.behindBy, reviewRequests: z.array(MyPr.shape.reviewRequests.element.strict()),
  approvals: MyPr.shape.approvals, reviews: z.array(MyPr.shape.reviews.element.extend({ commit: CommitSha.nullable() }).strict()),
  reviewHistory: z.array(MyPr.shape.reviews.element.extend({ commit: CommitSha.nullable() }).strict()).optional(),
  opinionatedWriterReviewStates: z.array(z.string()),
  additions: MyPr.shape.additions, deletions: MyPr.shape.deletions,
}).refine((pr) => pr.key === comparablePrKey(pr));
export type GithubPr = z.infer<typeof GithubPr>;

export const GithubPrsFrame = z.looseObject({
  type: z.literal('github-prs'),
  ts: z.number().finite().nonnegative(),
  prs: z.record(GithubPrKey, GithubPr).refine((prs) => Object.entries(prs).every(([key, pr]) => key === pr.key)),
  freshness: GithubPrsFreshness,
});
export type GithubPrsFrame = z.infer<typeof GithubPrsFrame>;
