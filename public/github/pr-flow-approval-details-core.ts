import type { PrFlowPendingApproval } from '#shared/contracts/pr-flows.ts';

interface ApprovalDetailLine {
  tag: 'p' | 'pre';
  className: string;
  text: string;
}

function approvalKindLabel(kind: PrFlowPendingApproval['kind']): string {
  if (kind === 'source') return 'Source';
  if (kind === 'action') return 'Action';
  if (kind === 'pack') return 'Pack';
  return 'PR action';
}

export function approvalDetailLines(approval: PrFlowPendingApproval): ApprovalDetailLine[] {
  const repos = approval.repos ? `, on ${approval.repos.join(', ')}` : '';
  if (!approval.pack) {
    return [
      { tag: 'p', className: 'my-pr-thread-meta', text: `${approvalKindLabel(approval.kind)} ${approval.label} (${approval.id}), timeout ${approval.timeoutSeconds}s${repos}` },
      { tag: 'pre', className: 'my-pr-thread-excerpt', text: JSON.stringify(approval.command) },
    ];
  }
  const { requires, missing, commands, rules } = approval.pack;
  const needs = [...requires.env.map((name) => `env ${name}`), ...requires.programs.map((program) => `program ${program}`)];
  const lines = [
    `Pack ${approval.label}, needs ${needs.length === 0 ? 'nothing on this machine' : needs.join(', ')}`,
    ...(missing.length === 0 ? [] : [`Missing here: ${missing.join(', ')}; the pack stays off until this machine has them`]),
  ];
  return [
    ...lines.map((line): ApprovalDetailLine => ({ tag: 'p', className: 'my-pr-thread-meta', text: line })),
    ...rules.map((rule): ApprovalDetailLine => ({ tag: 'pre', className: 'my-pr-thread-excerpt', text: `Rule ${rule}` })),
    ...commands.map((command): ApprovalDetailLine => ({
      tag: 'pre',
      className: 'my-pr-thread-excerpt',
      text: `${approvalKindLabel(command.kind)} ${command.label} (${command.id})${command.repos ? `, on ${command.repos.join(', ')}` : ''}: ${JSON.stringify(command.command)}`,
    })),
  ];
}
