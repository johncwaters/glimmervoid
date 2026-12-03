import { CREDITED_REVIEW_NOTE, hasAutomatedNote, withAutomatedNote } from '../../shared/team-review-markdown.ts';
import { commentBodyVariableNames, withCommentBodiesRewritten } from './graphql-body-strings-core.ts';

type BodyFileAccess = {
  readText: (filePath: string) => string;
  writeTempText: (text: string) => string;
};

type ValueRewrite = (flag: string, value: string) => string | null;

const BODY_SUBCOMMANDS = new Set(['pr comment', 'pr review']);
const CLOSING_SUBCOMMANDS = new Set(['pr close', 'pr reopen']);
const COMMENT_API_PATH = /(?:^|\/)(?:comments|replies|reviews)(?:\/\d+(?:\/events)?)?(?:\?|$)/;
const COMMENT_MUTATION = /\b(?:add|submit|update)\w*(?:Comment|Review)\w*/;
const FIELD_FILE_VALUE = /^([^=]+)=@(.+)$/;
const STDIN_PATH = '-';
const GLOBAL_FLAGS_TAKING_VALUE = new Set(['-R', '--repo', '--hostname']);
const GLOBAL_FLAG_WITH_ATTACHED_VALUE = /^(?:-R.+|--repo=.*|--hostname=.*)$/;
const API_FLAGS_TAKING_VALUE = new Set(['-X', '--method', '-H', '--header', '-f', '--raw-field', '-F', '--field', '--input', '-q', '--jq', '-t', '--template', '--hostname', '-p', '--preview', '--cache']);

function withFooter(body: string): string {
  if (body.trim() === '' || hasAutomatedNote(body)) return body;
  return withAutomatedNote(body, CREDITED_REVIEW_NOTE);
}

function afterGlobalFlags(args: readonly string[], start: number): number {
  let index = start;
  while (index < args.length) {
    if (GLOBAL_FLAGS_TAKING_VALUE.has(args[index])) {
      index += 2;
      continue;
    }
    if (!GLOBAL_FLAG_WITH_ATTACHED_VALUE.test(args[index])) return index;
    index += 1;
  }
  return Math.min(index, args.length);
}

function footedQueryText(query: string): string {
  if (!COMMENT_MUTATION.test(query)) return query;
  return withCommentBodiesRewritten(query, COMMENT_MUTATION, withFooter);
}

function apiEndpointOf(args: readonly string[]): string | null {
  for (let index = 1; index < args.length; index += 1) {
    const word = args[index];
    if (API_FLAGS_TAKING_VALUE.has(word)) {
      index += 1;
      continue;
    }
    if (!word.startsWith('-')) return word;
  }
  return null;
}

function withCachedReads(access: BodyFileAccess): BodyFileAccess {
  const textByPath = new Map<string, string>();
  return {
    readText: (filePath) => {
      const cachedText = textByPath.get(filePath);
      if (cachedText !== undefined) return cachedText;
      const text = access.readText(filePath);
      textByPath.set(filePath, text);
      return text;
    },
    writeTempText: access.writeTempText,
  };
}

function apiFilePaths(args: readonly string[]): string[] {
  const filePaths: string[] = [];
  rewriteFlagValues(args, 1, (flag, value) => {
    if (flag === '--input') filePaths.push(value);
    const fieldFile = flag === '-F' || flag === '--field' ? FIELD_FILE_VALUE.exec(value) : null;
    if (fieldFile) filePaths.push(fieldFile[2]);
    return null;
  }, ['-F']);
  return filePaths;
}

function isGraphqlCommentMutation(args: readonly string[], access: BodyFileAccess): boolean {
  if (args.some((word) => COMMENT_MUTATION.test(word))) return true;
  return apiFilePaths(args).some((filePath) => COMMENT_MUTATION.test(access.readText(filePath)));
}

function isCommentPost(args: readonly string[], access: BodyFileAccess): boolean {
  const subcommand = `${args[0] ?? ''} ${args[1] ?? ''}`;
  if (BODY_SUBCOMMANDS.has(subcommand) || CLOSING_SUBCOMMANDS.has(subcommand)) return true;
  if (args[0] !== 'api') return false;
  const endpoint = apiEndpointOf(args);
  if (endpoint === 'graphql') return isGraphqlCommentMutation(args, access);
  return endpoint !== null && COMMENT_API_PATH.test(endpoint);
}

const BODY_FIELD_NAME = 'body';

function bodyFieldNamesOfQuery(query: string): Set<string> {
  if (!COMMENT_MUTATION.test(query)) return new Set([BODY_FIELD_NAME]);
  return new Set([BODY_FIELD_NAME, ...commentBodyVariableNames(query, COMMENT_MUTATION)]);
}

function footedComment(comment: unknown, bodyFieldNames: ReadonlySet<string> = new Set([BODY_FIELD_NAME])): unknown {
  if (typeof comment !== 'object' || comment === null || Array.isArray(comment)) return comment;
  const footedEntries = Object.entries(comment).map(([name, value]) => [name, bodyFieldNames.has(name) && typeof value === 'string' ? withFooter(value) : value]);
  return Object.fromEntries(footedEntries);
}

function footedGraphqlVariables(payload: Record<string, unknown>): Record<string, unknown> {
  const isMutation = typeof payload.query === 'string' && COMMENT_MUTATION.test(payload.query);
  if (!isMutation) return payload;
  const query = payload.query as string;
  return { ...payload, query: footedQueryText(query), variables: footedComment(payload.variables, bodyFieldNamesOfQuery(query)) };
}

function footedInputFile(filePath: string, access: BodyFileAccess): string {
  const text = access.readText(filePath);
  const payload: unknown = JSON.parse(text);
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return access.writeTempText(text);
  const footedPayload = footedGraphqlVariables(footedComment(payload) as Record<string, unknown>);
  const comments = footedPayload.comments;
  if (!Array.isArray(comments)) return access.writeTempText(JSON.stringify(footedPayload));
  return access.writeTempText(JSON.stringify({ ...footedPayload, comments: comments.map((comment) => footedComment(comment)) }));
}

function stdinFieldAsFile(field: string, access: BodyFileAccess): string | null {
  const fieldFile = FIELD_FILE_VALUE.exec(field);
  if (fieldFile?.[2] !== STDIN_PATH) return null;
  return `${fieldFile[1]}=@${access.writeTempText(access.readText(STDIN_PATH))}`;
}

function footedQueryField(field: string, access: BodyFileAccess, readsFiles: boolean): string {
  const query = field.slice('query='.length);
  if (readsFiles && query.startsWith('@')) return `query=@${access.writeTempText(footedQueryText(access.readText(query.slice(1))))}`;
  return `query=${footedQueryText(query)}`;
}

function footedField(field: string, access: BodyFileAccess, readsFiles: boolean, bodyFieldNames: ReadonlySet<string>): string {
  if (field.startsWith('query=')) return footedQueryField(field, access, readsFiles);
  const name = field.slice(0, Math.max(field.indexOf('='), 0));
  if (!bodyFieldNames.has(name)) return (readsFiles && stdinFieldAsFile(field, access)) || field;
  const value = field.slice(name.length + 1);
  if (readsFiles && value.startsWith('@')) return `${name}=@${access.writeTempText(withFooter(access.readText(value.slice(1))))}`;
  return `${name}=${withFooter(value)}`;
}

function rewrittenWord(word: string, nextWord: string | undefined, rewriteValue: ValueRewrite, attachedFlags: readonly string[]): { word: string; nextWord?: string } {
  const equalsIndex = word.indexOf('=');
  if (word.startsWith('--') && equalsIndex > 0) {
    const replacement = rewriteValue(word.slice(0, equalsIndex), word.slice(equalsIndex + 1));
    return { word: replacement === null ? word : `${word.slice(0, equalsIndex)}=${replacement}` };
  }
  const attachedFlag = attachedFlags.find((flag) => word.startsWith(flag) && word.length > flag.length);
  if (attachedFlag) {
    const replacement = rewriteValue(attachedFlag, word.slice(attachedFlag.length));
    return { word: replacement === null ? word : `${attachedFlag}${replacement}` };
  }
  if (nextWord === undefined) return { word };
  const replacement = rewriteValue(word, nextWord);
  return replacement === null ? { word } : { word, nextWord: replacement };
}

function rewriteFlagValues(args: readonly string[], firstFlagIndex: number, rewriteValue: ValueRewrite, attachedFlags: readonly string[]): string[] {
  const rewritten = [...args];
  for (let index = firstFlagIndex; index < rewritten.length; index += 1) {
    const outcome = rewrittenWord(rewritten[index], rewritten[index + 1], rewriteValue, attachedFlags);
    rewritten[index] = outcome.word;
    if (outcome.nextWord === undefined) continue;
    rewritten[index + 1] = outcome.nextWord;
    index += 1;
  }
  return rewritten;
}

function queryTextOf(args: readonly string[], access: BodyFileAccess): string {
  let queryText = '';
  rewriteFlagValues(args, 1, (flag, value) => {
    if (!value.startsWith('query=')) return null;
    const query = value.slice('query='.length);
    const readsFile = (flag === '-F' || flag === '--field') && query.startsWith('@');
    queryText = readsFile ? access.readText(query.slice(1)) : query;
    return null;
  }, ['-f', '-F']);
  return queryText;
}

function rewriteApiValue(access: BodyFileAccess, bodyFieldNames: ReadonlySet<string>): ValueRewrite {
  return (flag, value) => {
    if (flag === '-f' || flag === '--raw-field') return footedField(value, access, false, bodyFieldNames);
    if (flag === '-F' || flag === '--field') return footedField(value, access, true, bodyFieldNames);
    if (flag === '--input') return footedInputFile(value, access);
    return null;
  };
}

function rewriteSubcommandValue(access: BodyFileAccess, isClosing: boolean): ValueRewrite {
  return (flag, value) => {
    if (flag === '-b' || flag === '--body') return withFooter(value);
    if (isClosing && (flag === '-c' || flag === '--comment')) return withFooter(value);
    if (flag === '-F' || flag === '--body-file') return access.writeTempText(withFooter(access.readText(value)));
    return null;
  };
}

function withStdinFieldsAsFiles(args: readonly string[], access: BodyFileAccess): string[] {
  return rewriteFlagValues(args, 1, (flag, value) => (flag === '-F' || flag === '--field' ? stdinFieldAsFile(value, access) : null), ['-F']);
}

function footedCommand(args: readonly string[], access: BodyFileAccess): string[] {
  if (!isCommentPost(args, access)) return args[0] === 'api' && apiEndpointOf(args) === 'graphql' ? withStdinFieldsAsFiles(args, access) : [...args];
  if (args[0] === 'api') return rewriteFlagValues(args, 1, rewriteApiValue(access, bodyFieldNamesOfQuery(queryTextOf(args, access))), ['-f', '-F']);
  const isClosing = CLOSING_SUBCOMMANDS.has(`${args[0]} ${args[1]}`);
  return rewriteFlagValues(args, 2, rewriteSubcommandValue(access, isClosing), isClosing ? ['-b', '-c', '-F'] : ['-b', '-F']);
}

function withAgentFooter(args: readonly string[], fileAccess: BodyFileAccess): string[] {
  const groupIndex = afterGlobalFlags(args, 0);
  if (groupIndex >= args.length) return [...args];
  const subcommandIndex = afterGlobalFlags(args, groupIndex + 1);
  const [footedGroup, ...footedRest] = footedCommand([args[groupIndex], ...args.slice(subcommandIndex)], withCachedReads(fileAccess));
  return [...args.slice(0, groupIndex), footedGroup, ...args.slice(groupIndex + 1, subcommandIndex), ...footedRest];
}

export { withAgentFooter };
