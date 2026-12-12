import type { JSX } from '@solidjs/web';
import type { PackThemeSwatch } from '#shared/contracts/control/pack-messages.ts';

interface ThemeMiniatureProps {
  swatch: PackThemeSwatch;
}

export function ThemeMiniature(props: ThemeMiniatureProps): JSX.Element {
  return (
    <svg class="pack-theme-miniature" viewBox="0 0 160 100" preserveAspectRatio="xMinYMin slice" aria-hidden="true">
      <rect width="160" height="100" fill={props.swatch.bg} />
      <rect width="44" height="100" fill={props.swatch.card} />
      <rect x="8" y="12" width="22" height="4" rx="1" fill={props.swatch.accent} />
      <rect x="8" y="26" width="28" height="3" rx="1" fill={props.swatch.text} opacity="0.75" />
      <rect x="8" y="35" width="20" height="3" rx="1" fill={props.swatch.text} opacity="0.45" />
      <rect x="8" y="44" width="25" height="3" rx="1" fill={props.swatch.text} opacity="0.45" />
      <rect x="54" y="12" width="96" height="76" rx="3" fill={props.swatch.card} />
      <rect x="62" y="22" width="40" height="4" rx="1" fill={props.swatch.text} />
      <rect x="62" y="34" width="76" height="3" rx="1" fill={props.swatch.text} opacity="0.5" />
      <rect x="62" y="43" width="64" height="3" rx="1" fill={props.swatch.text} opacity="0.5" />
      <rect x="62" y="52" width="70" height="3" rx="1" fill={props.swatch.text} opacity="0.5" />
      <rect x="62" y="68" width="30" height="10" rx="2" fill={props.swatch.accent} />
    </svg>
  );
}
