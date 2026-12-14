import type { JSX } from '@solidjs/web';
import { Button } from '../ui/Button.tsx';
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
    <header class="usage-header">
      <div class="usage-header-title">
        <h1 class="usage-title">Usage</h1>
        <span class="usage-scan-age">{scanAgeText(props.scanTs, props.nowMs)}</span>
      </div>
      <div class="usage-header-controls">
        <span class="usage-refresh-status" data-state={props.refresh.hasFailure ? 'error' : (props.refresh.isPending ? 'pending' : 'idle')}>
          {props.refresh.text}
        </span>
        <Button variant="secondary" label="Refresh" action="refresh-usage" disabled={props.refresh.isPending} onClick={() => props.onRefresh()} />
      </div>
    </header>
  );
}
