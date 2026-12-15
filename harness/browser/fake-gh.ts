const args = process.argv.slice(2);
const VIEWER_LOGIN = 'me';
const ALIASED_PR_RE = /(pr\d+): repository\(owner: "[^"]+", name: "[^"]+"\) \{ pullRequest\(number: \d+\)/g;

function queryOf(argv: readonly string[]): string {
  const field = argv.find((arg) => arg.startsWith('query='));
  return field ? field.slice('query='.length) : '';
}

function graphqlAnswerOf(query: string): Record<string, unknown> {
  const answerFields: Record<string, unknown> = { rateLimit: { cost: 1 } };
  for (const [, alias] of query.matchAll(ALIASED_PR_RE)) answerFields[alias ?? ''] = { pullRequest: null };
  if (query.includes('search(')) answerFields.search = { issueCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] };
  if (query.includes('viewer')) answerFields.viewer = { login: VIEWER_LOGIN };
  return answerFields;
}

function answer(argv: readonly string[]): string {
  if (argv[0] === 'auth' && argv[1] === 'token') return 'fake-gh-token';
  if (argv[0] !== 'api') return '';
  if (argv.includes('graphql')) return JSON.stringify({ data: graphqlAnswerOf(queryOf(argv)) });
  if (argv.includes('user')) return argv.includes('--jq') ? VIEWER_LOGIN : JSON.stringify({ login: VIEWER_LOGIN });
  return '{}';
}

process.stdout.write(`${answer(args)}\n`);
