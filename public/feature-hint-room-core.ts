const MIN_HINT_CARD_WIDTH_PX = 200;
const SUBPIXEL_SLACK_PX = 0.5;

interface HintCardSizes {
  cardWidth: number;
  cardInnerHeight: number;
  contentHeight: number;
}

export function hasRoomForHintCard({ cardWidth, cardInnerHeight, contentHeight }: HintCardSizes): boolean {
  if (cardWidth < MIN_HINT_CARD_WIDTH_PX) return false;
  return contentHeight <= cardInnerHeight + SUBPIXEL_SLACK_PX;
}
