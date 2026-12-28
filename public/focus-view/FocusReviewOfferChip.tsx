import type { JSX } from '@solidjs/web';
import { Show, createMemo, createSignal, onSettled } from 'solid-js';
import type { SessionReviewAgent } from '#shared/contracts/session-review.ts';
import { dismissReviewOffer, onReviewChange, reviewOfferOf, runSessionReview } from '../review/review-store.ts';
import { Button } from '../ui/Button.tsx';

export function FocusReviewOfferChip(props: {
  sessionId: string | null;
  onOpenChanges: (sessionId: string) => void;
}): JSX.Element {
  const [version, setVersion] = createSignal(0);

  onSettled(() => onReviewChange((changedSessionId) => {
    if (changedSessionId !== props.sessionId) return;
    setVersion((count) => count + 1);
  }));

  const offer = createMemo(() => {
    version();
    const id = props.sessionId;
    return id ? reviewOfferOf(id) : null;
  });

  const acceptOffer = (agent: SessionReviewAgent): void => {
    const id = props.sessionId;
    if (!id) return;
    runSessionReview(id, agent);
    props.onOpenChanges(id);
  };

  const dismiss = (): void => {
    const id = props.sessionId;
    if (!id) return;
    dismissReviewOffer(id);
  };

  return (
    <Show when={offer()}>
      {(currentOffer) => (
        <section class="focus-review-offer" aria-label="Cross-lab review offer">
          <Button
            variant="secondary"
            size="small"
            label={currentOffer().label}
            action="focus-review-offer"
            onClick={() => acceptOffer(currentOffer().agent)}
          />
          <Button
            variant="quiet"
            size="small"
            label="Dismiss"
            action="dismiss-focus-review-offer"
            onClick={dismiss}
          />
        </section>
      )}
    </Show>
  );
}
