import type { DisplayChecklist, DisplayCommentDecision, DisplayComments, DisplayConfirm, DisplayForm, DisplayFormField, DisplaySubmission } from '../../shared/contracts/display-components.ts';
import { SessionDisplay } from '../../shared/contracts/session-displays.ts';
import type { DisplayElement } from '../../shared/contracts/session-displays.ts';
import { fencedBlock, withoutControlCharacters } from '../../shared/lane-report-core.ts';
import { deliveredValueMasker, maskSecrets } from '../../shared/secret-patterns.ts';
import { withSentMarks } from './core/checklist-marks-core.ts';
import { shownViewOf, withReplacedView } from './core/kept-views-core.ts';
import type { KeptViews } from './core/kept-views-core.ts';

const C0_AND_C1_CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]+/g;

function cleanPart(value: string, deliveredSecretValues: readonly string[]): string {
  const preMasked = maskSecrets(value, deliveredSecretValues);
  const stripped = withoutControlCharacters(preMasked).replace(C0_AND_C1_CONTROL_CHARS, '').trim();
  return maskSecrets(stripped, deliveredSecretValues);
}

const CONTROL_CHARS_EXCEPT_TAB_AND_NEWLINE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]+/g;

function cleanBlock(value: string, deliveredSecretValues: readonly string[]): string {
  const maskDelivered = deliveredValueMasker(deliveredSecretValues);
  return maskDelivered(maskDelivered(value).replace(/\r\n?/g, '\n').replace(CONTROL_CHARS_EXCEPT_TAB_AND_NEWLINE, ''));
}

function validateConfirm(
  element: DisplayConfirm,
  submission: Extract<DisplaySubmission, { kind: 'confirm' }>,
  answeredAt: number,
): { ok: true; next: DisplayConfirm; text: (secrets: readonly string[]) => string } | { ok: false; error: string } {
  if (element.outcome !== undefined) return { ok: false, error: 'This confirmation has already been answered' };
  const trimmedNote = submission.note?.trim();
  if (trimmedNote && element.allowNote !== true) return { ok: false, error: 'This confirmation does not accept a note' };
  const outcome = { confirmed: submission.confirmed, ...(trimmedNote ? { note: trimmedNote } : {}), answeredAt };
  const verdict = submission.confirmed ? element.confirmLabel : (element.cancelLabel ?? 'Cancelled');
  return {
    ok: true,
    next: { ...element, outcome },
    text: (secrets) => {
      const heading = cleanPart(element.title, secrets);
      const lines = [`Display confirm (${heading}): ${cleanPart(verdict, secrets)}`];
      if (trimmedNote) lines.push(`Note: ${cleanPart(trimmedNote, secrets)}`);
      return maskSecrets(lines.join('\n'), secrets);
    },
  };
}

function validateChecklist(
  element: DisplayChecklist,
  submission: Extract<DisplaySubmission, { kind: 'checklist' }>,
  answeredAt: number,
  viewTitle: string,
): { ok: true; next: DisplayChecklist; text: (secrets: readonly string[]) => string } | { ok: false; error: string } {
  if (element.interactive !== true) return { ok: false, error: 'That checklist is read-only' };
  if (element.submission !== undefined) return { ok: false, error: 'This checklist has already been submitted' };
  const itemById = new Map(element.items.map((item) => [item.id, item]));
  const uniqueIds = [...new Set(submission.checkedIds)];
  if (uniqueIds.some((id) => !itemById.has(id))) return { ok: false, error: 'Checklist contains an unknown item id' };
  const checkedSet = new Set(uniqueIds);
  const nextItems = element.items.map((item) => ({ ...item, status: checkedSet.has(item.id) ? ('done' as const) : ('todo' as const) }));
  return {
    ok: true,
    next: { ...element, items: nextItems, submission: { checkedIds: uniqueIds, answeredAt } },
    text: (secrets) => {
      const heading = cleanPart(element.title ?? viewTitle, secrets);
      const labels = uniqueIds.map((id) => cleanPart(itemById.get(id)?.label ?? id, secrets));
      const summary = labels.length === 0 ? 'none checked' : labels.join(', ');
      return maskSecrets(`Display checklist (${heading}): ${uniqueIds.length}/${element.items.length} checked (${summary})`, secrets);
    },
  };
}

type CommentDraft = DisplayComments['drafts'][number];

function storedDecisionOf(draft: CommentDraft, decision: DisplayCommentDecision): DisplayCommentDecision {
  if (!decision.isApproved) return { isApproved: false };
  const isEdited = decision.body !== undefined && decision.body !== draft.body;
  return isEdited ? { isApproved: true, body: decision.body } : { isApproved: true };
}

function commentDeliveryText(draft: CommentDraft, decision: DisplayCommentDecision, draftNumber: number, secrets: readonly string[]): string {
  const target = draft.to === undefined ? 'new comment' : `reply to ${cleanPart(draft.to, secrets)}`;
  const heading = `${draftNumber}. ${target}${draft.url === undefined ? '' : ` (${cleanPart(draft.url, secrets)})`}`;
  if (!decision.isApproved) return `${heading}: do not post`;
  const verdict = decision.body === undefined ? 'post this' : 'post this, edited by the operator';
  return `${heading}: ${verdict}\n${fencedBlock('', cleanBlock(decision.body ?? draft.body, secrets))}`;
}

function validateComments(
  element: DisplayComments,
  submission: Extract<DisplaySubmission, { kind: 'comments' }>,
  answeredAt: number,
  display: SessionDisplay,
): { ok: true; next: DisplayComments; text: (secrets: readonly string[]) => string } | { ok: false; error: string } {
  if (element.outcome !== undefined) return { ok: false, error: 'These comments have already been answered' };
  if (submission.shownAt !== display.postedAt || submission.decisions.length !== element.drafts.length) return { ok: false, error: 'These comments changed; review them again' };
  const emptyIndex = submission.decisions.findIndex((decision) => decision.isApproved && decision.body !== undefined && decision.body.trim() === '');
  if (emptyIndex !== -1) return { ok: false, error: `Comment ${emptyIndex + 1} is empty; write it or untick it` };
  const answered = element.drafts.map((draft, draftIndex) => ({ draft, decision: storedDecisionOf(draft, submission.decisions[draftIndex] ?? { isApproved: false }) }));
  const approvedCount = answered.filter(({ decision }) => decision.isApproved).length;
  return {
    ok: true,
    next: { ...element, outcome: { decisions: answered.map(({ decision }) => decision), answeredAt } },
    text: (secrets) => {
      const summary = `Display comments (${cleanPart(display.title, secrets)}): post ${approvedCount} of ${answered.length}, word for word`;
      return [summary, ...answered.map(({ draft, decision }, draftIndex) => commentDeliveryText(draft, decision, draftIndex + 1, secrets))].join('\n');
    },
  };
}

type FieldCheck = { ok: true; value: string | number | boolean } | { ok: false; error: string };

function validateNumberField(field: DisplayFormField, raw: unknown): FieldCheck {
  if (raw === undefined || raw === '') return field.required ? { ok: false, error: `${field.label} is required` } : { ok: true, value: '' };
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return { ok: false, error: `${field.label} must be a number` };
  if (field.min !== undefined && raw < field.min) return { ok: false, error: `${field.label} must be at least ${field.min}` };
  if (field.max !== undefined && raw > field.max) return { ok: false, error: `${field.label} must be at most ${field.max}` };
  return { ok: true, value: raw };
}

function validateSelectField(field: DisplayFormField, raw: unknown): FieldCheck {
  if (typeof raw !== 'string' || raw.length === 0) return field.required ? { ok: false, error: `${field.label} is required` } : { ok: true, value: '' };
  if (!field.options?.includes(raw)) return { ok: false, error: `${field.label} must be one of the listed options` };
  return { ok: true, value: raw };
}

function validateFormFieldValue(field: DisplayFormField, raw: unknown): FieldCheck {
  if (field.kind === 'toggle') return typeof raw === 'boolean' ? { ok: true, value: raw } : { ok: false, error: `${field.label} must be true or false` };
  if (field.kind === 'number') return validateNumberField(field, raw);
  if (field.kind === 'select') return validateSelectField(field, raw);
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (field.required && text.length === 0) return { ok: false, error: `${field.label} is required` };
  return { ok: true, value: text };
}

function validateForm(
  element: DisplayForm,
  submission: Extract<DisplaySubmission, { kind: 'form' }>,
  answeredAt: number,
  viewTitle: string,
): { ok: true; next: DisplayForm; text: (secrets: readonly string[]) => string } | { ok: false; error: string } {
  if (element.submission !== undefined) return { ok: false, error: 'This form has already been submitted' };
  const cleaned: Record<string, string | number | boolean> = {};
  for (const field of element.fields) {
    const rawValue = Object.hasOwn(submission.values, field.name) ? submission.values[field.name] : undefined;
    const checked = validateFormFieldValue(field, rawValue);
    if (!checked.ok) return checked;
    cleaned[field.name] = checked.value;
  }
  return {
    ok: true,
    next: { ...element, submission: { values: cleaned, answeredAt } },
    text: (secrets) => {
      const heading = cleanPart(element.title ?? viewTitle, secrets);
      const lines = [`Display form (${heading}):`];
      for (const field of element.fields) {
        const value = cleaned[field.name];
        const formatted = cleanPart(String(value ?? ''), secrets);
        lines.push(`- ${cleanPart(field.label, secrets)}: ${formatted}`);
      }
      return maskSecrets(lines.join('\n'), secrets);
    },
  };
}

type ValidatedSubmission = { ok: true; next: DisplayElement; text: (secrets: readonly string[]) => string } | { ok: false; error: string };

function validateSubmission(element: DisplayElement, submission: DisplaySubmission, answeredAt: number, display: SessionDisplay): ValidatedSubmission | null {
  if (element.type === 'confirm' && submission.kind === 'confirm') return validateConfirm(element, submission, answeredAt);
  if (element.type === 'checklist' && submission.kind === 'checklist') return validateChecklist(element, submission, answeredAt, display.title);
  if (element.type === 'form' && submission.kind === 'form') return validateForm(element, submission, answeredAt, display.title);
  if (element.type === 'comments' && submission.kind === 'comments') return validateComments(element, submission, answeredAt, display);
  return null;
}

export interface SubmitElementArgs {
  kept: KeptViews;
  elementId: string;
  submission: DisplaySubmission;
  answeredAt: number;
  deliver: (formatForSecrets: (secrets: readonly string[]) => string) => { ok: true } | { ok: false; error: string };
}

export function submitDisplayElement({ kept, elementId, submission, answeredAt, deliver }: SubmitElementArgs): { ok: true; next: KeptViews } | { ok: false; error: string } {
  const view = shownViewOf(kept);
  if (view === null) return { ok: false, error: 'This session has no display shown' };
  const element = Object.hasOwn(view.display.elements, elementId) ? view.display.elements[elementId] : undefined;
  if (!element) return { ok: false, error: 'That element is no longer on display' };
  const validated = validateSubmission(element, submission, answeredAt, view.display);
  if (validated === null) return { ok: false, error: 'Submission does not match the shown element' };
  if (!validated.ok) return validated;
  const nextDisplay = { ...view.display, elements: { ...view.display.elements, [elementId]: validated.next } };
  const checkedDisplay = SessionDisplay.safeParse(nextDisplay);
  if (!checkedDisplay.success) return { ok: false, error: checkedDisplay.error.issues.map((issue) => issue.message).join('; ') };
  const delivery = deliver(validated.text);
  if (!delivery.ok) return delivery;
  const next = withReplacedView(kept, kept.shownIndex, { ...view, display: checkedDisplay.data });
  return { ok: true, next: validated.next.type === 'checklist' ? withSentMarks(next, elementId, validated.next) : next };
}
