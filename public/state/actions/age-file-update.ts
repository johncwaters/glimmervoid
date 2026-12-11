import { defineAction } from '../define-action.ts';

interface AgeFileUpdateInput {
  name: string;
  value: string;
}

const AGE_FILE_UPDATE_TIMEOUT_MS = 60_000;

const ageFileUpdateAction = defineAction<AgeFileUpdateInput>({
  type: 'age-file-update',
  payload: ({ name, value }) => ({ name, value }),
  timeoutMs: AGE_FILE_UPDATE_TIMEOUT_MS,
  noticeSource: 'Secrets',
  rollbackNotice: (error, { name }) => `Could not update ${name}: ${error instanceof Error ? error.message : String(error)}`,
});

export default ageFileUpdateAction;
