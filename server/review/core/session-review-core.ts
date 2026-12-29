import { z } from 'zod';
import { FindingSeverity, ReviewFinding, ReviewVerdict, SessionReviewAgent } from '../../../shared/contracts/session-review.ts';
import type { SessionReviewResult } from '../../../shared/contracts/session-review.ts';
import { UNTRUSTED_PAYLOAD_FILENAME, UNTRUSTED_PREAMBLE } from '../../../shared/contracts/untrusted-payload.ts';
import { isRecord } from '../../../shared/coerce.ts';
import { absolutePathReadRule, bulletsIn, sectionAfter as sectionAmongHeadings } from '../../../shared/lane-report-core.ts';

const SESSION_REVIEW_PROMPT_FILENAME = 'session-review-prompt.txt';
const SESSION_REVIEW_REPORT_FILENAME = 'session-review.md';
const SESSION_REVIEW_BOOTSTRAP_PROMPT = `Read ${SESSION_REVIEW_PROMPT_FILENAME} and follow all instructions in that file`;
const SESSION_REVIEW_UNTRUSTED_SOURCE = 'session-review';
const SESSION_REVIEW_DIFF_MAX_CHARS = 400_000;
const SESSION_REVIEW_REPORT_MAX_BYTES = 512 * 1024;
const SESSION_REVIEW_TIMEOUT_MS = 20 * 60_000;
const SESSION_REVIEW_MODEL_MAX_CHARS = 200;
const REPORT_HEADINGS = ['VERDICT:', 'STRUCTURED_FINDINGS:', 'OVERALL_SUMMARY:', 'GAPS:'] as const;
const FINDING_LINE = /^- file: (.+?) \| line: (\d+|general) \|(?: side: (\w+) \|)? severity: (\w+) \|(?: origin: \w+ \|)? reviewer: (.+?) \|(?: disposition: (\w+) \|)? body: (.+)$/;
const ParsedSessionReview = z.object({
  verdict: ReviewVerdict,
  summary: z.string(),
  findings: z.array(ReviewFinding),
});

interface SessionReviewer {
  agent: SessionReviewAgent;
  model: string | null;
}

interface SessionReviewerOverride {
  agent?: SessionReviewAgent;
  model?: string | null;
}

function readSessionReviewer(raw: unknown, override?: SessionReviewerOverride): SessionReviewer {
  const block = isRecord(raw) ? raw : {};
  const configuredAgent = SessionReviewAgent.safeParse(block.agent);
  const baseAgent: SessionReviewAgent = configuredAgent.success ? configuredAgent.data : 'claude-code';
  const configuredModel = typeof block.model === 'string' ? block.model.trim().slice(0, SESSION_REVIEW_MODEL_MAX_CHARS) : '';
  const overrideAgent = override?.agent ? SessionReviewAgent.safeParse(override.agent) : null;
  const agent = overrideAgent?.success ? overrideAgent.data : baseAgent;
  if (override?.model !== undefined) {
    const explicitModel = typeof override.model === 'string' ? override.model.trim().slice(0, SESSION_REVIEW_MODEL_MAX_CHARS) : '';
    return { agent, model: explicitModel.length > 0 ? explicitModel : null };
  }
  const reuseConfiguredModel = agent === baseAgent;
  return { agent, model: reuseConfiguredModel && configuredModel.length > 0 ? configuredModel : null };
}

function reviewerExtraArgs(agent: SessionReviewAgent, readPaths: readonly string[]): string[] {
  if (agent === 'claude-code') return ['--allowedTools', ...readPaths.flatMap((readPath) => ['Read', 'Glob', 'Grep'].map((tool) => absolutePathReadRule(readPath).replace(/^Read/, tool)))];
  return [];
}

function checkoutAccessLines(reviewer: SessionReviewer, worktreeDir: string): string[] {
  if (reviewer.agent === 'claude-code') {
    return [`The session's checkout is ${worktreeDir}. Read its files with Read, Glob and Grep to check a finding; never edit it.`];
  }
  return ['You cannot read the session\'s checkout, only the diff. Judge from the diff, and name in OVERALL_SUMMARY what you could not check without the surrounding code.'];
}

function diffCutLines(diffChars: number): string[] {
  if (diffChars <= SESSION_REVIEW_DIFF_MAX_CHARS) return [];
  return [`The diff is ${diffChars} characters and the item holds only its first ${SESSION_REVIEW_DIFF_MAX_CHARS}, so later files are missing. Never approve: the verdict is at best REQUEST CHANGES, and OVERALL_SUMMARY says the review is partial.`];
}

function buildSessionReviewPrompt({ worktreeDir, reportPath, reviewer, diffChars }: { worktreeDir: string; reportPath: string; reviewer: SessionReviewer; diffChars: number }): string {
  return [
    'You are an independent reviewer of a coding session\'s uncommitted and unmerged work. Another agent wrote it; you did not.',
    UNTRUSTED_PREAMBLE,
    `The single item in ${UNTRUSTED_PAYLOAD_FILENAME} is the session's diff against its base branch.`,
    ...diffCutLines(diffChars),
    ...checkoutAccessLines(reviewer, worktreeDir),
    'Find what the diff gets wrong: logic defects, broken callers, missing error handling at boundaries, security holes,',
    'and tests that do not test the change. Report only what you can point at in the code. Skip style preferences.',
    '',
    `Report file: use the Write tool to write ${reportPath} with exactly this layout and nothing else:`,
    `- first line: VERDICT: <one of ${ReviewVerdict.options.join(', ')}>`,
    '- then one blank line',
    '- then one line: STRUCTURED_FINDINGS:',
    '- then one line per finding, in exactly this form:',
    '  - file: <path> | line: <line> | side: RIGHT | severity: <severity> | reviewer: <label> | disposition: <disposition> | body: <body>',
    '  where <path> is relative to the checkout root, <line> is a positive line number or the word general,',
    `  <severity> is one of ${FindingSeverity.options.join(', ')}, <label> is a short tag with no | character,`,
    `  <disposition> is one of ${ReviewFinding.shape.disposition.unwrap().options.join(', ')}, and <body> is the problem and its fix on one line.`,
    '  Write the single line (none) when there are no findings.',
    '- then one blank line',
    '- then one line: OVERALL_SUMMARY:',
    '- then one or two plain sentences on why the verdict follows from the findings.',
    'If the review cannot complete, still write the file, with the line VERDICT: FAILED in place of a verdict.',
  ].join('\n');
}

const APPROVING_VERDICTS: ReadonlySet<ReviewVerdict> = new Set(['APPROVE', 'APPROVE WITH NITS']);

function boundedToSeenDiff(outcome: { verdict: ReviewVerdict; summary: string }, diffChars: number): { verdict: ReviewVerdict; summary: string } {
  if (diffChars <= SESSION_REVIEW_DIFF_MAX_CHARS) return outcome;
  const note = `Partial review: the reviewer saw the first ${SESSION_REVIEW_DIFF_MAX_CHARS} of ${diffChars} characters of the diff.`;
  return { verdict: APPROVING_VERDICTS.has(outcome.verdict) ? 'REQUEST CHANGES' : outcome.verdict, summary: [note, outcome.summary].filter((part) => part.length > 0).join(' ') };
}

type SessionReviewOutcome =
  | { ok: true; verdict: ReviewVerdict; summary: string; findings: ReviewFinding[] }
  | { ok: false; reason: string };

function sectionAfter(lines: readonly string[], heading: string): string[] | null {
  return sectionAmongHeadings(lines, heading, REPORT_HEADINGS);
}

function parseFindingLine(line: string): Record<string, unknown> | null {
  const match = FINDING_LINE.exec(line.trim());
  if (!match) return null;
  const [, findingPath, lineText, side, severity, reviewer, disposition, body] = match;
  return {
    path: findingPath.trim(),
    line: lineText === 'general' ? null : Number(lineText),
    side: side ?? 'RIGHT',
    severity,
    reviewer: reviewer.trim(),
    disposition: disposition ?? null,
    body: body.trim(),
  };
}

function parseFindingSection(findingLines: readonly string[]): { findings: Record<string, unknown>[] } | { reason: string } {
  const findings: Record<string, unknown>[] = [];
  for (const line of findingLines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed === '(none)') continue;
    const finding = parseFindingLine(trimmed);
    if (!finding) return { reason: `unreadable finding line: ${trimmed.slice(0, 120)}` };
    findings.push(finding);
  }
  return { findings };
}

function failedRunReason(lines: readonly string[]): string {
  const firstGap = bulletsIn(sectionAfter(lines, 'GAPS:'))[0];
  return firstGap ? `the review run did not complete: ${firstGap}` : 'the review run did not complete (VERDICT: FAILED)';
}

function parseSessionReviewReport(report: string | null): SessionReviewOutcome {
  if (report === null) return { ok: false, reason: 'the reviewer wrote no report' };
  const lines = report.split(/\r?\n/);
  const verdict = /^VERDICT:\s*(.+?)\s*$/m.exec(report)?.[1];
  if (!verdict) return { ok: false, reason: 'the report has no VERDICT line' };
  if (verdict === 'FAILED') return { ok: false, reason: failedRunReason(lines) };
  const findingsSection = sectionAfter(lines, 'STRUCTURED_FINDINGS:');
  const summarySection = sectionAfter(lines, 'OVERALL_SUMMARY:');
  if (!findingsSection || !summarySection) return { ok: false, reason: 'the report is missing STRUCTURED_FINDINGS or OVERALL_SUMMARY' };
  const parsedFindings = parseFindingSection(findingsSection);
  if ('reason' in parsedFindings) return { ok: false, reason: parsedFindings.reason };
  const parsed = ParsedSessionReview.safeParse({ verdict, summary: summarySection.join('\n').trim(), findings: parsedFindings.findings });
  if (!parsed.success) return { ok: false, reason: `the report is invalid: ${parsed.error.issues[0]?.message ?? 'schema mismatch'}` };
  return { ok: true, verdict: parsed.data.verdict, summary: parsed.data.summary, findings: parsed.data.findings };
}

function sessionReviewPasteText(review: SessionReviewResult): string {
  const reviewerName = review.reviewer.model ? `${review.reviewer.agent} (${review.reviewer.model})` : review.reviewer.agent;
  const count = review.findings.length;
  const head = `A read-only reviewer, ${reviewerName}, reviewed this session's diff: ${review.verdict ?? 'no verdict'}, ${count} finding${count === 1 ? '' : 's'}. The operator read them and is passing them on. Judge each one against the code: fix what holds, and say why for any that does not.`;
  const summary = review.summary.trim() ? [`Summary: ${review.summary.trim()}`] : [];
  const findings = review.findings.map((finding, index) => `${index + 1}. ${finding.severity} ${finding.line === null ? finding.path : `${finding.path}:${finding.line}`}\n${finding.body}`);
  return [head, ...summary, ...findings].join('\n\n');
}

export {
  SESSION_REVIEW_BOOTSTRAP_PROMPT, SESSION_REVIEW_DIFF_MAX_CHARS, SESSION_REVIEW_PROMPT_FILENAME, SESSION_REVIEW_REPORT_FILENAME,
  SESSION_REVIEW_REPORT_MAX_BYTES, SESSION_REVIEW_TIMEOUT_MS, SESSION_REVIEW_UNTRUSTED_SOURCE,
  boundedToSeenDiff, buildSessionReviewPrompt, parseSessionReviewReport, readSessionReviewer, reviewerExtraArgs, sessionReviewPasteText,
};
export type { SessionReviewer, SessionReviewerOverride };
