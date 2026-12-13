export interface StyleRule {
  selectorChain: string[];
  declarations: string[];
}

const withoutComments = (stylesheet: string) => stylesheet.replace(/\/\*[\s\S]*?\*\//g, '');

export function styleRulesOf(stylesheet: string): StyleRule[] {
  const rules: StyleRule[] = [];
  const openRules: StyleRule[] = [];
  let pendingText = '';
  for (const character of withoutComments(stylesheet)) {
    if (character === '{') {
      openRules.push({ selectorChain: [...(openRules.at(-1)?.selectorChain ?? []), pendingText.trim()], declarations: [] });
      pendingText = '';
      continue;
    }
    if (character === ';' || character === '}') {
      const declaration = pendingText.trim().replace(/\s+/g, ' ');
      if (declaration !== '') openRules.at(-1)?.declarations.push(declaration);
      pendingText = '';
      if (character === '}') {
        const closedRule = openRules.pop();
        if (closedRule) rules.push(closedRule);
      }
      continue;
    }
    pendingText += character;
  }
  return rules;
}
