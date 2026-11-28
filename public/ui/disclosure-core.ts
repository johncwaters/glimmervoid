export type DisclosureMarker = 'chevron' | 'plus';

type DisclosureDescriptorInput = {
  marker?: DisclosureMarker;
  open?: boolean;
  class?: string;
  summaryClass?: string;
  bodyClass?: string;
};

type DisclosureDescriptor = {
  className: string;
  summaryClassName: string;
  markerClassName: 'ui-disclosure-marker';
  bodyClassName: string;
  marker: DisclosureMarker;
  open: boolean;
};

type DetailsBlockDescriptor = {
  summary: 'Show details';
  bodyClassName: 'ui-details-block-text';
  text: string;
};

export function disclosureDescriptor(input: DisclosureDescriptorInput = {}): DisclosureDescriptor {
  return {
    className: withExtraClass('ui-disclosure', input.class),
    summaryClassName: withExtraClass('ui-disclosure-summary', input.summaryClass),
    markerClassName: 'ui-disclosure-marker',
    bodyClassName: withExtraClass('ui-disclosure-body', input.bodyClass),
    marker: input.marker ?? 'plus',
    open: input.open ?? false,
  };
}

export function detailsBlockDescriptor(text: string): DetailsBlockDescriptor {
  return {
    summary: 'Show details',
    bodyClassName: 'ui-details-block-text',
    text,
  };
}

function withExtraClass(baseClassName: string, extraClassName: string | undefined): string {
  const trimmedExtraClassName = extraClassName?.trim() ?? '';
  return trimmedExtraClassName ? `${baseClassName} ${trimmedExtraClassName}` : baseClassName;
}
