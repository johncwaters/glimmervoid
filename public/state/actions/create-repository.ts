import { defineAction } from '../define-action.ts';

const createRepositoryAction = defineAction<{ name: string }>({
  type: 'create-repository',
  payload: ({ name }) => ({ name }),
  optimistic: () => {},
  isReplyOk: (reply) => reply.type === 'create-repository-result' && !reply.error,
  noticeSource: 'Create a repository',
  rollbackNotice: (_error, _input, failure) => `Could not create the repository: ${failure.cause}`,
});

export default createRepositoryAction;
