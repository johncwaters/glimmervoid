import '../helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readTracked } from '../helpers/tracked-files.ts';

const SESSION_FILE = 'session/sessions.ts';
const RATCHET_FILE = 'tests/gates/session-file-ratchet.json';
const CONSTRUCTOR_START = /^ {2}constructor\(/;
const CLASS_MEMBER_END = /^ {2}\}\s*$/;
const DRIVER_KIND_BRANCHES = [/driver\.kind\b/g, /this\._pty\b/g, /this\._acpLaunch\b/g];
const INPUT_READY_FALLBACK_REFERENCES = [/_inputReadyFallbackTimer/g, /_inputReadyCondition/g];

interface SessionFileMeasures {
  lines: number;
  driverKindBranchesOutsideConstructor: number;
  inputReadyFallbackReferences: number;
}

const HOW_TO_STAY_UNDER: Record<keyof SessionFileMeasures, string> = {
  lines: 'move code out of the Session class instead of adding to it',
  driverKindBranchesOutsideConstructor:
    'driver.kind, this._pty and this._acpLaunch stay out of Session methods; put driver-specific code behind the driver in session/drivers/',
  inputReadyFallbackReferences: 'the input-ready fallback belongs to the PTY driver in session/drivers/pty-driver.ts',
};

function matchCountOf(sourceText: string, patterns: readonly RegExp[]): number {
  return patterns.reduce((matchCount, pattern) => matchCount + (sourceText.match(pattern) ?? []).length, 0);
}

function linesOutsideConstructorOf(sourceLines: readonly string[]): { outsideLines: string[]; constructorCount: number } {
  const outsideLines: string[] = [];
  let constructorCount = 0;
  let isInsideConstructor = false;
  for (const sourceLine of sourceLines) {
    if (CONSTRUCTOR_START.test(sourceLine)) {
      constructorCount += 1;
      isInsideConstructor = true;
    }
    if (!isInsideConstructor) outsideLines.push(sourceLine);
    if (isInsideConstructor && CLASS_MEMBER_END.test(sourceLine)) isInsideConstructor = false;
  }
  return { outsideLines, constructorCount };
}

function sessionFileMeasuresOf(sourceText: string): { measures: SessionFileMeasures; constructorCount: number } {
  const sourceLines = sourceText.split('\n');
  const { outsideLines, constructorCount } = linesOutsideConstructorOf(sourceLines);
  return {
    measures: {
      lines: sourceLines.length - 1,
      driverKindBranchesOutsideConstructor: matchCountOf(outsideLines.join('\n'), DRIVER_KIND_BRANCHES),
      inputReadyFallbackReferences: matchCountOf(sourceText, INPUT_READY_FALLBACK_REFERENCES),
    },
    constructorCount,
  };
}

function ratchetViolationsIn(measured: SessionFileMeasures, recorded: Partial<SessionFileMeasures>): string[] {
  const violations: string[] = [];
  for (const measureName of Object.keys(HOW_TO_STAY_UNDER) as (keyof SessionFileMeasures)[]) {
    const measuredValue = measured[measureName];
    const recordedValue = recorded[measureName];
    if (recordedValue === undefined) {
      violations.push(`${RATCHET_FILE} records no ${measureName}`);
      continue;
    }
    if (measuredValue > recordedValue) {
      violations.push(`${SESSION_FILE} ${measureName} is ${measuredValue}, ${recordedValue} recorded: ${HOW_TO_STAY_UNDER[measureName]}`);
    }
    if (measuredValue < recordedValue) {
      violations.push(`${SESSION_FILE} ${measureName} dropped from ${recordedValue} to ${measuredValue}: lower it in ${RATCHET_FILE} in the same change`);
    }
  }
  return violations;
}

test('session/sessions.ts stays at its recorded size, driver-kind branches and input-ready fallback references', () => {
  const { measures, constructorCount } = sessionFileMeasuresOf(readTracked(SESSION_FILE));
  assert.equal(constructorCount, 1, `${SESSION_FILE} must hold exactly one constructor at class-member indent, or this gate cannot tell what is outside it`);
  assert.deepEqual(ratchetViolationsIn(measures, JSON.parse(readTracked(RATCHET_FILE))), []);
});

test('session-file-ratchet gate fails on planted growth and on a lowered measure left unrecorded, and does not count the constructor', () => {
  const plantedSource = [
    'class Session {',
    '  constructor(driver) {',
    '    this._pty = driver.kind === "pty" ? driver : null;',
    '    this._acpLaunch = null;',
    '  }',
    '',
    '  start() {',
    '    if (this._pty) this._inputReadyFallbackTimer = null;',
    '    if (this._driver.kind !== "pty") return null;',
    '    return this._acpLaunch;',
    '  }',
    '}',
    '',
  ].join('\n');
  const { measures } = sessionFileMeasuresOf(plantedSource);
  assert.deepEqual(measures, { lines: 12, driverKindBranchesOutsideConstructor: 3, inputReadyFallbackReferences: 1 });
  assert.deepEqual(ratchetViolationsIn(measures, measures), []);

  const grown = ratchetViolationsIn(measures, { lines: 11, driverKindBranchesOutsideConstructor: 2, inputReadyFallbackReferences: 0 });
  assert.equal(grown.length, 3, grown.join('\n'));
  assert.ok(grown.every((violation) => violation.includes('recorded: ')), grown.join('\n'));

  const lowered = ratchetViolationsIn(measures, { lines: 13, driverKindBranchesOutsideConstructor: 4, inputReadyFallbackReferences: 2 });
  assert.equal(lowered.length, 3, lowered.join('\n'));
  assert.ok(lowered.every((violation) => violation.includes(`lower it in ${RATCHET_FILE}`)), lowered.join('\n'));

  assert.equal(ratchetViolationsIn(measures, {}).length, 3);
});
