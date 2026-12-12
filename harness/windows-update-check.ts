import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';
import { makeProgramsReplaceable, removeReplacedPrograms } from '../server/replaceable-programs.ts';

const [programFolder = '', runningProcessId = ''] = process.argv.slice(2);
const programPath = path.join(programFolder, 'glimmervoid.exe');

function installedVersion(): string {
  return execFileSync(programPath, ['--version'], { encoding: 'utf8' }).trim();
}

const versionBefore = installedVersion();
const replacedOnce = await makeProgramsReplaceable(programFolder);
await replacedOnce.restore();
const versionRestored = installedVersion();
await makeProgramsReplaceable(programFolder);
const update = spawnSync(path.join(programFolder, 'glimmervoid-update.exe'), [], { encoding: 'utf8' });
const versionAfter = installedVersion();
await removeReplacedPrograms(programFolder);
process.kill(Number(runningProcessId), 0);

console.log(`${update.stdout}${update.stderr}`);
console.log(`updater exit ${update.status}, version ${versionBefore}, restored ${versionRestored}, updated ${versionAfter}`);
if (update.status !== 0 || versionRestored !== versionBefore || versionAfter === versionBefore) process.exitCode = 1;
