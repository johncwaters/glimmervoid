import '../../state/collections/github-prs.ts';
import '../../state/collections/my-prs.ts';
import '../../state/collections/pr-flows.ts';
import { announceHostReadyChanged } from '../../host-ready/host-ready-changes.ts';
import type { DashboardHandlerTable } from '../core/message-dispatch-core.ts';

const messageHandlers = {
  'host-ready-changed': announceHostReadyChanged,
} satisfies DashboardHandlerTable;

export { messageHandlers as githubHandlers };
