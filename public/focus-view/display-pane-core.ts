const NUMBER_FORMAT = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });

export function displayCellText(cell: string | number): string {
  return typeof cell === 'number' ? NUMBER_FORMAT.format(cell) : cell;
}

export function shareOfLargest(value: number, largestValue: number): number {
  if (largestValue <= 0) return 0;
  return value / largestValue;
}
