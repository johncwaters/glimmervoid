export interface CounterCell {
  key: string;
  char: string;
  isDigit: boolean;
  isAccent: boolean;
}

export function counterCells(text: string, accentFromIndex: number | null): CounterCell[] {
  const characters = [...text];
  return characters.map((char, charIndex) => {
    const isDigit = /^[0-9]$/.test(char);
    return {
      key: `place-${characters.length - charIndex}`,
      char,
      isDigit,
      isAccent: isDigit && accentFromIndex !== null && charIndex >= accentFromIndex,
    };
  });
}

export function moneyCounterText(usd: number): string {
  const shownUsd = Number.isFinite(usd) && usd > 0 ? usd : 0;
  return `$${shownUsd.toFixed(2).padStart(7, '0')}`;
}

export function usedCounterText(usedPct: number): string {
  return `${String(Math.min(999, Math.max(0, Math.round(usedPct)))).padStart(3, '0')}%`;
}
