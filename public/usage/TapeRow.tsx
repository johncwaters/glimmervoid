import type { JSX } from '@solidjs/web';

export function TapeRow(props: { name: string; cost: string; share: string; isTotal?: boolean }): JSX.Element {
  return (
    <div class={{ 'usage-tape-line': true, 'usage-tape-total': props.isTotal === true }}>
      <span class="usage-tape-name">{props.name}</span>
      <span class="usage-tape-leader" aria-hidden="true" />
      <span class="usage-tape-cost">{props.cost}</span>
      <span class="usage-tape-share">{props.share}</span>
    </div>
  );
}
