import { z } from 'zod';

import { isRecord } from '../coerce.ts';
import { errorMessage } from '../text.ts';

export const STORED_OUTPUT_CONTRACT_DIALECTS = ['openapi-3.0'] as const;
export type StoredOutputContractDialect = (typeof STORED_OUTPUT_CONTRACT_DIALECTS)[number];
export const OUTPUT_CONTRACT_DIALECT: StoredOutputContractDialect = 'openapi-3.0';

type ScalarRuleKind = 'type' | 'string' | 'boolean' | 'non-negative-int' | 'finite-number' | 'positive-number' | 'primitive-enum' | 'primitive';
type PlainRecord = Record<string, unknown>;
type KeywordValidator = (keywordValue: unknown) => string | null;

const OPENAPI_30_SCALAR_KEYWORD_KINDS: Readonly<Record<string, ScalarRuleKind>> = Object.freeze({
  type: 'type',
  title: 'string',
  description: 'string',
  nullable: 'boolean',
  uniqueItems: 'boolean',
  minLength: 'non-negative-int',
  maxLength: 'non-negative-int',
  minItems: 'non-negative-int',
  maxItems: 'non-negative-int',
  minProperties: 'non-negative-int',
  maxProperties: 'non-negative-int',
  minimum: 'finite-number',
  maximum: 'finite-number',
  exclusiveMinimum: 'finite-number',
  exclusiveMaximum: 'finite-number',
  multipleOf: 'positive-number',
  enum: 'primitive-enum',
  const: 'primitive',
});

export const OUTPUT_CONTRACT_WIRE_PROFILE = Object.freeze({
  dialect: OUTPUT_CONTRACT_DIALECT,
  supportedWireDialects: [...STORED_OUTPUT_CONTRACT_DIALECTS],
  limits: Object.freeze({
    maxBytes: 16 * 1024,
    maxDepth: 16,
    maxNodes: 256,
    maxEnumValues: 64,
    maxCombinatorBranches: 16,
    maxAllOfBranches: 8,
    maxTotalAllOfBranches: 16,
    maxTotalBranches: 64,
    maxRawValuesPerNode: 8,
  }),
  validTypes: Object.freeze(['string', 'number', 'integer', 'boolean', 'array', 'object', 'null'] as const),
  disallowedTypePairs: Object.freeze([Object.freeze(['object', 'array'] as const)] as const),
  forbiddenObjectKeys: Object.freeze(['__proto__', 'constructor', 'prototype'] as const),
  combinatorKeywords: Object.freeze(['anyOf', 'oneOf', 'allOf'] as const),
  combinatorAllowedAlongside: Object.freeze(['title', 'description', 'nullable'] as const),
  objectStructuralKeywords: Object.freeze(['items', 'properties', 'required', 'additionalProperties'] as const),
  keywordTypeAlignment: Object.freeze({
    object: Object.freeze(['properties', 'required', 'additionalProperties', 'minProperties', 'maxProperties'] as const),
    array: Object.freeze(['items', 'minItems', 'maxItems', 'uniqueItems'] as const),
    string: Object.freeze(['minLength', 'maxLength'] as const),
    numberOrInteger: Object.freeze(['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf'] as const),
  }),
  arrayBoundsRequireItems: Object.freeze(['minItems', 'maxItems', 'uniqueItems'] as const),
  scalarKeywordKinds: OPENAPI_30_SCALAR_KEYWORD_KINDS,
  forbidDuplicateTypes: true,
  forbidStrictObjectInsideAllOf: true,
  forbidNestedAllOf: true,
  requirePropertiesForRequired: true,
  requireConstrainingKeyword: true,
  forbidEnumConstMix: true,
  forbidEnumConstWithStructuralKeywords: true,
  forbidSameNodeCombinatorMixing: true,
  primitiveLiteralsOnly: true,
});

const VALID_SCHEMA_TYPE_SET: ReadonlySet<string> = new Set(OUTPUT_CONTRACT_WIRE_PROFILE.validTypes);
const FORBIDDEN_OBJECT_KEYS: ReadonlySet<string> = new Set(OUTPUT_CONTRACT_WIRE_PROFILE.forbiddenObjectKeys);
const COMBINATOR_KEYWORDS = OUTPUT_CONTRACT_WIRE_PROFILE.combinatorKeywords;
const OBJECT_KEYWORDS: ReadonlySet<string> = new Set(OUTPUT_CONTRACT_WIRE_PROFILE.keywordTypeAlignment.object);
const ARRAY_KEYWORDS: ReadonlySet<string> = new Set(OUTPUT_CONTRACT_WIRE_PROFILE.keywordTypeAlignment.array);
const STRING_KEYWORDS: ReadonlySet<string> = new Set(OUTPUT_CONTRACT_WIRE_PROFILE.keywordTypeAlignment.string);
const NUMBER_KEYWORDS: ReadonlySet<string> = new Set(OUTPUT_CONTRACT_WIRE_PROFILE.keywordTypeAlignment.numberOrInteger);
const STRUCTURAL_KEYWORDS: ReadonlySet<string> = new Set([...OBJECT_KEYWORDS, ...ARRAY_KEYWORDS, ...STRING_KEYWORDS, ...NUMBER_KEYWORDS]);

interface DialectProfile {
  readonly scalarValidators: Readonly<Record<string, KeywordValidator>>;
  readonly allowedKeywords: ReadonlySet<string>;
}

interface SchemaStackFrame {
  schemaNode: PlainRecord;
  depth: number;
  insideAllOf: boolean;
}

interface StructureLimits {
  maxBytes: number;
  maxDepth: number;
  maxNodes: number;
  maxCombinatorBranches: number;
  maxAllOfBranches: number;
  maxTotalAllOfBranches: number;
  maxTotalBranches: number;
  forbidNestedAllOf: boolean;
  profile: DialectProfile;
}

function isJsonPrimitive(candidate: unknown): candidate is string | number | boolean | null {
  if (candidate === null || typeof candidate === 'string' || typeof candidate === 'boolean') return true;
  return typeof candidate === 'number' && Number.isFinite(candidate);
}

function validateTypeKeyword(typeValue: unknown): string | null {
  if (typeof typeValue === 'string') {
    return VALID_SCHEMA_TYPE_SET.has(typeValue) ? null : `outputContract has unknown type "${typeValue}"`;
  }
  if (!Array.isArray(typeValue) || typeValue.length === 0) return 'outputContract type must be a JSON Schema type name or non-empty list';
  const seenTypes = new Set<string>();
  for (const typeEntry of typeValue) {
    if (typeof typeEntry !== 'string' || !VALID_SCHEMA_TYPE_SET.has(typeEntry)) return 'outputContract type list contains an unknown type';
    if (OUTPUT_CONTRACT_WIRE_PROFILE.forbidDuplicateTypes && seenTypes.has(typeEntry)) return `outputContract type list repeats "${typeEntry}"`;
    seenTypes.add(typeEntry);
  }
  for (const [firstType, secondType] of OUTPUT_CONTRACT_WIRE_PROFILE.disallowedTypePairs) {
    if (seenTypes.has(firstType) && seenTypes.has(secondType)) {
      return `outputContract type list cannot combine ${firstType} and ${secondType}; use oneOf or anyOf`;
    }
  }
  return null;
}

function validateEnumKeyword(enumValue: unknown, maxEnumValues: number): string | null {
  if (!Array.isArray(enumValue) || enumValue.length === 0) return 'outputContract enum must be a non-empty array';
  if (enumValue.length > maxEnumValues) return `outputContract enum may list at most ${maxEnumValues} values`;
  for (const memberValue of enumValue) {
    if (OUTPUT_CONTRACT_WIRE_PROFILE.primitiveLiteralsOnly && !isJsonPrimitive(memberValue)) return 'outputContract enum values must be JSON primitives (string, number, boolean, or null)';
  }
  return null;
}

function validatorForScalarKind(keywordName: string, ruleKind: ScalarRuleKind, maxEnumValues: number): KeywordValidator {
  switch (ruleKind) {
    case 'type': return validateTypeKeyword;
    case 'string': return (keywordValue) => (typeof keywordValue === 'string' ? null : `outputContract ${keywordName} must be a string`);
    case 'boolean': return (keywordValue) => (typeof keywordValue === 'boolean' ? null : `outputContract ${keywordName} must be a boolean`);
    case 'non-negative-int': return (keywordValue) => (typeof keywordValue === 'number' && Number.isInteger(keywordValue) && keywordValue >= 0 ? null : `outputContract ${keywordName} must be a non-negative integer`);
    case 'finite-number': return (keywordValue) => (typeof keywordValue === 'number' && Number.isFinite(keywordValue) ? null : `outputContract ${keywordName} must be a finite number`);
    case 'positive-number': return (keywordValue) => (typeof keywordValue === 'number' && Number.isFinite(keywordValue) && keywordValue > 0 ? null : `outputContract ${keywordName} must be a positive number`);
    case 'primitive-enum': return (keywordValue) => validateEnumKeyword(keywordValue, maxEnumValues);
    case 'primitive': return (keywordValue) => (!OUTPUT_CONTRACT_WIRE_PROFILE.primitiveLiteralsOnly || isJsonPrimitive(keywordValue) ? null : `outputContract ${keywordName} value must be a JSON primitive (string, number, boolean, or null)`);
  }
}

function buildDialectProfile(scalarKeywordKinds: Readonly<Record<string, ScalarRuleKind>>, maxEnumValues: number): DialectProfile {
  const scalarValidators: Record<string, KeywordValidator> = {};
  for (const [keywordName, ruleKind] of Object.entries(scalarKeywordKinds)) {
    scalarValidators[keywordName] = validatorForScalarKind(keywordName, ruleKind, maxEnumValues);
  }
  const allowedKeywords: ReadonlySet<string> = new Set([
    ...Object.keys(scalarValidators),
    ...OUTPUT_CONTRACT_WIRE_PROFILE.objectStructuralKeywords,
    ...COMBINATOR_KEYWORDS,
  ]);
  return { scalarValidators, allowedKeywords };
}

const INGRESS_DIALECT_PROFILES: Readonly<Record<StoredOutputContractDialect, DialectProfile>> = {
  'openapi-3.0': buildDialectProfile(OPENAPI_30_SCALAR_KEYWORD_KINDS, OUTPUT_CONTRACT_WIRE_PROFILE.limits.maxEnumValues),
};
const STORED_DIALECT_PROFILES: Readonly<Record<StoredOutputContractDialect, DialectProfile>> = {
  'openapi-3.0': buildDialectProfile(OPENAPI_30_SCALAR_KEYWORD_KINDS, 512),
};

function findUnsafeJsonValue(rootValue: unknown, maxValues: number): string | null {
  const pendingValues: unknown[] = [rootValue];
  let inspectedCount = 0;
  while (pendingValues.length > 0) {
    const currentValue = pendingValues.pop();
    inspectedCount += 1;
    if (inspectedCount > maxValues) return 'outputContract contains too many values';
    if (typeof currentValue === 'number' && !Number.isFinite(currentValue)) return 'outputContract numbers must be finite';
    if (Array.isArray(currentValue)) {
      for (const element of currentValue) pendingValues.push(element);
      continue;
    }
    if (!isRecord(currentValue)) continue;
    for (const propertyKey of Object.keys(currentValue)) {
      if (FORBIDDEN_OBJECT_KEYS.has(propertyKey)) return `outputContract forbids key "${propertyKey}"`;
      pendingValues.push(currentValue[propertyKey]);
    }
  }
  return null;
}

function declaredTypeSetOf(schemaNode: PlainRecord): ReadonlySet<string> {
  if (typeof schemaNode.type === 'string') return new Set([schemaNode.type]);
  if (Array.isArray(schemaNode.type)) return new Set(schemaNode.type.filter((entry): entry is string => typeof entry === 'string'));
  return new Set();
}

function matchesDeclaredType(primitiveValue: string | number | boolean | null, declaredTypes: ReadonlySet<string>, isNullable: boolean): boolean {
  if (primitiveValue === null) return isNullable || declaredTypes.has('null');
  if (typeof primitiveValue === 'string') return declaredTypes.has('string');
  if (typeof primitiveValue === 'boolean') return declaredTypes.has('boolean');
  if (declaredTypes.has('number')) return true;
  return declaredTypes.has('integer') && Number.isInteger(primitiveValue);
}

function validateLiteralConstraints(schemaNode: PlainRecord, declaredTypes: ReadonlySet<string>, nodeKeys: readonly string[]): string | null {
  const hasEnum = Object.hasOwn(schemaNode, 'enum');
  const hasConst = Object.hasOwn(schemaNode, 'const');
  if (!hasEnum && !hasConst) return null;
  if (OUTPUT_CONTRACT_WIRE_PROFILE.forbidEnumConstMix && hasEnum && hasConst) return 'outputContract node cannot combine enum and const';
  if (OUTPUT_CONTRACT_WIRE_PROFILE.forbidEnumConstWithStructuralKeywords && nodeKeys.some((keywordName) => STRUCTURAL_KEYWORDS.has(keywordName))) {
    return 'outputContract enum/const node cannot combine structural keywords';
  }
  if (declaredTypes.size === 0) return null;
  const isNullable = schemaNode.nullable === true;
  const literals = hasEnum ? (schemaNode.enum as (string | number | boolean | null)[]) : [schemaNode.const as string | number | boolean | null];
  for (const literalValue of literals) {
    if (!matchesDeclaredType(literalValue, declaredTypes, isNullable)) return 'outputContract enum/const value does not match declared type';
  }
  return null;
}

function validateCombinatorIsolation(schemaNode: PlainRecord, nodeKeys: readonly string[]): string | null {
  if (!OUTPUT_CONTRACT_WIRE_PROFILE.forbidSameNodeCombinatorMixing) return null;
  const presentCombinators = COMBINATOR_KEYWORDS.filter((combinatorName) => Object.hasOwn(schemaNode, combinatorName));
  if (presentCombinators.length === 0) return null;
  if (presentCombinators.length > 1) return 'outputContract node may declare at most one of anyOf, oneOf, or allOf';
  const allowedAlongside = new Set<string>([presentCombinators[0], ...OUTPUT_CONTRACT_WIRE_PROFILE.combinatorAllowedAlongside]);
  for (const keywordName of nodeKeys) {
    if (!allowedAlongside.has(keywordName)) return `outputContract ${presentCombinators[0]} node cannot combine keyword "${keywordName}"`;
  }
  return null;
}

function validateTypeKeywordAlignment(schemaNode: PlainRecord, declaredTypes: ReadonlySet<string>, nodeKeys: readonly string[]): string | null {
  for (const keywordName of nodeKeys) {
    if (OBJECT_KEYWORDS.has(keywordName) && !declaredTypes.has('object')) return `outputContract "${keywordName}" requires type "object"`;
    if (ARRAY_KEYWORDS.has(keywordName) && !declaredTypes.has('array')) return `outputContract "${keywordName}" requires type "array"`;
    if (STRING_KEYWORDS.has(keywordName) && !declaredTypes.has('string')) return `outputContract "${keywordName}" requires type "string"`;
    if (NUMBER_KEYWORDS.has(keywordName) && !declaredTypes.has('number') && !declaredTypes.has('integer')) return `outputContract "${keywordName}" requires type "number" or "integer"`;
  }
  if (OUTPUT_CONTRACT_WIRE_PROFILE.arrayBoundsRequireItems.some((keywordName) => Object.hasOwn(schemaNode, keywordName)) && !Object.hasOwn(schemaNode, 'items')) {
    return 'outputContract array bounds (minItems, maxItems, uniqueItems) require items';
  }
  return null;
}

function validateNodeComposition(schemaNode: PlainRecord): string | null {
  const nodeKeys = Object.keys(schemaNode);
  const hasConstraint = Object.hasOwn(schemaNode, 'type') || Object.hasOwn(schemaNode, 'enum') || Object.hasOwn(schemaNode, 'const') || COMBINATOR_KEYWORDS.some((name) => Object.hasOwn(schemaNode, name));
  if (OUTPUT_CONTRACT_WIRE_PROFILE.requireConstrainingKeyword && !hasConstraint) return 'outputContract node must declare type, enum, const, anyOf, oneOf, or allOf';
  const combinatorError = validateCombinatorIsolation(schemaNode, nodeKeys);
  if (combinatorError !== null) return combinatorError;
  const declaredTypes = declaredTypeSetOf(schemaNode);
  const literalError = validateLiteralConstraints(schemaNode, declaredTypes, nodeKeys);
  if (literalError !== null) return literalError;
  return validateTypeKeywordAlignment(schemaNode, declaredTypes, nodeKeys);
}

function validateRequiredAgainstProperties(requiredList: unknown, propertiesMap: unknown): string | null {
  if (!Array.isArray(requiredList)) return 'outputContract required must be an array of property names';
  const definedProperties = isRecord(propertiesMap) ? propertiesMap : null;
  for (const requiredName of requiredList) {
    if (typeof requiredName !== 'string' || FORBIDDEN_OBJECT_KEYS.has(requiredName)) return 'outputContract required contains an invalid property name';
    if (OUTPUT_CONTRACT_WIRE_PROFILE.requirePropertiesForRequired && (definedProperties === null || !Object.hasOwn(definedProperties, requiredName))) {
      return `outputContract required property "${requiredName}" must be declared in properties`;
    }
  }
  return null;
}

function enqueuePropertiesMap(propertiesMap: unknown, nextDepth: number, pendingFrames: SchemaStackFrame[]): string | null {
  if (!isRecord(propertiesMap)) return 'outputContract properties must be an object of schemas';
  for (const [propertyName, propertySchema] of Object.entries(propertiesMap)) {
    if (FORBIDDEN_OBJECT_KEYS.has(propertyName)) return `outputContract forbids property "${propertyName}"`;
    if (!isRecord(propertySchema)) return `outputContract property "${propertyName}" must be a schema object`;
    pendingFrames.push({ schemaNode: propertySchema, depth: nextDepth, insideAllOf: false });
  }
  return null;
}

function enqueueObjectKeywords(schemaNode: PlainRecord, nextDepth: number, pendingFrames: SchemaStackFrame[]): string | null {
  if (Object.hasOwn(schemaNode, 'required')) {
    const requiredError = validateRequiredAgainstProperties(schemaNode.required, schemaNode.properties);
    if (requiredError !== null) return requiredError;
  }
  if (Object.hasOwn(schemaNode, 'items')) {
    if (!isRecord(schemaNode.items)) return 'outputContract items must be a schema object';
    pendingFrames.push({ schemaNode: schemaNode.items, depth: nextDepth, insideAllOf: false });
  }
  if (Object.hasOwn(schemaNode, 'additionalProperties')) {
    const additional = schemaNode.additionalProperties;
    if (typeof additional !== 'boolean' && !isRecord(additional)) return 'outputContract additionalProperties must be a boolean or schema object';
    if (isRecord(additional)) pendingFrames.push({ schemaNode: additional, depth: nextDepth, insideAllOf: false });
  }
  if (!Object.hasOwn(schemaNode, 'properties')) return null;
  return enqueuePropertiesMap(schemaNode.properties, nextDepth, pendingFrames);
}

function enqueueCombinatorKeywords(frame: SchemaStackFrame, pendingFrames: SchemaStackFrame[], limits: StructureLimits): string | null {
  const { schemaNode, depth, insideAllOf } = frame;
  for (const combinatorName of COMBINATOR_KEYWORDS) {
    if (!Object.hasOwn(schemaNode, combinatorName)) continue;
    if (combinatorName === 'allOf' && limits.forbidNestedAllOf && insideAllOf) {
      return 'outputContract cannot nest allOf inside allOf';
    }
    const branchList = schemaNode[combinatorName];
    if (!Array.isArray(branchList) || branchList.length === 0) return `outputContract ${combinatorName} must be a non-empty array of schemas`;
    const branchLimit = combinatorName === 'allOf' ? limits.maxAllOfBranches : limits.maxCombinatorBranches;
    if (branchList.length > branchLimit) return `outputContract ${combinatorName} may declare at most ${branchLimit} branches`;
    const branchInsideAllOf = insideAllOf || combinatorName === 'allOf';
    for (const branchSchema of branchList) {
      if (!isRecord(branchSchema)) return `outputContract ${combinatorName} entries must be schema objects`;
      pendingFrames.push({ schemaNode: branchSchema, depth: depth + 1, insideAllOf: branchInsideAllOf });
    }
  }
  return null;
}

function unionBranchCostOf(schemaNode: PlainRecord): number {
  let cost = 0;
  if (Array.isArray(schemaNode.type) && schemaNode.type.length > 1) cost += schemaNode.type.length;
  if (Array.isArray(schemaNode.enum)) {
    const isAllStrings = schemaNode.enum.every((entry) => typeof entry === 'string');
    cost += isAllStrings ? 1 : schemaNode.enum.length;
  }
  for (const combinatorName of COMBINATOR_KEYWORDS) {
    const branchList = schemaNode[combinatorName];
    if (Array.isArray(branchList)) cost += branchList.length;
  }
  return cost;
}

function validateSchemaNode(frame: SchemaStackFrame, pendingFrames: SchemaStackFrame[], limits: StructureLimits): string | null {
  const { schemaNode, depth, insideAllOf } = frame;
  if (depth > limits.maxDepth) return `outputContract nesting depth exceeds ${limits.maxDepth}`;
  for (const [keywordName, keywordValue] of Object.entries(schemaNode)) {
    if (!limits.profile.allowedKeywords.has(keywordName)) return `outputContract does not allow keyword "${keywordName}"`;
    const scalarValidator = limits.profile.scalarValidators[keywordName];
    const scalarError = scalarValidator ? scalarValidator(keywordValue) : null;
    if (scalarError !== null) return scalarError;
  }
  if (OUTPUT_CONTRACT_WIRE_PROFILE.forbidStrictObjectInsideAllOf && insideAllOf && schemaNode.additionalProperties === false) {
    return 'outputContract allOf branches cannot use additionalProperties: false';
  }
  const compositionError = validateNodeComposition(schemaNode);
  if (compositionError !== null) return compositionError;
  const objectError = enqueueObjectKeywords(schemaNode, depth + 1, pendingFrames);
  if (objectError !== null) return objectError;
  return enqueueCombinatorKeywords(frame, pendingFrames, limits);
}

function ingressLimitsFor(dialect: StoredOutputContractDialect): StructureLimits {
  const { limits } = OUTPUT_CONTRACT_WIRE_PROFILE;
  return {
    maxBytes: limits.maxBytes,
    maxDepth: limits.maxDepth,
    maxNodes: limits.maxNodes,
    maxCombinatorBranches: limits.maxCombinatorBranches,
    maxAllOfBranches: limits.maxAllOfBranches,
    maxTotalAllOfBranches: limits.maxTotalAllOfBranches,
    maxTotalBranches: limits.maxTotalBranches,
    forbidNestedAllOf: OUTPUT_CONTRACT_WIRE_PROFILE.forbidNestedAllOf,
    profile: INGRESS_DIALECT_PROFILES[dialect],
  };
}

function validateOutputContractStructure(rawSchema: unknown, limits: StructureLimits): string | null {
  if (!isRecord(rawSchema)) return 'outputContract must be a JSON Schema object';
  if (Object.keys(rawSchema).length === 0) return 'outputContract must declare at least one schema keyword';
  let serializedSchema: string;
  try {
    serializedSchema = JSON.stringify(rawSchema);
  } catch {
    return 'outputContract must be valid JSON';
  }
  if (new TextEncoder().encode(serializedSchema).byteLength > limits.maxBytes) {
    return `outputContract must be at most ${limits.maxBytes} bytes`;
  }
  const unsafeError = findUnsafeJsonValue(rawSchema, limits.maxNodes * OUTPUT_CONTRACT_WIRE_PROFILE.limits.maxRawValuesPerNode);
  if (unsafeError !== null) return unsafeError;

  const pendingFrames: SchemaStackFrame[] = [{ schemaNode: rawSchema, depth: 0, insideAllOf: false }];
  let visitedNodes = 0;
  let totalBranches = 0;
  let totalAllOfBranches = 0;
  while (pendingFrames.length > 0) {
    const currentFrame = pendingFrames.pop();
    if (currentFrame === undefined) break;
    visitedNodes += 1;
    if (visitedNodes > limits.maxNodes) return `outputContract exceeds ${limits.maxNodes} schema nodes`;
    const nodeError = validateSchemaNode(currentFrame, pendingFrames, limits);
    if (nodeError !== null) return nodeError;
    if (Array.isArray(currentFrame.schemaNode.allOf)) {
      totalAllOfBranches += currentFrame.schemaNode.allOf.length;
      if (totalAllOfBranches > limits.maxTotalAllOfBranches) return `outputContract exceeds ${limits.maxTotalAllOfBranches} total allOf branches`;
    }
    totalBranches += unionBranchCostOf(currentFrame.schemaNode);
    if (totalBranches > limits.maxTotalBranches) return `outputContract exceeds ${limits.maxTotalBranches} union/enum branches`;
  }
  return null;
}

function compileOutputContract(rawSchema: unknown, dialect: StoredOutputContractDialect = OUTPUT_CONTRACT_DIALECT): { ok: true; compiled: z.ZodType } | { ok: false; error: string } {
  const structureError = validateOutputContractStructure(rawSchema, ingressLimitsFor(dialect));
  if (structureError !== null) return { ok: false, error: structureError };
  try {
    const compiled = z.fromJSONSchema(rawSchema as z.core.JSONSchema.JSONSchema, { defaultTarget: dialect });
    return { ok: true, compiled };
  } catch (compilationError) {
    return { ok: false, error: `outputContract could not be compiled: ${errorMessage(compilationError)}` };
  }
}

export function compileStoredOutputContract(rawSchema: unknown, dialect: StoredOutputContractDialect): { ok: true; compiled: z.ZodType } | { ok: false; error: string } {
  const storedLimits: StructureLimits = {
    maxBytes: 128 * 1024,
    maxDepth: 32,
    maxNodes: 2048,
    maxCombinatorBranches: 128,
    maxAllOfBranches: 32,
    maxTotalAllOfBranches: 64,
    maxTotalBranches: 512,
    forbidNestedAllOf: false,
    profile: STORED_DIALECT_PROFILES[dialect],
  };
  const structureError = validateOutputContractStructure(rawSchema, storedLimits);
  if (structureError !== null) return { ok: false, error: structureError };
  try {
    const compiled = z.fromJSONSchema(rawSchema as z.core.JSONSchema.JSONSchema, { defaultTarget: dialect });
    return { ok: true, compiled };
  } catch (compilationError) {
    return { ok: false, error: `outputContract could not be compiled: ${errorMessage(compilationError)}` };
  }
}

export const OutputContractSchema = z.unknown().superRefine((rawSchema, issueContext) => {
  const compiled = compileOutputContract(rawSchema);
  if (!compiled.ok) issueContext.addIssue({ code: 'custom', message: compiled.error });
}).transform((rawSchema) => rawSchema as Record<string, unknown>);
export type OutputContract = z.infer<typeof OutputContractSchema>;

export const WireOutputContractSchema = z.strictObject({
  target: z.enum(STORED_OUTPUT_CONTRACT_DIALECTS),
  schema: z.unknown(),
}).superRefine((envelope, issueContext) => {
  const compiled = compileOutputContract(envelope.schema, envelope.target);
  if (!compiled.ok) issueContext.addIssue({ code: 'custom', path: ['schema'], message: compiled.error });
}).transform((envelope) => ({
  target: envelope.target,
  schema: envelope.schema as Record<string, unknown>,
}));
export type WireOutputContract = z.infer<typeof WireOutputContractSchema>;
