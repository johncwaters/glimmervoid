import path from 'node:path';
import { matchPathPatterns } from './tsconfig-paths-core.ts';
import { importLanguageOf } from './import-language-core.ts';
import { manifestPackageIndexOf, packagePrefixMatches, packagesOfManifest } from './import-resolvers/manifest-prefix.ts';
import type { ManifestPackageIndex } from './import-resolvers/manifest-prefix.ts';
import { fileCandidatesOf } from './import-resolvers/file-candidates.ts';
import { declaredNamespaceIndexOf, resolveDeclaredName } from './import-resolvers/declared-namespace.ts';
import type { DeclaredNamespaceIndex } from './import-resolvers/declared-namespace.ts';

export const CALL_IMPORT = /\b(?:require|import)\s*\(\s*(['"])([^'"]+)\1\s*\)/g;
export const STATIC_IMPORT = /\bimport\b(?:(?:(?!\b(?:import|export)\b)[^'";])*?\bfrom)?\s*(['"])([^'"]+)\1/g;
export const EXPORT_FROM =/\bexport\b(?:(?!\b(?:import|export)\b)[^'";])*?\bfrom\s*(['"])([^'"]+)\1/g;
const TYPE_ONLY_IMPORT = /\b(?:import|export)\s+type(?=\s*[{*]|\s+(?!from\b)[A-Za-z_$])(?:(?!\b(?:import|export)\b)[^'";])*?\bfrom\s*(['"])([^'"]+)\1/dg;
const SPECIFIER_PATTERNS = [CALL_IMPORT, STATIC_IMPORT, EXPORT_FROM].map((pattern) => new RegExp(pattern.source, 'dg'));
const STATIC_SPECIFIER_PATTERNS = [STATIC_IMPORT, EXPORT_FROM].map((pattern) => new RegExp(pattern.source, 'dg'));
const MASKING_START = /[/'"`{}]/g;
const WORD_BEFORE = /[\w$]+$/;
const KEYWORDS_BEFORE_REGEX = new Set(['return', 'typeof', 'case', 'do', 'else', 'in', 'instanceof', 'new', 'delete', 'void', 'throw', 'yield', 'await', 'of']);

interface ImportGraph {
  dependentsByPath: Map<string, Set<string>>;
  dependentsByPackage: Map<string, Set<string>>;
  packageKeysByPath: Map<string, string[]>;
}

function blankedRange(sourceText: string, start: number, end: number): string {
  const range = sourceText.slice(start, end);
  return range.includes('\n') ? range.replace(/[^\n]/g, ' ') : ' '.repeat(range.length);
}

function quotedStringEnd(sourceText: string, start: number): number {
  const quote = sourceText[start];
  for (let index = start + 1; index < sourceText.length; index++) {
    const character = sourceText[index];
    if (character === '\\') {
      index++;
      continue;
    }
    if (character === quote) return index + 1;
    if (character === '\n') return index;
  }
  return sourceText.length;
}

const UNKNOWN_REGEX_OUTCOME = 0;
const UNCLOSED_REGEX_OUTCOME = -1;

function regexLiteralEnd(sourceText: string, start: number, outcomesByScanState: Int32Array): number | null {
  const visitedScanStates: number[] = [];
  let isInClass = false;
  let outcome = UNCLOSED_REGEX_OUTCOME;
  for (let index = start + 1; index < sourceText.length; index++) {
    const character = sourceText[index];
    if (character === '\n') break;
    const scanState = index * 2 + (isInClass ? 1 : 0);
    const knownOutcome = outcomesByScanState[scanState];
    if (knownOutcome !== UNKNOWN_REGEX_OUTCOME) {
      outcome = knownOutcome;
      break;
    }
    visitedScanStates.push(scanState);
    if (character === '\\') {
      index++;
      continue;
    }
    if (character === '[') isInClass = true;
    if (character === ']') isInClass = false;
    if (character === '/' && !isInClass) {
      outcome = index + 1;
      break;
    }
  }
  for (const scanState of visitedScanStates) outcomesByScanState[scanState] = outcome;
  return outcome === UNCLOSED_REGEX_OUTCOME ? null : outcome;
}

function templateTextEnd(sourceText: string, start: number): { end: number; opensExpression: boolean } | null {
  for (let index = start; index < sourceText.length; index++) {
    const character = sourceText[index];
    if (character === '\\') {
      index++;
      continue;
    }
    if (character === '`') return { end: index + 1, opensExpression: false };
    if (character === '$' && sourceText[index + 1] === '{') return { end: index + 2, opensExpression: true };
  }
  return null;
}

function slashStartsRegexLiteral(sourceText: string, slashIndex: number): boolean {
  let previousIndex = slashIndex - 1;
  while (previousIndex >= 0 && /\s/.test(sourceText[previousIndex])) previousIndex--;
  if (previousIndex < 0) return true;
  const previousCharacter = sourceText[previousIndex];
  if (/[\w$]/.test(previousCharacter)) return KEYWORDS_BEFORE_REGEX.has(WORD_BEFORE.exec(sourceText.slice(Math.max(0, previousIndex - 16), previousIndex + 1))?.[0] ?? '');
  return !')]}\'"`'.includes(previousCharacter);
}

function maskedSourceOf(sourceText: string): string {
  const maskedParts: string[] = [];
  const braceDepthsOutsideTemplates: number[] = [];
  let braceDepth = 0;
  let keptFrom = 0;
  let index = 0;
  let unclosedTemplateFrom = Number.POSITIVE_INFINITY;
  let commentCloseMissingFrom = Number.POSITIVE_INFINITY;
  let regexOutcomesByScanState: Int32Array | null = null;
  function blank(start: number, end: number): void {
    maskedParts.push(sourceText.slice(keptFrom, start), blankedRange(sourceText, start, end));
    index = end;
    keptFrom = end;
  }
  function continueTemplate(): void {
    const templateText = index < unclosedTemplateFrom ? templateTextEnd(sourceText, index) : null;
    if (!templateText) {
      unclosedTemplateFrom = Math.min(unclosedTemplateFrom, index);
      return;
    }
    const { end, opensExpression } = templateText;
    blank(index, end);
    if (!opensExpression) return;
    braceDepthsOutsideTemplates.push(braceDepth);
    braceDepth = 0;
  }
  while (index < sourceText.length) {
    MASKING_START.lastIndex = index;
    const found = MASKING_START.exec(sourceText);
    if (!found) break;
    const startIndex = found.index;
    const character = found[0];
    const nextCharacter = sourceText[startIndex + 1];
    index = startIndex + 1;
    if (character === '/' && nextCharacter === '/') {
      const lineEnd = sourceText.indexOf('\n', startIndex);
      blank(startIndex, lineEnd < 0 ? sourceText.length : lineEnd);
      continue;
    }
    if (character === '/' && nextCharacter === '*') {
      const commentClose = startIndex < commentCloseMissingFrom ? sourceText.indexOf('*/', startIndex + 2) : -1;
      if (commentClose < 0) commentCloseMissingFrom = Math.min(commentCloseMissingFrom, startIndex);
      if (commentClose >= 0) blank(startIndex, commentClose + 2);
      continue;
    }
    if (character === '"' || character === "'") {
      const stringEnd = quotedStringEnd(sourceText, startIndex);
      const hasClosingQuote = sourceText[stringEnd - 1] === character && stringEnd - 1 > startIndex;
      blank(startIndex + 1, hasClosingQuote ? stringEnd - 1 : stringEnd);
      index = stringEnd;
      continue;
    }
    if (character === '`') {
      blank(startIndex, startIndex + 1);
      continueTemplate();
      continue;
    }
    if (character === '/' && slashStartsRegexLiteral(sourceText, startIndex)) {
      regexOutcomesByScanState ??= new Int32Array(sourceText.length * 2 + 2);
      const literalEnd = regexLiteralEnd(sourceText, startIndex, regexOutcomesByScanState);
      if (literalEnd !== null) blank(startIndex, literalEnd);
      continue;
    }
    if (character === '}' && braceDepth === 0 && braceDepthsOutsideTemplates.length > 0) {
      braceDepth = braceDepthsOutsideTemplates.pop() ?? 0;
      blank(startIndex, startIndex + 1);
      continueTemplate();
      continue;
    }
    if (character === '{') braceDepth++;
    if (character === '}') braceDepth--;
  }
  maskedParts.push(sourceText.slice(keptFrom));
  return maskedParts.join('');
}

function specifierSlicedFrom(sourceText: string, match: RegExpExecArray): string {
  const [specifierStart, specifierEnd] = match.indices?.[2] ?? [0, 0];
  return sourceText.slice(specifierStart, specifierEnd);
}

function specifiersMatchedIn(sourceText: string, maskedText: string, patterns: readonly RegExp[] = SPECIFIER_PATTERNS): string[] {
  const matches: { index: number; specifier: string }[] = [];
  for (const pattern of patterns) {
    for (const match of maskedText.matchAll(pattern)) matches.push({ index: match.index, specifier: specifierSlicedFrom(sourceText, match) });
  }
  matches.sort((left, right) => left.index - right.index);
  return [...new Set(matches.map((match) => match.specifier))];
}

export function extractImportSpecifiers(sourceText: string): string[] {
  return specifiersMatchedIn(sourceText, maskedSourceOf(sourceText));
}

export function extractStaticSpecifiers(sourceText: string): string[] {
  return specifiersMatchedIn(sourceText, maskedSourceOf(sourceText), STATIC_SPECIFIER_PATTERNS);
}

export function extractTypeOnlySpecifiers(sourceText: string): string[] {
  const maskedText = maskedSourceOf(sourceText);
  const typeOnlySpecifiers = [...maskedText.matchAll(TYPE_ONLY_IMPORT)].map((match) => specifierSlicedFrom(sourceText, match));
  if (typeOnlySpecifiers.length === 0) return [];
  const maskedWithoutTypeOnly = maskedText.replace(TYPE_ONLY_IMPORT, (typeOnlyStatement) => ' '.repeat(typeOnlyStatement.length));
  const valueSpecifiers = new Set(specifiersMatchedIn(sourceText, maskedWithoutTypeOnly));
  return [...new Set(typeOnlySpecifiers)].filter((specifier) => !valueSpecifiers.has(specifier));
}

export function relativeImportBasePath(fromPath: string, specifier: string): string {
  return path.posix.normalize(path.posix.join(path.posix.dirname(fromPath), specifier.split('?')[0] ?? specifier));
}

function resolvePythonSpecifier(fromPath: string, specifier: string, knownPaths: Set<string>): string | null {
  let moduleName = specifier;
  let directory = '';
  if (specifier.startsWith('.')) {
    directory = path.posix.dirname(fromPath);
    let dotCount = 0;
    while (specifier[dotCount] === '.') dotCount++;
    for (let index = 1; index < dotCount; index++) {
      if (directory === '.') return null;
      directory = path.posix.dirname(directory);
    }
    moduleName = specifier.slice(dotCount);
  }
  const modulePath = path.posix.normalize(path.posix.join(directory, moduleName.replaceAll('.', '/')));
  if (modulePath === '..' || modulePath.startsWith('../') || path.posix.isAbsolute(modulePath)) return null;
  const candidates = moduleName ? [`${modulePath}.py`, `${modulePath}/__init__.py`] : [path.posix.join(directory, '__init__.py')];
  return candidates.find((candidate) => knownPaths.has(candidate)) ?? null;
}

function sourceCandidates(candidatePath: string): string[] {
  const mappedExtension: Record<string, string> = { '.js': '.ts', '.jsx': '.tsx', '.mjs': '.mts', '.cjs': '.cts' };
  const extension = path.posix.extname(candidatePath);
  const mapped = mappedExtension[extension];
  return [
    candidatePath,
    ...(mapped ? [`${candidatePath.slice(0, -extension.length)}${mapped}`] : []),
    `${candidatePath}.ts`, `${candidatePath}.js`, `${candidatePath}.mjs`, `${candidatePath}.cjs`,
    `${candidatePath}.tsx`, `${candidatePath}.jsx`, `${candidatePath}.mts`, `${candidatePath}.cts`,
    `${candidatePath}/index.ts`, `${candidatePath}/index.js`, `${candidatePath}/index.tsx`,
  ];
}

interface RepoResolution {
  knownPaths: Set<string>;
  sourcePaths: Set<string>;
  filesByDirectory: Map<string, string[]>;
  importsMap: Record<string, string>;
  tsconfigTargets: (fromPath: string, specifier: string) => string[];
  packages: ManifestPackageIndex;
  packageFilesByKey: Map<string, string[]>;
  packageKeyBySpecifier: Map<string, string | null>;
  targetFilesByLanguage: Map<string, Map<string, string[]>>;
  declaredNamespaceByFamily: Map<string, DeclaredNamespaceIndex>;
  pathsByBasename: Map<string, string[]>;
  suffixMatchBySuffix: Map<string, string[]>;
}

function pathsByBasenameOf(knownPaths: Iterable<string>): Map<string, string[]> {
  const pathsByBasename = new Map<string, string[]>();
  for (const knownPath of knownPaths) {
    const basename = path.posix.basename(knownPath);
    const sameBasename = pathsByBasename.get(basename) ?? [];
    sameBasename.push(knownPath);
    pathsByBasename.set(basename, sameBasename);
  }
  return pathsByBasename;
}

function filesByDirectoryOf(knownPaths: Iterable<string>): Map<string, string[]> {
  const filesByDirectory = new Map<string, string[]>();
  for (const knownPath of knownPaths) {
    const directory = path.posix.dirname(knownPath);
    const directoryFiles = filesByDirectory.get(directory) ?? [];
    directoryFiles.push(knownPath);
    filesByDirectory.set(directory, directoryFiles);
  }
  return filesByDirectory;
}

function nearestTargetFinder(targetDirectories: ReadonlySet<string>): (directory: string) => string | null {
  const nearestTargetByDirectory = new Map<string, string | null>();
  return (directory) => {
    const unresolvedDirectories: string[] = [];
    let nearestTarget: string | null = null;
    for (let current = directory; ; current = path.posix.dirname(current)) {
      if (nearestTargetByDirectory.has(current)) {
        nearestTarget = nearestTargetByDirectory.get(current) ?? null;
        break;
      }
      unresolvedDirectories.push(current);
      if (targetDirectories.has(current)) {
        nearestTarget = current;
        break;
      }
      if (path.posix.dirname(current) === current) break;
    }
    for (const unresolvedDirectory of unresolvedDirectories) nearestTargetByDirectory.set(unresolvedDirectory, nearestTarget);
    return nearestTarget;
  };
}

function targetFilesOf(language: NonNullable<ReturnType<typeof importLanguageOf>>, manifestName: string, repo: RepoResolution): Map<string, string[]> {
  const cached = repo.targetFilesByLanguage.get(language.id);
  if (cached) return cached;
  const nearestTargetOf = nearestTargetFinder(new Set(packagesOfManifest(repo.packages, manifestName).map((manifestPackage) => manifestPackage.sourceDirectory)));
  const filesByTarget = new Map<string, string[]>();
  for (const knownPath of repo.knownPaths) {
    if (importLanguageOf(knownPath) !== language) continue;
    const nearestTarget = nearestTargetOf(path.posix.dirname(knownPath));
    if (nearestTarget === null) continue;
    const targetFiles = filesByTarget.get(nearestTarget) ?? [];
    targetFiles.push(knownPath);
    filesByTarget.set(nearestTarget, targetFiles);
  }
  repo.targetFilesByLanguage.set(language.id, filesByTarget);
  return filesByTarget;
}

function uniqueSuffixMatch(suffix: string, repo: RepoResolution): string[] {
  const cached = repo.suffixMatchBySuffix.get(suffix);
  if (cached) return cached;
  const matches = (repo.pathsByBasename.get(path.posix.basename(suffix)) ?? []).filter((candidate) => candidate === suffix || candidate.endsWith(`/${suffix}`));
  const uniqueMatch = matches.length === 1 ? matches : [];
  repo.suffixMatchBySuffix.set(suffix, uniqueMatch);
  return uniqueMatch;
}

function resolvePackageKey(fromPath: string, specifier: string, repo: RepoResolution): string | null {
  const language = importLanguageOf(fromPath);
  if (language?.resolver.kind !== 'packageDirectory' || path.posix.normalize(specifier) !== specifier) return null;
  const specifierKey = `${language.id}\0${specifier}`;
  const cached = repo.packageKeyBySpecifier.get(specifierKey);
  if (cached !== undefined) return cached;
  const { excludedTargetPattern, isRecursive, manifestName } = language.resolver;
  const packageKeyOf = (directory: string) => {
    const packageKey = `${language.id}:${directory}`;
    if (repo.packageFilesByKey.has(packageKey)) return packageKey;
    const directoryFiles = isRecursive ? (targetFilesOf(language, manifestName, repo).get(directory) ?? []) : (repo.filesByDirectory.get(directory) ?? []);
    repo.packageFilesByKey.set(packageKey, directoryFiles.filter((candidate) => importLanguageOf(candidate) === language && !excludedTargetPattern?.test(candidate)));
    return packageKey;
  };
  const packageKey = packagePrefixMatches(repo.packages, manifestName, specifier)
    .map(({ manifestPackage, remainder }) => packageKeyOf(path.posix.join(manifestPackage.sourceDirectory, ...remainder)))
    .find((candidateKey) => (repo.packageFilesByKey.get(candidateKey)?.length ?? 0) > 0) ?? null;
  repo.packageKeyBySpecifier.set(specifierKey, packageKey);
  return packageKey;
}

function declaredNamespacesOf(declaredNamesByPath: ReadonlyMap<string, readonly string[]>, knownPaths: ReadonlySet<string>): Map<string, DeclaredNamespaceIndex> {
  const declaredNamesByFamily = new Map<string, [string, readonly string[]][]>();
  for (const [repoPath, declaredNames] of declaredNamesByPath) {
    const resolver = importLanguageOf(repoPath)?.resolver;
    if (resolver?.kind !== 'declaredNamespace' || declaredNames.length === 0 || !knownPaths.has(repoPath)) continue;
    const familyDeclarations = declaredNamesByFamily.get(resolver.family) ?? [];
    familyDeclarations.push([repoPath, declaredNames]);
    declaredNamesByFamily.set(resolver.family, familyDeclarations);
  }
  return new Map([...declaredNamesByFamily].map(([family, declarations]) => [family, declaredNamespaceIndexOf(declarations)]));
}

type DeclaredImport = { packageKey: string } | { importedPaths: readonly string[] };

function resolveDeclaredImport(fromPath: string, specifier: string, repo: RepoResolution): DeclaredImport | null {
  const resolver = importLanguageOf(fromPath)?.resolver;
  if (resolver?.kind !== 'declaredNamespace') return null;
  const index = repo.declaredNamespaceByFamily.get(resolver.family);
  const resolution = index && resolveDeclaredName(index, specifier);
  if (!index || !resolution) return { importedPaths: [] };
  if (resolution.memberFiles.length === 1) return { importedPaths: resolution.memberFiles };
  const isMemberImport = resolution.memberFiles.length > 1;
  const importedName = isMemberImport && resolution.memberName ? resolution.memberName : resolution.declaredName;
  const packageKey = `${resolver.family}#${importedName}`;
  if (!repo.packageFilesByKey.has(packageKey)) repo.packageFilesByKey.set(packageKey, isMemberImport ? [...resolution.memberFiles] : (index.filesByName.get(resolution.declaredName) ?? []));
  return { packageKey };
}

function resolveSpecifier(fromPath: string, specifier: string, repo: RepoResolution): string[] {
  const language = importLanguageOf(fromPath);
  if (language?.resolver.kind === 'candidates') {
    const { paths, suffixes } = fileCandidatesOf(language.id, fromPath, specifier, repo.packages);
    const found = paths.find((candidate) => repo.sourcePaths.has(candidate)) ?? suffixes.map((suffix) => uniqueSuffixMatch(suffix, repo)).find((matches) => matches.length > 0)?.[0];
    return found && repo.knownPaths.has(found) ? [found] : [];
  }
  if (language?.resolver.kind === 'packageDirectory') return [];
  if (language?.id === 'python') {
    const pythonTarget = resolvePythonSpecifier(fromPath, specifier, repo.knownPaths);
    return pythonTarget ? [pythonTarget] : [];
  }
  const isRelative = specifier.startsWith('./') || specifier.startsWith('../');
  const aliasTargets = specifier.startsWith('#')
    ? matchPathPatterns(specifier, Object.fromEntries(Object.entries(repo.importsMap).map(([alias, target]) => [alias, [target]])))
    : [];
  const targets = isRelative ? [path.posix.join(path.posix.dirname(fromPath), specifier)] : specifier.startsWith('#') ? aliasTargets : repo.tsconfigTargets(fromPath, specifier);
  for (const target of targets) {
    const candidatePath = path.posix.normalize(target.replace(/^\.\//, ''));
    if (candidatePath.startsWith('../') || candidatePath === '..' || path.posix.isAbsolute(candidatePath)) continue;
    const found = sourceCandidates(candidatePath).find((candidate) => repo.knownPaths.has(candidate));
    if (found) return [found];
  }
  return [];
}

export function buildImportGraph({
  specifiersByPath,
  importsMap,
  tsconfigTargets = () => [],
  manifestTextByPath = new Map(),
  declaredNamesByPath = new Map(),
  unscannedSourcePaths = [],
}: {
  specifiersByPath: Map<string, string[]>;
  importsMap: Record<string, string>;
  tsconfigTargets?: (fromPath: string, specifier: string) => string[];
  manifestTextByPath?: ReadonlyMap<string, string>;
  declaredNamesByPath?: ReadonlyMap<string, readonly string[]>;
  unscannedSourcePaths?: readonly string[];
}): ImportGraph {
  const knownPaths = new Set(specifiersByPath.keys());
  const sourcePaths = new Set([...knownPaths, ...unscannedSourcePaths]);
  const repo: RepoResolution = { knownPaths, sourcePaths, filesByDirectory: filesByDirectoryOf(knownPaths), importsMap, tsconfigTargets, packages: manifestPackageIndexOf(manifestTextByPath), packageFilesByKey: new Map(), packageKeyBySpecifier: new Map(), targetFilesByLanguage: new Map(), declaredNamespaceByFamily: declaredNamespacesOf(declaredNamesByPath, knownPaths), pathsByBasename: pathsByBasenameOf(sourcePaths), suffixMatchBySuffix: new Map() };
  const dependentsByPath = new Map(
    [...knownPaths].map((knownPath): [string, Set<string>] => [knownPath, new Set()]),
  );
  const dependentsByPackage = new Map<string, Set<string>>();

  for (const [fromPath, specifiers] of specifiersByPath) {
    for (const specifier of specifiers) {
      const declaredImport = resolveDeclaredImport(fromPath, specifier, repo);
      const packageKey = declaredImport && 'packageKey' in declaredImport ? declaredImport.packageKey : resolvePackageKey(fromPath, specifier, repo);
      if (packageKey) {
        dependentsByPackage.set(packageKey, (dependentsByPackage.get(packageKey) ?? new Set()).add(fromPath));
        continue;
      }
      const importedPaths = declaredImport && 'importedPaths' in declaredImport ? declaredImport.importedPaths : resolveSpecifier(fromPath, specifier, repo);
      for (const importedPath of importedPaths) {
        if (importedPath !== fromPath) dependentsByPath.get(importedPath)?.add(fromPath);
      }
    }
  }

  const packageKeysByPath = new Map<string, string[]>();
  for (const packageKey of dependentsByPackage.keys()) {
    for (const packagePath of repo.packageFilesByKey.get(packageKey) ?? []) {
      const packageKeys = packageKeysByPath.get(packagePath) ?? [];
      packageKeys.push(packageKey);
      packageKeysByPath.set(packagePath, packageKeys);
    }
  }

  return { dependentsByPath, dependentsByPackage, packageKeysByPath };
}

export function originByDependentPath(dependentsByPath: ReadonlyMap<string, ReadonlySet<string>>, startPaths: Iterable<string>): Map<string, string> {
  const originByPath = new Map([...startPaths].map((startPath): [string, string] => [startPath, startPath]));
  const queuedPaths = [...originByPath.keys()];
  for (let index = 0; index < queuedPaths.length; index++) {
    const queuedPath = queuedPaths[index];
    const origin = originByPath.get(queuedPath) ?? queuedPath;
    for (const dependentPath of dependentsByPath.get(queuedPath) ?? []) {
      if (originByPath.has(dependentPath)) continue;
      originByPath.set(dependentPath, origin);
      queuedPaths.push(dependentPath);
    }
  }
  return originByPath;
}

export function readImportsMap(packageJsonText: string | null): Record<string, string> {
  if (!packageJsonText) return {};
  try {
    const parsed: unknown = JSON.parse(packageJsonText);
    if (!parsed || typeof parsed !== 'object' || !('imports' in parsed)) return {};
    const imports = parsed.imports;
    if (!imports || typeof imports !== 'object') return {};
    const importsMap: Record<string, string> = {};
    for (const [alias, target] of Object.entries(imports)) {
      if (typeof target === 'string') importsMap[alias] = target;
    }
    return importsMap;
  } catch {
    return {};
  }
}
