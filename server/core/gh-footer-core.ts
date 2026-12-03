import { CREDITED_REVIEW_NOTE, hasAutomatedNote, withAutomatedNote } from '../../shared/team-review-markdown.ts';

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
const API_FLAGS_TAKING_VALUE = new Set(['-X', '--method', '-H', '--header', '-f', '--raw-field', '-F', '--field', '--input', '-q', '--jq', '-t', '--template', '--hostname', '-p', '--preview', '--cache']);

function withFooter(body: string): string {
  if (body.trim() === '' || hasAutomatedNote(body)) return body;
  return withAutomatedNote(body, CREDITED_REVIEW_NOTE);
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

function footedComment(comment: unknown): unknown {
  const isCommentWithBody = typeof comment === 'object' && comment !== null && typeof (comment as { body?: unknown }).body === 'string';
  if (!isCommentWithBody) return comment;
  return { ...comment, body: withFooter((comment as { body: string }).body) };
}

function footedGraphqlVariables(payload: Record<string, unknown>): Record<string, unknown> {
  const isMutation = typeof payload.query === 'string' && COMMENT_MUTATION.test(payload.query);
  if (!isMutation) return payload;
  return { ...payload, variables: footedComment(payload.variables) };
}

function footedInputFile(filePath: string, access: BodyFileAccess): string {
  const text = access.readText(filePath);
  const payload: unknown = JSON.parse(text);
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return access.writeTempText(text);
  const footedPayload = footedGraphqlVariables(footedComment(payload) as Record<string, unknown>);
  const comments = footedPayload.comments;
  if (!Array.isArray(comments)) return access.writeTempText(JSON.stringify(footedPayload));
  return access.writeTempText(JSON.stringify({ ...footedPayload, comments: comments.map(footedComment) }));
}

function stdinFieldAsFile(field: string, access: BodyFileAccess): string | null {
  const fieldFile = FIELD_FILE_VALUE.exec(field);
  if (fieldFile?.[2] !== STDIN_PATH) return null;
  return `${fieldFile[1]}=@${access.writeTempText(access.readText(STDIN_PATH))}`;
}

function footedField(field: string, access: BodyFileAccess, readsFiles: boolean): string {
  if (!field.startsWith('body=')) return (readsFiles && stdinFieldAsFile(field, access)) || field;
  const value = field.slice('body='.length);
  if (readsFiles && value.startsWith('@')) return `body=@${access.writeTempText(withFooter(access.readText(value.slice(1))))}`;
  return `body=${withFooter(value)}`;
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

function rewriteApiValue(access: BodyFileAccess): ValueRewrite {
  return (flag, value) => {
    if (flag === '-f' || flag === '--raw-field') return footedField(value, access, false);
    if (flag === '-F' || flag === '--field') return footedField(value, access, true);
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

function withAgentFooter(args: readonly string[], fileAccess: BodyFileAccess): string[] {
  const access = withCachedReads(fileAccess);
  if (!isCommentPost(args, access)) return args[0] === 'api' && apiEndpointOf(args) === 'graphql' ? withStdinFieldsAsFiles(args, access) : [...args];
  if (args[0] === 'api') return rewriteFlagValues(args, 1, rewriteApiValue(access), ['-f', '-F']);
  const isClosing = CLOSING_SUBCOMMANDS.has(`${args[0]} ${args[1]}`);
  return rewriteFlagValues(args, 2, rewriteSubcommandValue(access, isClosing), isClosing ? ['-b', '-c', '-F'] : ['-b', '-F']);
}

export { withAgentFooter };
