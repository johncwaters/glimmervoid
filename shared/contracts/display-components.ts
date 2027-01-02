import { z } from 'zod';

export const DISPLAY_SHARED_LIMITS = Object.freeze({
  labelChars: 80,
  detailChars: 1000,
});

const COMPONENT_LIMITS = Object.freeze({
  ...DISPLAY_SHARED_LIMITS,
  promptChars: 240,
  consequenceChars: 160,
  consequencesMax: 6,
  kvRowsMax: 20,
  checklistItemsMax: 20,
  formFieldsMax: 12,
  formOptionsMax: 12,
  formTextMax: 500,
  noteChars: 2000,
  commentDraftsMax: 12,
  commentQuoteChars: 8000,
  commentTextChars: 4000,
});

export const DisplayElementId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/, { error: 'an element id must be 1 to 40 lowercase letters, digits or dashes, starting with a letter or digit' });
export const DisplayLabel = z.string().min(1).max(DISPLAY_SHARED_LIMITS.labelChars);
export const DisplayDetail = z.string().min(1).max(DISPLAY_SHARED_LIMITS.detailChars);
export const DisplayTone = z.enum(['good', 'warn', 'bad', 'neutral']);
export type DisplayTone = z.infer<typeof DisplayTone>;
const ComponentId = DisplayElementId;
const ComponentLabel = DisplayLabel;
const ComponentDetail = DisplayDetail;
const ComponentTone = DisplayTone;
const ComponentCell = z.union([z.string().max(120), z.number().finite()]);
const ComponentNote = z.string().max(COMPONENT_LIMITS.noteChars);

export const DisplayKv = z.strictObject({
  type: z.literal('kv'),
  title: ComponentLabel.optional(),
  rows: z.array(z.strictObject({
    key: ComponentLabel,
    value: ComponentCell,
    copyable: z.boolean().optional(),
    tone: ComponentTone.optional(),
  })).min(1).max(COMPONENT_LIMITS.kvRowsMax),
});
export type DisplayKv = z.infer<typeof DisplayKv>;

const DISPLAY_CONFIRM_BASE_SHAPE = {
  type: z.literal('confirm'),
  title: ComponentLabel,
  prompt: z.string().min(1).max(COMPONENT_LIMITS.promptChars),
  consequences: z.array(z.string().min(1).max(COMPONENT_LIMITS.consequenceChars)).min(1).max(COMPONENT_LIMITS.consequencesMax).optional(),
  tone: z.enum(['warn', 'bad', 'neutral']).optional(),
  confirmLabel: ComponentLabel,
  cancelLabel: ComponentLabel.optional(),
  allowNote: z.boolean().optional(),
};

const DisplayConfirmOutcome = z.strictObject({
  confirmed: z.boolean(),
  note: ComponentNote.optional(),
  answeredAt: z.number().finite(),
});
export const DisplayConfirmRequest = z.strictObject(DISPLAY_CONFIRM_BASE_SHAPE);
export const DisplayConfirm = z.strictObject({ ...DISPLAY_CONFIRM_BASE_SHAPE, outcome: DisplayConfirmOutcome.optional() });
export type DisplayConfirm = z.infer<typeof DisplayConfirm>;

const DisplayChecklistItem = z.strictObject({
  id: ComponentId,
  label: ComponentLabel,
  status: z.enum(['todo', 'doing', 'done', 'blocked']),
  detail: ComponentDetail.optional(),
});

const DISPLAY_CHECKLIST_BASE_SHAPE = {
  type: z.literal('checklist'),
  title: ComponentLabel.optional(),
  interactive: z.boolean().optional(),
  items: z.array(DisplayChecklistItem).min(1).max(COMPONENT_LIMITS.checklistItemsMax),
};

const DisplayChecklistSubmission = z.strictObject({
  checkedIds: z.array(ComponentId).max(COMPONENT_LIMITS.checklistItemsMax),
  answeredAt: z.number().finite(),
});
export const DisplayChecklistRequest = z.strictObject(DISPLAY_CHECKLIST_BASE_SHAPE);
export const DisplayChecklist = z.strictObject({ ...DISPLAY_CHECKLIST_BASE_SHAPE, submission: DisplayChecklistSubmission.optional() });
export type DisplayChecklist = z.infer<typeof DisplayChecklist>;

const DisplayFormValue = z.union([z.string().max(COMPONENT_LIMITS.formTextMax), z.number().finite(), z.boolean()]);
const DisplayFormValues = z.record(ComponentId, DisplayFormValue).refine(
  (values) => Object.keys(values).length <= COMPONENT_LIMITS.formFieldsMax,
  { message: `form submission holds at most ${COMPONENT_LIMITS.formFieldsMax} values` },
);

export const DisplayFormField = z.strictObject({
  name: ComponentId,
  label: ComponentLabel,
  kind: z.enum(['text', 'number', 'toggle', 'select']),
  placeholder: ComponentLabel.optional(),
  options: z.array(ComponentLabel).min(2).max(COMPONENT_LIMITS.formOptionsMax).optional(),
  defaultValue: DisplayFormValue.optional(),
  min: z.number().finite().optional(),
  max: z.number().finite().optional(),
  required: z.boolean().optional(),
});
export type DisplayFormField = z.infer<typeof DisplayFormField>;

const DISPLAY_FORM_BASE_SHAPE = {
  type: z.literal('form'),
  title: ComponentLabel.optional(),
  description: z.string().min(1).max(COMPONENT_LIMITS.promptChars).optional(),
  submitLabel: ComponentLabel.optional(),
  fields: z.array(DisplayFormField).min(1).max(COMPONENT_LIMITS.formFieldsMax),
};

const DisplayFormSubmission = z.strictObject({
  values: DisplayFormValues,
  answeredAt: z.number().finite(),
});
export const DisplayFormRequest = z.strictObject(DISPLAY_FORM_BASE_SHAPE);
export const DisplayForm = z.strictObject({ ...DISPLAY_FORM_BASE_SHAPE, submission: DisplayFormSubmission.optional() });
export type DisplayForm = z.infer<typeof DisplayForm>;

const DISPLAY_COMMENTS_BASE_SHAPE = {
  type: z.literal('comments'),
  drafts: z.array(z.strictObject({
    to: ComponentLabel.optional().describe('Who it answers; omit for a new comment'),
    url: z.url({ protocol: /^https?$/ }).optional(),
    quote: z.string().min(1).max(COMPONENT_LIMITS.commentQuoteChars).optional(),
    body: z.string().min(1).max(COMPONENT_LIMITS.commentTextChars).describe('The exact Markdown to post'),
  })).min(1).max(COMPONENT_LIMITS.commentDraftsMax),
};

const DisplayCommentDecision = z.strictObject({
  isApproved: z.boolean(),
  body: z.string().max(COMPONENT_LIMITS.commentTextChars).optional(),
});
export type DisplayCommentDecision = z.infer<typeof DisplayCommentDecision>;
const DisplayCommentDecisions = z.array(DisplayCommentDecision).min(1).max(COMPONENT_LIMITS.commentDraftsMax);
export const DisplayCommentsRequest = z.strictObject(DISPLAY_COMMENTS_BASE_SHAPE);
export const DisplayComments = z.strictObject({
  ...DISPLAY_COMMENTS_BASE_SHAPE,
  outcome: z.strictObject({ decisions: DisplayCommentDecisions, answeredAt: z.number().finite() }).optional(),
});
export type DisplayComments = z.infer<typeof DisplayComments>;

export const DisplaySubmission = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('confirm'), confirmed: z.boolean(), note: ComponentNote.optional() }),
  z.strictObject({ kind: z.literal('checklist'), checkedIds: z.array(ComponentId).max(COMPONENT_LIMITS.checklistItemsMax) }),
  z.strictObject({ kind: z.literal('form'), values: DisplayFormValues }),
  z.strictObject({ kind: z.literal('comments'), shownAt: z.number().finite(), decisions: DisplayCommentDecisions }),
]);
export type DisplaySubmission = z.infer<typeof DisplaySubmission>;

function checklistShapeProblems(elementId: string, items: readonly { id: string }[]): string[] {
  const ids = items.map((item) => item.id);
  return new Set(ids).size === ids.length ? [] : [`checklist ${elementId} repeats an item id; give each item a unique id`];
}

function numberFieldProblems(elementId: string, field: DisplayFormField): string[] {
  const problems: string[] = [];
  if (field.min !== undefined && field.max !== undefined && field.min > field.max) problems.push(`form ${elementId} field ${field.name} has min greater than max`);
  if (field.defaultValue !== undefined && typeof field.defaultValue !== 'number') problems.push(`form ${elementId} field ${field.name} defaultValue must be a number`);
  return problems;
}

function selectFieldProblems(elementId: string, field: DisplayFormField): string[] {
  const options = field.options ?? [];
  const problems: string[] = [];
  if (options.length < 2) problems.push(`form ${elementId} select field ${field.name} needs at least 2 options`);
  if (new Set(options).size !== options.length) problems.push(`form ${elementId} field ${field.name} repeats an option`);
  if (field.defaultValue !== undefined && (typeof field.defaultValue !== 'string' || !options.includes(field.defaultValue))) problems.push(`form ${elementId} field ${field.name} defaultValue is not in options`);
  return problems;
}

function formFieldProblems(elementId: string, field: DisplayFormField): string[] {
  if (field.kind === 'number') return numberFieldProblems(elementId, field);
  if (field.kind === 'select') return selectFieldProblems(elementId, field);
  const expected = field.kind === 'toggle' ? 'boolean' : 'string';
  if (field.defaultValue !== undefined && typeof field.defaultValue !== expected) return [`form ${elementId} field ${field.name} defaultValue must be a ${expected}`];
  return [];
}

function formShapeProblems(elementId: string, fields: readonly DisplayFormField[]): string[] {
  const problems: string[] = [];
  const names = fields.map((field) => field.name);
  if (new Set(names).size !== names.length) problems.push(`form ${elementId} repeats a field name; give each field a unique name`);
  for (const field of fields) problems.push(...formFieldProblems(elementId, field));
  return problems;
}

export function componentShapeProblems(elementId: string, element: { type: string; items?: readonly { id: string }[]; fields?: readonly DisplayFormField[] }): string[] {
  if (element.type === 'checklist' && element.items) return checklistShapeProblems(elementId, element.items);
  if (element.type === 'form' && element.fields) return formShapeProblems(elementId, element.fields);
  return [];
}
