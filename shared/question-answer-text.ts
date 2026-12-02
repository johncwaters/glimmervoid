export const MULTI_SELECT_SEPARATOR = ', ';
const RECOMMENDED_LABEL_SUFFIX = '(recommended)';

export function isRecommendedOptionLabel(label: string): boolean {
  return label.trim().toLowerCase().endsWith(RECOMMENDED_LABEL_SUFFIX);
}

export function withoutRecommendedSuffix(label: string): string {
  const trimmedLabel = label.trim();
  if (!isRecommendedOptionLabel(trimmedLabel)) return trimmedLabel;
  return trimmedLabel.slice(0, -RECOMMENDED_LABEL_SUFFIX.length).trim();
}
