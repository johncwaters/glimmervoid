import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { printEvents } from './print-events.mjs';

const WINDOW_DAYS = 7;
const RELEASES_MAX = 100;

await printEvents(async () => {
  const repository = (process.env.RELEASES_REPO ?? '').trim();
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) throw new Error('Releases of is not an owner/name repository');
  const { CLICOLOR_FORCE: _forcedColor, GH_FORCE_TTY: _forcedTerminal, ...env } = process.env;
  const { stdout } = await promisify(execFile)('gh', ['api', `repos/${repository}/releases?per_page=${RELEASES_MAX}`], { env, maxBuffer: 32 * 1024 * 1024 });
  const releases = JSON.parse(stdout);
  const sinceMs = Date.now() - WINDOW_DAYS * 24 * 60 * 60 * 1000;
  if (releases.length === RELEASES_MAX && Date.parse(releases.at(-1).created_at) > sinceMs) throw new Error(`more than ${RELEASES_MAX} releases in ${WINDOW_DAYS} days, so some would be missed: lower WINDOW_DAYS in releases.mjs`);
  return releases
    .filter((release) => !release.draft && Date.parse(release.published_at) > sinceMs)
    .sort((left, right) => Date.parse(left.published_at) - Date.parse(right.published_at))
    .map((release) => ({
      id: String(release.id),
      title: `${repository} ${release.name || release.tag_name}`.slice(0, 300),
      url: release.html_url,
      text: (release.body ?? '').slice(0, 2000),
    }));
});
