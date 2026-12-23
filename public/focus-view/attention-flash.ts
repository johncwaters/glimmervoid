const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)');

interface FlashedParts {
  row: HTMLElement | undefined;
  item: HTMLElement | undefined;
  card: HTMLElement | undefined;
}

export function flashAttention({ row, item, card }: FlashedParts) {
  if (reducedMotion?.matches || document.hidden) return;
  if (row?.animate) {
    row.animate(
      [
        { transform: 'scale(1)' },
        { transform: 'scale(1.045)', offset: 0.3 },
        { transform: 'scale(1)' },
      ],
      { duration: 360, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
    );
    item?.animate(
      [{ boxShadow: '0 0 0 3px var(--accent)' }, { boxShadow: '0 0 0 3px transparent' }],
      { duration: 700, easing: 'ease-out' },
    );
  }
  card?.animate?.([{ opacity: 0.8 }, { opacity: 1 }], { duration: 240, easing: 'ease-out' });
}
