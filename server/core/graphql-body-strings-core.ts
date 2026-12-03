const BLOCK_QUOTE = '"""';
const ESCAPED_BLOCK_QUOTE = '\\"""';
const BODY_ARGUMENT_BEFORE_VALUE = /\bbody\s*:\s*$/;
const BODY_VARIABLE_REFERENCE = /\bbody\s*:\s*\$(\w+)$/;
const NAME_CHARACTER = /\w/;
const VARIABLE_DEFAULT_BEFORE_VALUE = /\$(\w+)\s*:[^=()$]*=\s*$/;
const LINE_BREAK = /\r\n|\n|\r/;
const LEADING_WHITESPACE = /^[ \t]*/;
const IGNORED_COMMA = ',';
const SINGLE_CHARACTER_ESCAPES: Readonly<Record<string, string>> = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
const FIXED_UNICODE_ESCAPE = /^u([0-9A-Fa-f]{4})/;
const BRACED_UNICODE_ESCAPE = /^u\{([0-9A-Fa-f]+)\}/;

type StringToken = { end: number; value: () => string };
type FieldNameMatcher = { test: (text: string) => boolean };

function decodedEscape(escaped: string): { text: string; length: number } {
  const single = SINGLE_CHARACTER_ESCAPES[escaped[0]];
  if (single !== undefined) return { text: single, length: 1 };
  const braced = BRACED_UNICODE_ESCAPE.exec(escaped);
  if (braced) return { text: String.fromCodePoint(Number.parseInt(braced[1], 16)), length: braced[0].length };
  const fixed = FIXED_UNICODE_ESCAPE.exec(escaped);
  if (fixed) return { text: String.fromCharCode(Number.parseInt(fixed[1], 16)), length: fixed[0].length };
  throw new Error(`a GraphQL string has an unknown escape \\${escaped[0] ?? ''}`);
}

function quotedStringValue(escapedText: string): string {
  let value = '';
  let index = 0;
  while (index < escapedText.length) {
    if (escapedText[index] !== '\\') {
      value += escapedText[index];
      index += 1;
      continue;
    }
    const decoded = decodedEscape(escapedText.slice(index + 1));
    value += decoded.text;
    index += 1 + decoded.length;
  }
  return value;
}

function quotedStringAt(query: string, start: number): StringToken {
  let index = start + 1;
  while (index < query.length && query[index] !== '"') {
    if (query[index] === '\n' || query[index] === '\r') throw new Error('a GraphQL string runs past the end of its line');
    index += query[index] === '\\' ? 2 : 1;
  }
  if (index >= query.length) throw new Error('a GraphQL string is never closed');
  const escapedText = query.slice(start + 1, index);
  return { end: index + 1, value: () => quotedStringValue(escapedText) };
}

function isBlankLine(line: string): boolean {
  return line.trim() === '';
}

function blockStringValue(rawText: string): string {
  const lines = rawText.split(LINE_BREAK);
  const indents = lines.slice(1).filter((line) => !isBlankLine(line)).map((line) => LEADING_WHITESPACE.exec(line)?.[0].length ?? 0);
  const commonIndent = indents.length === 0 ? 0 : Math.min(...indents);
  const dedented = [lines[0], ...lines.slice(1).map((line) => line.slice(commonIndent))];
  const firstContentIndex = dedented.findIndex((line) => !isBlankLine(line));
  if (firstContentIndex === -1) return '';
  const lastContentIndex = dedented.findLastIndex((line) => !isBlankLine(line));
  return dedented.slice(firstContentIndex, lastContentIndex + 1).join('\n');
}

function blockStringAt(query: string, start: number): StringToken {
  let index = start + BLOCK_QUOTE.length;
  while (index < query.length && !query.startsWith(BLOCK_QUOTE, index)) {
    index += query.startsWith(ESCAPED_BLOCK_QUOTE, index) ? ESCAPED_BLOCK_QUOTE.length : 1;
  }
  if (index >= query.length) throw new Error('a GraphQL block string is never closed');
  const rawText = query.slice(start + BLOCK_QUOTE.length, index).replaceAll(ESCAPED_BLOCK_QUOTE, BLOCK_QUOTE);
  return { end: index + BLOCK_QUOTE.length, value: () => blockStringValue(rawText) };
}

function commentEnd(query: string, start: number): number {
  const lineEnd = query.slice(start).search(LINE_BREAK);
  return lineEnd === -1 ? query.length : start + lineEnd;
}

function lastFieldName(code: string): string {
  return /(\w+)\s*$/.exec(code)?.[1] ?? '';
}

type StringVisit = { token: StringToken; code: string; isInCommentFieldArguments: boolean };

type ScannedQuery = { rewritten: string; bodyVariableNames: Set<string> };

function scanQuery(query: string, isCommentField: FieldNameMatcher, visitString: (visit: StringVisit) => string | null): ScannedQuery {
  const bodyVariableNames = new Set<string>();
  let rewritten = '';
  let code = '';
  const argumentScopes: boolean[] = [];
  let index = 0;
  while (index < query.length) {
    const character = query[index];
    if (character === '#') {
      const end = commentEnd(query, index);
      rewritten += query.slice(index, end);
      code += ' ';
      index = end;
      continue;
    }
    const isInCommentFieldArguments = argumentScopes.includes(true);
    const bodyVariableName = isInCommentFieldArguments && !NAME_CHARACTER.test(character) ? BODY_VARIABLE_REFERENCE.exec(code)?.[1] : undefined;
    if (bodyVariableName !== undefined) bodyVariableNames.add(bodyVariableName);
    if (character !== '"') {
      if (character === '(') argumentScopes.push(isCommentField.test(lastFieldName(code)));
      if (character === ')') argumentScopes.pop();
      rewritten += character;
      code += character === IGNORED_COMMA ? ' ' : character;
      index += 1;
      continue;
    }
    const token = query.startsWith(BLOCK_QUOTE, index) ? blockStringAt(query, index) : quotedStringAt(query, index);
    const replacement = visitString({ token, code, isInCommentFieldArguments });
    rewritten += replacement ?? query.slice(index, token.end);
    code += '""';
    index = token.end;
  }
  return { rewritten, bodyVariableNames };
}

function commentBodyVariableNames(query: string, isCommentField: FieldNameMatcher): Set<string> {
  return scanQuery(`${query}\n`, isCommentField, () => null).bodyVariableNames;
}

function withCommentBodiesRewritten(query: string, isCommentField: FieldNameMatcher, rewriteBody: (body: string) => string): string {
  const variableNamesUsedAsBody = commentBodyVariableNames(query, isCommentField);
  return scanQuery(query, isCommentField, ({ token, code, isInCommentFieldArguments }) => {
    if (isInCommentFieldArguments && BODY_ARGUMENT_BEFORE_VALUE.test(code)) return JSON.stringify(rewriteBody(token.value()));
    const defaultFor = VARIABLE_DEFAULT_BEFORE_VALUE.exec(code)?.[1];
    if (defaultFor !== undefined && variableNamesUsedAsBody.has(defaultFor)) return JSON.stringify(rewriteBody(token.value()));
    return null;
  }).rewritten;
}

export { commentBodyVariableNames, withCommentBodiesRewritten };
