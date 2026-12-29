export const REVIEWER_REPORT = [
  'VERDICT: REQUEST CHANGES',
  'STRUCTURED_FINDINGS:',
  '- file: team-docs/posthog-private/runbooks/knowledge-writer-break-glass.md | line: 22 | severity: HIGH | reviewer: claude | body: The runbook says every missing prerequisite silently blocks work, but the rollout guide says a missing GITHUB_APP_SLUG disables the open pull request cap, so an operator following it would wait on a block that never comes.',
  '- file: team-docs/procedures/knowledge-writer-resume-after-a-break.md | line: 8 | severity: MEDIUM | reviewer: claude | body: Checking only the flags in Break glass misses knowledge-writer-open-prs-authors. Its release condition can change who gets pull requests after a resume.',
  '- file: .github/workflows/ci.yml | line: general | severity: LOW | reviewer: claude | body: The heading regex counts lines inside fenced code blocks as headings, so a shell example containing a Setup heading can make a broken link pass.',
  'OVERALL_SUMMARY:',
  'The runbook misstates the effect of a missing cap prerequisite, the resume checklist omits the author rollout condition, and the link checker can misclassify anchors.',
  'GAPS:',
  '- none',
].join('\n');
