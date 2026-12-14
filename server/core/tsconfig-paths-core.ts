
export function cleanJsonc(sourceText: string): string | null {
  let cleaned = '';
  let isString = false;
  let isEscaped = false;
  for (let index = 0; index < sourceText.length; index++) {
    const character = sourceText[index];
    const next = sourceText[index + 1];
    if (isString) {
      cleaned += character;
      if (isEscaped) { isEscaped = false; continue; }
      if (character === '\\') { isEscaped = true; continue; }
      if (character === '"') isString = false;
      continue;
    }
    if (character === '"') { isString = true; cleaned += character; continue; }
    if (character === '/' && next === '/') {
      while (index < sourceText.length && sourceText[index] !== '\n') index++;
      cleaned += '\n';
      continue;
    }
    if (character === '/' && next === '*') {
      index += 2;
      while (index < sourceText.length && !(sourceText[index] === '*' && sourceText[index + 1] === '/')) {
        if (sourceText[index] === '\n') cleaned += '\n';
        index++;
      }
      if (index >= sourceText.length) return null;
      index++;
      continue;
    }
    cleaned += character;
  }
  if (isString) return null;
  let withoutTrailingCommas = '';
  isString = false;
  isEscaped = false;
  for (let index = 0; index < cleaned.length; index++) {
    const character = cleaned[index];
    if (isString) {
      withoutTrailingCommas += character;
      if (isEscaped) { isEscaped = false; continue; }
      if (character === '\\') { isEscaped = true; continue; }
      if (character === '"') isString = false;
      continue;
    }
    if (character === '"') { isString = true; withoutTrailingCommas += character; continue; }
    if (character === ',') {
      let nextIndex = index + 1;
      while (nextIndex < cleaned.length && /\s/.test(cleaned[nextIndex])) nextIndex++;
      if (cleaned[nextIndex] === '}' || cleaned[nextIndex] === ']') continue;
    }
    withoutTrailingCommas += character;
  }
  return withoutTrailingCommas;
}

export function matchPathPatterns(specifier: string, patterns: Record<string, string[]>): string[] {
  const exact = Object.hasOwn(patterns, specifier) ? patterns[specifier] : [];
  const matches: { prefixLength: number; alias: string; wildcard: string }[] = [];
  for (const alias of Object.keys(patterns)) {
    const star = alias.indexOf('*');
    if (star < 0 || alias.indexOf('*', star + 1) >= 0) continue;
    const prefix = alias.slice(0, star);
    const suffix = alias.slice(star + 1);
    if (!specifier.startsWith(prefix) || !specifier.endsWith(suffix)) continue;
    if (specifier.length < prefix.length + suffix.length) continue;
    matches.push({ prefixLength: prefix.length, alias, wildcard: specifier.slice(prefix.length, specifier.length - suffix.length) });
  }
  matches.sort((left, right) => right.prefixLength - left.prefixLength);
  return [...exact, ...matches.flatMap(({ alias, wildcard }) => patterns[alias].map((target) => target.replace('*', wildcard)))];
}

