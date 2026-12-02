export const MULTI_SELECT_SEPARATOR = ', ';
export const RECOMMENDED_OPTION_MARK = '(Recommended)';
const LOWERCASE_RECOMMENDED_MARK = RECOMMENDED_OPTION_MARK.toLowerCase();

export function isRecommendedOptionLabel(label: string): boolean {
  const lowercaseLabel = label.trim().toLowerCase();
  return lowercaseLabel.startsWith(LOWERCASE_RECOMMENDED_MARK) || lowercaseLabel.endsWith(LOWERCASE_RECOMMENDED_MARK);
}

export function withoutRecommendedMark(label: string): string {
  const trimmedLabel = label.trim();
  if (!isRecommendedOptionLabel(trimmedLabel)) return trimmedLabel;
  if (trimmedLabel.toLowerCase().startsWith(LOWERCASE_RECOMMENDED_MARK)) return trimmedLabel.slice(RECOMMENDED_OPTION_MARK.length).trim();
  return trimmedLabel.slice(0, -RECOMMENDED_OPTION_MARK.length).trim();
}
