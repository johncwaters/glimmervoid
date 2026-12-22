import type { JSX } from '@solidjs/web';
import { Button } from '../ui/Button.tsx';
import { PageHeader } from '../ui/PageHeader.tsx';
import { scanAgeText } from './usage-view-core.ts';
import type { UsageRefreshStatus } from './usage-view-core.ts';

type UsageHeaderProps = {
  scanTs: number | null;
  nowMs: number;
  refresh: UsageRefreshStatus;
  onRefresh: () => void;
};

export function UsageHeader(props: UsageHeaderProps): JSX.Element {
  return (
    <PageHeader
      title="Usage"
      meta={props.refresh.text || scanAgeText(props.scanTs, props.nowMs)}
      hasMetaFailure={props.refresh.hasFailure}
      actions={<Button variant="secondary" label="Refresh" action="refresh-usage" disabled={props.refresh.isPending} onClick={() => props.onRefresh()} />}
    />
  );
}
