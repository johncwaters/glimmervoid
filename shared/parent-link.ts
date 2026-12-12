import type { ParentLink } from './contracts/session.ts';

export function ownerIdOf(parent: ParentLink | null | undefined): string | null {
  return parent && parent.box === null ? parent.sessionId : null;
}

export function branchParentIdOf(parent: ParentLink | null | undefined): string | null {
  return parent?.box ? parent.sessionId : null;
}
