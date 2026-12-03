import type { ParentLink } from './contracts/session.ts';
import { isRecord } from './coerce.ts';

export function ownerIdOf(parent: ParentLink | null | undefined): string | null {
  return parent && parent.box === null ? parent.sessionId : null;
}

export function branchParentIdOf(parent: ParentLink | null | undefined): string | null {
  return parent?.box ? parent.sessionId : null;
}

export function isStudioProjectShape(project: { isStudioMain?: unknown; parent?: unknown }): boolean {
  return project.isStudioMain === true || (isRecord(project.parent) && Boolean(project.parent.box));
}
