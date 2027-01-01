import { execFileSync } from '../../../server/child-process-safe.ts';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AGENT_CARDS, DEFAULT_PORT, REPOSITORY_URL, SANE_YOLO_AGENT_LABELS } from './product-facts.ts';

type Evidence = [file: string, excerpt: string, ...related: string[]];
type Claim = [text: string, source: Evidence, ...others: Evidence[]];

interface FeatureTopic {
  id: string;
  title: string;
  features: readonly ReturnType<typeof reviewedFeature>[];
}

function reviewedFeature(name: string, tag: string, ...claims: [Claim, ...Claim[]]) {
  return { name, tag, claims };
}

const gitOptions = {
  cwd: import.meta.dirname,
  env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
};

function publishedFiles(revision: string, paths: Set<string>) {
  const input = Array.from(paths, (file) => `${revision}:${file}\n`).join('');
  const blobs = execFileSync('git', ['cat-file', '--batch=%(objecttype) %(objectsize)'], { ...gitOptions, input, maxBuffer: 32 * 1024 * 1024 });
  if (!Buffer.isBuffer(blobs)) throw new TypeError('Expected binary Git output');
  let offset = 0;
  const files = new Map<string, string[]>();
  for (const file of paths) {
    const newline = blobs.indexOf(10, offset);
    const header = /^blob (\d+)$/.exec(blobs.toString('utf8', offset, newline));
    if (!header) throw new Error(`No published source for ${file} at ${revision}`);
    offset = newline + 1;
    const end = offset + Number(header[1]);
    files.set(file, blobs.toString('utf8', offset, end).split(/\r?\n/));
    offset = end + 1;
  }
  return files;
}

function locate(lines: string[], file: string, excerpt: string) {
  const matches = lines.flatMap((line, index) => line.includes(excerpt) ? [index] : []);
  if (matches.length !== 1) throw new Error(`Expected one match for "${excerpt}" in ${file}, found ${matches.length}`);
  const index = matches[0];
  return { line: lines[index].trim(), number: index + 1 };
}

function evidenceFor(topics: readonly FeatureTopic[]) {
  const paths = new Set<string>();
  const claims = topics.flatMap(({ features }) => features.flatMap((feature) => feature.claims));
  for (const [text, ...sources] of claims) {
    if (!text.trim() || !sources.length) throw new Error('Missing feature claim or source');
    for (const [file, ...anchors] of sources) {
      if (!/^(?:public|session|shared|server|detection|notifications|tests|mcp|cloud|bin|scripts|examples\/packs)\/[\w./-]+\.(?:tsx?|m?js|json)$/.test(file) || file.includes('..') || !anchors.length || anchors.some((anchor) => !anchor.trim())) {
        throw new Error(`Expected product code or a test as evidence: ${file}`);
      }
      paths.add(file);
    }
  }
  const [root, revision] = execFileSync('git', ['rev-parse', '--show-toplevel', 'HEAD'], { ...gitOptions, encoding: 'utf8' }).trimEnd().split(/\r?\n/);
  const published = publishedFiles(revision, paths);
  const local = new Map(Array.from(paths, (file) => [file, readFileSync(join(root, file), 'utf8').split(/\r?\n/)] as const));
  return { published, local, revision };
}

function citeFeature({ name, tag, claims }: ReturnType<typeof reviewedFeature>, evidence: ReturnType<typeof evidenceFor>) {
  const digest = createHash('sha256').update(name);
  let number = 0;
  const facts = claims.map(([text, ...sources]) => {
    digest.update(JSON.stringify(text));
    const links = sources.map(([file, ...excerpts]) => {
      const positions = excerpts.map((excerpt) => {
        const source = locate(evidence.local.get(file) ?? [], file, excerpt);
        const published = locate(evidence.published.get(file) ?? [], file, excerpt);
        if (source.line !== published.line) throw new Error(`Recheck "${name}" against the unpublished change in ${file}`);
        digest.update(JSON.stringify([file, source.line]));
        return published.number;
      });
      const start = Math.min(...positions);
      const end = Math.max(...positions);
      const range = start === end ? `L${start}` : `L${start}-L${end}`;
      return { number: ++number, label: `GitHub, ${file}#${range}`, href: `${REPOSITORY_URL}/blob/${evidence.revision}/${file}#${range}` };
    });
    return { text, sources: links };
  });
  const current = digest.digest('hex').slice(0, 16);
  if (tag !== current) throw new Error(`Recheck "${name}" against the cited code before updating its fact tag from ${tag} to ${current}`);
  return { name, facts };
}

export function citedTopics(topics: readonly FeatureTopic[] = FEATURE_TOPICS) {
  const evidence = evidenceFor(topics);
  return topics.map(({ features, ...topic }) => ({ ...topic, features: features.map((feature) => citeFeature(feature, evidence)) }));
}

const firstClassAgents = new Intl.ListFormat('en-GB').format(
  AGENT_CARDS.filter((agent) => agent.support === 'Full support').map((agent) => agent.label),
);

if (typeof DEFAULT_PORT !== 'number') throw new TypeError('The dashboard port must be a number');

const FEATURE_TOPICS: readonly FeatureTopic[] = [
  { id: 'machines', title: 'Linked machines', features: [
    reviewedFeature('One dashboard for your GV nodes', '83da1abe73a6cded',
      ['Run Claude Code on your laptop and Codex on a linked Linux box. Both sessions appear in the same Focus list.', ['public/machines/machines-core.ts', 'export function joinedRosterRows<HomeRow extends', 'const joinedHomeRows = homeRows.map']]),
    reviewedFeature('Set up a remote host', 'e4a9ea59a1d4942e',
      ['Choose Set up remote host in Settings with Claude Code or Codex installed locally.',
        ['public/settings/SettingsReadout.tsx', 'return <Button variant="secondary" label="Set up'], ['public/dialogs/RemoteSetupDialog.tsx', '<span>Install Claude Code or Codex on this machine first.</span>']],
      ['The setup session helps you link the machine. It uses your SSH keys and asks before running each command on the host.',
        ['public/dialogs/RemoteSetupDialog.tsx', 'The setup session uses your ssh keys'], ['server/remote-setup-wiring.ts', 'session = makeSession(project, config, { agent,'], ['server/remote-setup-wiring.ts', 'Set it up as a linked machine']],
    ),
    reviewedFeature('Choose where to run', '055503b674fceaea',
      ['Pick a machine in Add Session to see its projects, agents and accounts.', ['public/state/session-servers-core.ts', 'const PICKER_REQUESTS = [\'add-session\', \'get-agent-accounts\',']],
      ['Switching machines keeps a matching project but resets the account choice.',
        ['public/add-session/machine-preserve-core.ts', 'export function reconcileTargetAfterMachineScan<Target'], ['public/add-session/machine-preserve-core.ts', 'operatorAccountChoice: null']],
    ),
    reviewedFeature('Move a session', 'd277ec24bcae72d6',
      ['Between turns, open Change model to move a single-repository session to a linked machine.',
        ['server/control/handlers/session-transfer.ts', 'return fail(\'The agent is mid-turn. Move the session once it finishes.\');'], ['public/session-card/card-model.ts', 'moveSession: (targetServer']],
      ['The destination needs a clone of the same GitHub repository.',
        ['server/control/handlers/session-transfer.ts', 'Clone it into a repo root'], ['server/control/handlers/session-transfer.ts', 'Multi-repository workspaces cannot', 'return fail(\'This session is not in a git repository']],
      ['GV can transfer unpushed commits and local edits in a Git bundle up to 1 MB.',
        ['server/git/session-transfer-git.ts', 'return { ok: false, error: \'This session has more'], ['server/core/transfer-handoff-core.ts', 'SESSION_TRANSFER_MAX_BUNDLE_BYTES =']],
      ['The new conversation gets a handoff from recent Trace records when available. GV closes the original after the new session starts.',
        ['server/core/transfer-handoff-core.ts', 'export function buildTransferHandoffPrompt(records:', 'const excerpt = recentTurnsWithinBudget(turns'], ['public/session-card/card-transfer.ts', 'await removeSessionAction']],
    ),
    reviewedFeature('Remote helpers', 'e802df3933fbae33',
      ['Use glimmervoid spawn --machine to run a child session on a linked machine. The project needs a GitHub origin.',
        ['server/core/agent-api-core.ts', 'with --machine <name>'], ['server/agent-api/placement-spawn.ts', 'if (repositoryKey === null) return { ok: false,']]),
    reviewedFeature('Wake and sleep', 'bb6871a39c3fc5a5',
      ['Set a wake command and deadline to wake a machine for work. Add a sleep command and idle timer to let it power down again.',
        ['server/machines/machine-power.ts', 'if (!machine.runs.isCommandRunning() && isReadyToSleep(view,'], ['shared/contracts/machines.ts', 'wakeCommand needs wakeDeadlineSeconds', '.refine((entry) => entry.idleSleepMinutes === null']]),
    reviewedFeature('Connection status and updates', '9e0db8e2ee3c0ebd',
      ['Run glimmervoid machine list to see each host’s connection state and version.', ['server/machines/machine-cli.ts', 'const version = info === null', 'renderTable({ title: entry.name, rows: [[\'Address\',']],
      ['Compatible hosts can update over the paired link. Automatic restarts wait for sessions whose terminals cannot stay running.',
        ['server/machines/machine-update-sync.ts', 'if (outcome === \'waiting-for-idle\') return { kind:'], ['server/idle-restart-wiring.ts', 'const verdict = canRestartKeepingAllSessions(options.restartSafetySessions(),']],
    ),
    reviewedFeature('Manual linking', '49733d9ee4853322',
      ['Pair an existing host with glimmervoid machine add using its address and pairing link.', ['server/core/cli-spec-core.ts', 'Link a machine by its remote address']],
      ['Run glimmervoid doctor --remote to check the remote setup.', ['server/core/cli-spec-core.ts', 'doctor: { name: \'doctor\', summary: \'Check the install,']],
    ),
  ] },
  { id: 'sessions', title: 'Agents and sessions', features: [
    reviewedFeature('Your coding agents', '5860763530489f7d',
      [`Run ${firstClassAgents} from the same dashboard.`, ['session/adapters/index.ts', 'adapter: claudeCode', '{ adapter: codex, tier: "first-class" },', '{ adapter: antigravity, tier: "first-class" },']],
      ['GV remembers the last agent you used for each project path.', ['server/core/start-picks-request-core.ts', 'const agentId = requestedAgentOf(request) ?? knownRememberedAgent(picks,']],
    ),
    reviewedFeature('OpenRouter through pi', '5b656d25f9cb4547',
      ['Choose pi in Add Session and sign in to OpenRouter. On a linked machine, use /login inside pi.', ['public/add-session/sign-in-slot-core.ts', 'const SIGN_IN_ON_MACHINE_TEXT', 'body: \'pi runs models on your OpenRouter account.']],
      ['Turn off the session sandbox to use pi.', ['session/adapters/pi.ts', 'const SANDBOX_REFUSAL = "the session sandbox hides']],
    ),
    reviewedFeature('Projects and workspaces', 'd00677d006322294',
      ['Pick a project from your repository roots or clone one from GitHub on your home machine.',
        ['public/add-session/add-session-picker-core.ts', 'return state.isHomeMachine ? { ...state, githubRepos: repos } : state;'], ['public/add-session/add-session-picker-core.ts', 'return { state: { ...state, scanCount: scanNumber,']],
      ['You can work across several repositories in a workspace. Only single-repository sessions can move between machines.', ['server/control/handlers/session-transfer.ts', 'if (project.repos && project.repos.length > 0) return']],
    ),
    reviewedFeature('Quick sessions', '7d9a45e70c31b510',
      ['Press Alt+Shift+0 or Cmd+Option+0 on Mac to start a fresh conversation with the focused session’s project and agent.',
        ['public/shortcuts-core.ts', '{ action: \'quick-session\', keyCaptions: [\'0\'], label:'], ['server/session/core/quick-session-core.ts', 'agent: live.agentId', 'path: project.repos?.[0] ?? project.path', 'agent: project.agent', 'export function planQuickSession({ live, project,']]),
    reviewedFeature('Change model or account', 'e043203ea65afaf0',
      ['Use Change model between turns on agents with a model picker.',
        ['server/control/handlers/session-handlers.ts', 'if (!BETWEEN_TURN_STATES.includes(session.state)'], ['public/session-card/card-model.ts', 'return ui !== undefined && ui.card.dataset.ephemeral']],
      ['For Claude Code or Codex on your home machine, choose another account from the session menu to resume under that account.',
        ['public/session-card/card-account.ts', 'if (!ui.agent || ui.server !== HOME_SERVER || ui.card.dataset.ephemeral'], ['server/control/handlers/session-handlers.ts', 'if (KILLABLE_STATES.includes(session.state)) session.forceRestart();']],
    ),
    reviewedFeature('Live terminals', 'f41850ce041324cd',
      ['Work in the agent’s terminal and open a shell beside it to check the result yourself.', ['public/focus-view/pane-layout-core.ts', 'children: [{ kind: \'split\', direction: \'row\', children:']]),
    reviewedFeature('Local and remote shells', '0caaa3ebd06f69de',
      ['Choose New terminal in Focus to open a shell. You can pick a linked host, including one configured to wake on demand.',
        ['public/boot/core/rail-shell-core.ts', 'disabled: !isConnected && !machine.canWake,'], ['public/boot/core/rail-shell-core.ts', 'const DEFAULT_BUTTON_LABEL = \'New terminal\';']]),
    reviewedFeature('File uploads', '712f3208786be9c5',
      ['On a phone, attach a screenshot or log from the key strip above the keyboard.', ['public/phone/mobile-key-strip.ts', 'await uploadFileToSession']],
      ['Each file can be up to 200 MB.', ['shared/contracts/session.ts', 'export const SHOWN_FILE_CAP_BYTES = 200 * 1024 * 1024;']],
    ),
    reviewedFeature('Snooze a session', '1e2cbbd2a2cb002d',
      ['Stop a session and keep its saved conversation for later. If the agent is mid-turn, GV asks before interrupting it.', ['public/session-card/session-menu.ts', 'message: \'This agent is mid-turn. Snoozing stops']]),
    reviewedFeature('Terminal link previews', 'b3c507a86338505b',
      ['Hover over a terminal link to check the page title and icon. You can turn previews off in Settings.',
        ['shared/settings/machine-sections.ts', 'id: \'link-previews\', path: \'linkPreviews\', title: \'Link page previews\','], ['server/core/link-preview-core.ts', 'function extractTitleAndIconHref(htmlHead: string,']]),
    reviewedFeature('Restarts and auto-resume', 'cabbdd686a4eef5d',
      ['The terminal keeper lets agents keep running through a server restart.', ['tests/terminal-keeper.test.ts', 'terminals outlive a killed server']],
      ['Auto-resume can restore supported conversations on startup. It skips sessions idle for more than 24 hours.', ['session/core/auto-resume.ts', 'const AUTO_RESUME_IDLE_CUTOFF_MS = 24 * 60 * 60 * 1000;']],
    ),
  ] },
  { id: 'focus', title: 'Focus and attention', features: [
    reviewedFeature('Focus layout', '761a04be1f22c3ee',
      ['Reorder sessions within a project in the sidebar.', ['public/focus-view/focus-view.ts', 'if (drop.kind === \'reorder\' && droppedId) saveSessionOrder(sessionOrderAfterDrop(railRowsInRailOrder(),']],
      ['Keep Display, a shell or a board beside the terminal. Open Changes in its own tab.', ['shared/contracts/focus-layout.ts', 'export const Pane = z.enum([\'terminal\', \'board\', \'display\', \'shell\']);']],
    ),
    reviewedFeature('Session status', '36e19c656be7230a',
      ['GV uses agent hooks and terminal titles to tell you which sessions are running, waiting for a reply or finished.', ['detection/osc-title-source.ts', 'const OSC_START = \'\\x1b]0;\';'], ['detection/hook-source.ts', '  register(glimmervoidId']]),
    reviewedFeature('Next session with Alt+J', '12dae4880e66a270',
      ['Press Alt+J or Cmd+J on Mac to jump to the next session that needs you. You can change the key.', ['public/shortcuts-core.ts', 'DEFAULT_NEXT_ATTENTION_KEY_CODE =', 'return { action: \'next-attention\', keyCaptions:']]),
    reviewedFeature('Keyboard navigation', 'a08ffa30e079a946',
      ['On Windows and Linux, press Alt+1 through Alt+9 outside the terminal to jump to a session. On Mac use Cmd+Option+1 through Cmd+Option+9.',
        ['public/shortcuts-core.ts', '{ action: \'session-nth\', keyCaptions: [\'1..9\'],'], ['public/shortcuts-core.ts', 'return focus.isTerminalFocused && platform !== \'mac\'']],
      ['Move through the list with Alt+Up or Alt+Down. On Mac use Cmd with the arrows.', ['public/shortcuts-core.ts', 'Previous / next session in the rail']],
    ),
    reviewedFeature('View shortcuts', '04a803c3a8ab3a91',
      ['Move between tabs with Alt+PageUp and Alt+PageDown on Windows and Linux or Cmd+Left and Cmd+Right on Mac.', ['public/shortcuts-core.ts', '{ action: \'view-step\', keyCaptions: [LEFT, RIGHT],', 'keyCaptions: [\'PgUp\'']],
      ['Inside Changes, J and K move between files.', ['public/review/review-reader-core.ts', 'if (key === \'j\') return 1;', 'if (key === \'k\') return -1;']],
    ),
    reviewedFeature('Plan approval', '44203dbbb147f2be',
      ['Turn on Approve plans on the dashboard to review a Claude Code or Codex plan from the session card.',
        ['shared/settings/machine-sections.ts', 'id: \'plan-gate-enabled\', path: \'planGate.enabled\','], ['session/core/plan-gate-core.ts', 'if (agentId !== \'codex\') return null;'], ['tests/plan-gate.test.ts', 'a held Claude plan']]),
    reviewedFeature('Stuck sessions', 'eb7ce6e4696789c8',
      ['For regular sessions with their own worktree, set how many turns without progress should flag or stop the session.', ['server/session/loop-guard-wiring.ts', 'if (limits.maxTurnsWithoutProgress === null || !session.hasOwnWorktree)']]),
    reviewedFeature('Camera gestures', '41524f38fa1509e1',
      ['Choose a camera in Settings and raise an open palm to wake the gesture controls.',
        ['shared/settings/browser-sections.ts', 'id: \'camera-gestures\', path: \'pref:cameraGesturesEnabled\','], ['public/gestures/gesture-core.ts', 'palm: { holdMs: PALM_START_MS, phase: \'engaged\', effects: [] },']]),
    reviewedFeature('Gesture replies', '89409ee3fcb21971',
      ['With gesture controls active, wave right and back to approve or left and back to deny.', ['public/gestures/gesture-core.ts', 'return { state: next, effects: [{ kind: \'answer-prompt\',']],
      ['When no prompt is waiting, hold up an open palm and close it into a fist to start dictation.', ['public/gestures/gesture-core.ts', 'fist: { holdMs'], ['public/gestures/gesture-core.ts', 'const canDictate = (isStarting || state.phase ===']],
    ),
    reviewedFeature('Pinned views', '3f5bfe32f46f792d',
      ['Pin up to two next to Focus on a computer and one beside Session on your phone.', ['shared/settings-ranges.ts', 'const VIEW_KEYS_MAX =', 'export const PHONE_VIEW_KEYS_MAX = 1;']]),
  ] },
  { id: 'display', title: 'Display', features: [
    reviewedFeature('Answers beside the terminal', 'a67710e67f32efc5',
      ['Ask an agent to show its work in Display. Inspect the answer beside the terminal without losing your place in the prompt.', ['server/session/session-displays.ts', 'in the Display pane beside this session in Focus']]),
    reviewedFeature('Questions and replies', '5b6d34e9ce17c5e3',
      ['Pick an option to answer an agent’s question. If the agent allows notes, you can add your own words to the reply.',
        ['public/focus-view/DisplayChoices.tsx', 'isSubmitDisabled={selected().length === 0 || isSending()}'], ['shared/contracts/session-displays.ts', 'Allow an optional free-text note']],
      ['When a view has several questions, Display shows one at a time and advances as you reply.', ['public/focus-view/display-pane-core.ts', 'export function questionQueueOf(elements: ElementsById,', 'shownId: openIds[0]']],
    ),
    reviewedFeature('Forms and approvals', '365aefff021cdbdf',
      ['Fill in a form, tick through a checklist or read the consequences before confirming an action.',
        ['public/focus-view/DisplayComponents.tsx', '{(consequences) => <ul class="display-confirm-consequences"><For'], ['public/focus-view/DisplayComponents.tsx', '{ sessionId, elementId: props.elementId, submission: { kind: \'form\','], ['public/focus-view/DisplayComponents.tsx', '<Checkbox label={<span class="display-checklist-label"']]),
    reviewedFeature('Live previews', '9c13bc82eaf50bb0',
      ['Open a local app or HTML file in Display. The preview follows edits to the file and its scripts or styles.', ['server/session/session-displays.ts', 'is followed: saving it'], ['server/session/session-displays.ts', 'async function storedPortPageOf(']],
      ['Use Pick element to point the agent at the part of the page you want changed.', ['public/focus-view/DisplayElementPickerBar.tsx', 'label="Pick element"']],
    ),
    reviewedFeature('Side-by-side comparisons', '06acd9fa04f89067',
      ['Compare screenshots side by side or put alternatives in separate tabs.', ['shared/contracts/session-displays.ts', 'z.strictObject({ type: z.literal(\'tabs\'), labels:', 'type: z.literal(\'compare\')']],
      ['A gallery shows several images together with their captions.', ['public/focus-view/DisplayPictures.tsx', 'export function GalleryView(props: { pictures: readonly', '<figcaption class=']],
    ),
    reviewedFeature('Code, trees and diagrams', '410dabaa848307cc',
      ['Read a code excerpt with notes on specific lines.', ['shared/contracts/session-displays.ts', 'marks: z.array(z.strictObject({ line: z.number().int().min(1),']],
      ['Explore a file tree, follow a flow diagram or inspect a timeline.', ['shared/contracts/session-displays.ts', 'type: z.literal(\'tree\'),', 'type: z.literal(\'timeline\'),', 'type: z.literal(\'flow\')']],
    ),
    reviewedFeature('Charts and tables', 'fedfeeca22c04895',
      ['Ask for a number, a bar chart or a line chart.', ['shared/contracts/session-displays.ts', 'type: z.literal(\'metric\')', 'z.strictObject({ type: z.literal(\'bar-chart\'), title:', 'type: z.literal(\'line-chart\')']],
      ['In a table, open a cell with extra detail to read the full text under its row.', ['public/focus-view/DisplayTable.tsx', '{(detail) => <tr class="display-table-detail" id={detailId()}><td']],
    ),
    reviewedFeature('Long reports', '7bc391656fd1ba21',
      ['Scan the summary, answer outstanding questions and check each item’s status. Supporting details stay folded until you need them.', ['public/focus-view/DisplayElements.tsx', '<Disclosure class="display-section display-detail"']]),
    reviewedFeature('View history', '4f6262c15430c781',
      ['Use the arrows in Display to revisit previous answers.', ['public/focus-view/DisplayElementPickerBar.tsx', '<Button variant="icon" size="small" label="Older']]),
    reviewedFeature('Text editing', '175569af0c3c2af4',
      ['Ask the agent to open a draft for editing. Change the text directly in the dashboard.',
        ['public/focus-view/DisplayPane.tsx', '<Button variant="secondary" size="small" label="Edit"'], ['mcp/core/tools.ts', 'edit: { verb: \'edit\', required: [\'path\'], accepts:']]),
  ] },
  { id: 'worktrees', title: 'Git and Changes', features: [
    reviewedFeature('Separate worktrees', '8058b38fa71b8fcc',
      ['Start two sessions in the same Git project. Separate worktrees and branches let one agent run tests while the other edits the same files.', ['server/git/git-workspace.ts', 'function sessionWorktreeLocation(projectPath: string,']]),
    reviewedFeature('Extra checkouts', 'c0e17c830e8c565c',
      ['An agent can use glimmervoid checkout to bring another project into the session. GV removes the extra worktree when the session closes.',
        ['server/core/agent-api-core.ts', 'summary: \'Make a worktree of a configured project,'], ['tests/backend-hook-route.test.ts', 'additionalContext: \'Glimmervoid owns checkouts for']]),
    reviewedFeature('Blobless clones', '263146008ede20fe',
      ['GV fetches file contents as needed. Select Full history when cloning or use glimmervoid checkout with --full to fill in a partial clone.',
        ['public/onboarding/RepoRootsAdder.tsx', 'hint="Off: fast blobless clone; agents can run checkout --full later"']]),
    reviewedFeature('Worktree setup', 'f901a5403cb5d8cb',
      ['Choose local paths to copy or link into new worktrees so each checkout has what it needs to run.', ['shared/settings/file-only-settings.ts', 'description: \'Local paths copied or linked during']]),
    reviewedFeature('Live diffs and comments', '6c4bb110ddc21cfa',
      ['Open Changes while the agent works. Read its patch and leave comments on the lines in question.', ['public/review/ReviewCommentThread.tsx', 'export function ReviewCommentThread(']],
      ['An agent can list, reply to and resolve open threads with glimmervoid comments.', ['server/core/agent-api-core.ts', 'usage: \'comments list']],
    ),
    reviewedFeature('Second opinions', 'cf664363a780cf48',
      ['Ask for a second opinion in Changes. Read findings by severity with the file and line for each one.',
        ['shared/contracts/session-review.ts', 'const FINDING_SEVERITIES = [\'CRITICAL\', \'HIGH\', \'MEDIUM\', \'LOW\'] as const;', 'export const ReviewFinding = z.object({']]),
    reviewedFeature('Verification checks', '6f242871903e468f',
      ['Set checks per repository and add session checks with glimmervoid done. Run glimmervoid check to see the results of both.', ['server/core/agent-api-core.ts', 'verification checks and your done line commands']],
      ['Checks can also gate a merge.', ['server/verification/verification-wiring.ts', 'session.worktreeLifecycle.setMergeGate((tree) => gateMerge(session, tree));']],
    ),
    reviewedFeature('Merge and conflict handling', 'a4681c995ae64d91',
      ['Merge a session’s work back into the base branch. If a conflict needs a manual merge, look for Parked in Changes.', ['public/review/review-copy-core.ts', 'if (status === \'parked\') return { text: \'Parked: merge conflict\' };']]),
    reviewedFeature('Commit provenance', '1f4cbb075957e81d',
      ['Ask glimmervoid why about a line or commit to find the session, agent, task and prompt behind it.', ['server/core/agent-api-core.ts', 'prompt that made the commit owning a line']],
      ['When you share provenance on merge, the Git notes include the agent and a hashed session ID. Your task and prompt stay local.', ['shared/settings/file-only-settings.ts', 'description: \'After Merge pushes the base branch,']],
    ),
    reviewedFeature('Branch cleanup', 'fb3342b3b96519c3',
      ['Use a dry run to see which remote branches qualify for cleanup before deleting them.', ['shared/settings/file-only-settings.ts', 'description: \'Report planned cleanup without deleting remote branches.\',']]),
  ] },
  { id: 'reviews', title: 'GitHub and reviews', features: [
    reviewedFeature('My pull requests', 'c039bf42288d6a15',
      ['Ask your agent to run glimmervoid prs to list your open pull requests with their checks, reviews and merge state.', ['server/core/agent-api-core.ts', 'usage: \'prs\'']],
      ['Open Pull requests from a session’s menu to link one.', ['public/session-card/session-menu-core.ts', '[!facts.isShell, { label: \'Pull requests\', action:']],
    ),
    reviewedFeature('Link a pull request', 'df449cef34bfa1c2',
      ['An agent can attach a pull request to its session with glimmervoid link-pr.', ['server/core/agent-api-core.ts', 'usage: \'link-pr <pr>\',']]),
    reviewedFeature('Keep mergeable', 'c8640b5a28f2f238',
      ['For pull requests with Keep mergeable enabled, GV can send an agent to resolve conflicts and repair failing checks.', ['server/github/core/my-prs-core.ts', 'and fix failing checks at their root cause.']]),
    reviewedFeature('Merge when ready', 'd25ae82c2177786b',
      ['GV keeps a queue of pull requests marked for automatic merge and waits for merge requirements to pass.', ['tests/control-my-pr-merge.test.ts', 'test(\'merge when ready control reaches the real']]),
    reviewedFeature('Pull request flows', '2c7d45f278733ba5',
      ['Approve commands before they run. They can report findings on a revision, act on review items or work on the whole pull request.',
        ['server/github/core/pr-flows-core.ts', 'type PrFlowCommands = { sources: PrFlowSourceCommand[];'], ['server/github/pr-flows-wiring.ts', 'if (!action) return { ok: false, error: \'That action is not in prFlows.prActions'], ['server/github/pr-flows-wiring.ts', 'return setup.commands.actions.filter']]),
    reviewedFeature('Workflow rules', '2ed73244c03556c4',
      ['Match a pull request event to a rule. Send a notification, add a label, comment, start a session or pass the event to an existing one.',
        ['shared/contracts/workflows.ts', 'const WORKFLOW_TRIGGERS = Object.freeze([\'opened\',', 'const WORKFLOW_ACTION_TYPES = Object.freeze([\'notify\',']]),
  ] },
  { id: 'teamwork', title: 'Agent teamwork', features: [
    reviewedFeature('Glimmervoid MCP and CLI', '4264f292f11487af',
      ['Agents can manage sessions through MCP or the glimmervoid command. They can show results in Display, ask for input and check which machines are available.',
        ['mcp/core/tools.ts', 'description: "Spawn, message and manage Glimmervoid'], ['mcp/core/tools.ts', 'const GROUPED_TOOLS: readonly GroupedTool[] = Object.freeze([SESSION_TOOL,']]),
    reviewedFeature('Child sessions', '2495e75c6bae6760',
      ['Give a helper its own task and agent. It inherits the parent’s project and can work in parallel.', ['shared/contracts/agent-spawn.ts', 'export const AgentSpawnRequest = z.object({'], ['server/agent-api/agent-spawn.ts', 'path: parent.path']]),
    reviewedFeature('Messages and held questions', '6b7508d35df8eadb',
      ['Parents and children can exchange messages while they work.', ['server/core/agent-api-core.ts', 'summary: \'Message a session this one spawned; a']],
      ['A parent can answer a child’s question or pass it up to you for a decision.', ['server/core/agent-api-core.ts', 'held question']],
    ),
    reviewedFeature('Original instructions', 'c4a76a5e69d0ec2f',
      ['A child can read your original prompts in order with glimmervoid steering.', ['server/core/operator-steering-core.ts', 'summary: "Read the root session\'s verbatim operator']]),
    reviewedFeature('Shared project memory', '1a625aa439480c5c',
      ['Let an agent save a project decision under a key so later sessions can find it. Agents can list, read, update and forget entries.', ['server/memory-store.ts', 'function createMemoryStore({ filePath, logger }:']]),
    reviewedFeature('File claims', '2e4f951df7e088ac',
      ['An agent can mark a file it plans to edit. Other sessions on the project see the claim and can still edit the file.', ['server/file-claims.ts', 'return { ok: true, reply: { ok: true, claimed: relativePath, note:']]),
    reviewedFeature('Scheduled wake-ups', '495f23511efd4778',
      ['Tell a session to check back at a specific time, up to 365 days ahead. It can schedule its own return or wake a local child.',
        ['server/core/wake-core.ts', 'maxHorizonMs: 365 * MS_PER_DAY,'], ['server/core/agent-api-core.ts', 'summary: "Have Glimmervoid wake this session (or']]),
    reviewedFeature('Session rules and reactions', 'd792eec0f784d16e',
      ['Give new sessions shared instructions.', ['shared/settings/file-only-settings.ts', 'Rules for every session']],
      ['Set a reaction to leave a note or wake an agent when a session finishes, fails, needs attention or lands commits.', ['shared/settings/file-only-settings.ts', 'description: \'Up to 20 reactions, each {id, on,']],
    ),
    reviewedFeature('Director', '7d1d886da3128696',
      ['Choose which stopped sessions Director should check for unfinished work. Learning mode asks before sending follow-ups while it calibrates. Autonomous mode can send them within the limits you set.',
        ['shared/settings/machine-sections.ts', 'description: \'Learning asks before sending until', 'id: \'director-scope\', path: \'director.scope\', title:']]),
  ] },
  { id: 'phone', title: 'Phone and alerts', features: [
    reviewedFeature('Pair a device', 'b810da85824ad568',
      ['Open a single-use link from glimmervoid pair on your phone. The link expires in ten minutes and gives the device full control of the host through GV.',
        ['server/core/pairing-token.ts', 'const DEFAULT_TOKEN_TTL_MS = 10 * 60 * 1000;'], ['server/pair-cli.ts', 'Anyone who opens it gets full control'], ['server/remote-auth.ts', 'sendRefusal(response, \'pairing-link-invalid\', \'html\',']]),
    reviewedFeature('Manage paired devices', '99d4d94e06802b5b',
      ['Use glimmervoid pair --list to see paired devices and --revoke to remove one.', ['server/core/cli-spec-core.ts', '{ name: \'list\', type: \'boolean\', summary: \'List paired devices\' },', 'Revoke a paired device']],
      ['Pairings expire after 30 days without a recorded connection.', ['server/core/pairing-token.ts', 'const DEVICE_IDLE_LIMIT_MS = 30 * 24 * 60 * 60 * 1000;']],
    ),
    reviewedFeature('Phone Board', '2c7046592a64a3d2',
      ['Start with the sessions waiting for you. Tap one to answer a prompt.', ['public/phone/board-screen.ts', 'const attentionLine = orderAttentionLine']],
      ['The phone’s key strip puts Esc, Enter and the arrow keys within reach.', ['public/mobile-keys.ts', 'export const STRIP_SLOTS: readonly string[] = Object.freeze([\'esc\',']],
    ),
    reviewedFeature('Browser and phone notifications', '39132aabd64b7af9',
      ['Get alerts on your phone when sessions need attention, even if the dashboard is closed.', ['tests/phone-alerts.test.ts', 'an alert raised before a restart']],
      ['Alerts from linked machines include the machine name.', ['server/machines/core/machine-alert-core.ts', 'function alertedNameOf(machineName: string, sessionName: string): string {']],
    ),
    reviewedFeature('Telegram replies', 'fb9516d260603ffa',
      ['Connect a Telegram bot for session alerts. Enable replies in your private chat to answer a session by replying to its alert.',
        ['server/core/telegram-inbound-core.ts', 'if (allowedChatId.length === 0 || !isRecord(message.chat)'], ['shared/settings/machine-sections.ts', 'id: \'telegram-accept-replies\', path: \'telegram.acceptReplies\',']]),
    reviewedFeature('Slack alerts', '924f24d8df71d5fa',
      ['Connect an incoming webhook to send session alerts to a Slack channel.', ['shared/contracts/browser-config.ts', 'export const SLACK_WEBHOOK_URL_PREFIX = \'https://hooks.slack.com/\';']]),
    reviewedFeature('Custom sounds', '97a40fbe1305d37c',
      ['Use your own audio files for session alerts. Put the files in ~/.glimmervoid/sounds/ to make them available.',
        ['server/core/custom-sounds-core.ts', 'const CUSTOM_SOUNDS_DIRNAME = \'sounds\';'], ['shared/settings/browser-sections.ts', 'description: \'Played when a session needs you, fails']]),
    reviewedFeature('Voice dictation', 'bd37a139fd3171f5',
      ['Dictate a prompt in a supported browser or run Whisper on your own machine. For local dictation on Mac, install whisper-cpp with Homebrew.',
        ['shared/settings/machine-sections.ts', 'id: \'dictation-whisper-model\', path: \'dictationWhisperModel\','], ['public/gestures/dictation.ts', 'const Recognition = globalThis.SpeechRecognition'], ['public/settings/settings-view-core.ts', '\'no-prebuilt-engine\': \'No ready-made engine exists']]),
    reviewedFeature('ESP32 watch bridge', 'cc6dc36f8c3e60a6',
      ['Enable watchBridge to see local and linked sessions on a compatible watch.', ['tests/watch-bridge-wiring.test.ts', 'watch bridge wiring answers local']],
      ['Stream a spoken reply to the host for Whisper transcription and delivery to the session.',
        ['server/watch/watch-bridge.ts', '? createWatchVoiceHandler({ transcribe: deps.transcribe,'], ['tests/watch-voice.test.ts', 'transcribes PCM and delivers reply']],
    ),
  ] },
  { id: 'permissions', title: 'Permissions and Vault', features: [
    reviewedFeature('Sane YOLO', '866e93d37a0fe9e2',
      [`For ${SANE_YOLO_AGENT_LABELS}, Sane YOLO can block risky commands while letting routine commands run. Use a sandbox when you need isolation.`, ['shared/settings/machine-sections.ts', 'description: \'Block catastrophic commands and credential']]),
    reviewedFeature('Unreadable paths', 'b4395c1832d09ea0',
      ['Add files or folders to the list of paths Sane YOLO guards against reads in new sessions.', ['shared/settings/machine-sections.ts', 'description: \'Extra files and folders agents may']]),
    reviewedFeature('Session sandbox', '1e582803d13100e9',
      ['Enable the optional session sandbox on Linux or macOS.', ['server/sandbox/sandbox-wiring.ts', 'const SANDBOXED_PLATFORMS: readonly NodeJS.Platform[]']],
      ['Allow extra network hosts when a task needs a service outside the default list.', ['shared/settings/machine-sections.ts', 'Extra hosts a sandboxed session']],
    ),
    reviewedFeature('Vault requests', '87ac0ea2486a3fa0',
      ['Review the names the agent requests and its reason for asking. Decide which secrets the session can use.', ['mcp/core/tools.ts', 'reason: AgentNeedRequest.shape.reason.describe(\'Why'], ['public/session-card/SecretRequest.tsx', 'label="Deny"']]),
    reviewedFeature('Local vault or 1Password', '306f22dd5925aec8',
      ['Keep encrypted values on the host or choose a 1Password vault as the source.', ['shared/settings/machine-sections.ts', 'description: \'Where agents read the secrets you', 'control: \'select\', options: [{ value: \'1password\',']]),
    reviewedFeature('Scoped commands', 'd12f480a50beff71',
      ['Use glimmervoid secrets run --only to give a command only the approved names it needs. Keep their values out of the prompt.', ['server/secrets/core/secrets-command-core.ts', 'usage: \'secrets run --only NAME,... [--binary] -- <command>\',']]),
  ] },
  { id: 'boards', title: 'Whiteboard and files', features: [
    reviewedFeature('Shared whiteboard', '49596225d99833de',
      ['Open Board and connect several sessions to the same canvas.', ['public/boot/view-registry.ts', '{ view: \'boards\', label: \'Board\', iconPath: BOARDS_ICON_PATH,'], ['server/core/agent-api-core.ts', 'delete a shared whiteboard']]),
    reviewedFeature('Diagram annotations', 'a79cc298207cd0a0',
      ['Move boxes, draw on the board and leave sticky notes for the agent.', ['public/whiteboard/board-edit.ts', 'type BoardTool = \'select\' | \'hand\' | \'note\' | \'pen\' | \'eraser\';']]),
    reviewedFeature('Documents and media', '1fd510a608141438',
      ['Keep a draft and its reference images on the board. Open a document or inspect an image, video or slide deck in context.',
        ['server/whiteboard/whiteboard-assets.ts', 'const ORIGINAL_FILENAME_RE = /^([0-9a-f]{64})(\\.png|\\.jpg|\\.gif|\\.webp|\\.svg|\\.mp4|\\.webm|\\.html|\\.md|\\.fountain|\\.csv|\\.tsv|\\.xlsx|\\.pptx)$/;']]),
    reviewedFeature('Spreadsheets', '2ca628d36c69b1c0',
      ['Edit a CSV or TSV grid on the board. An Excel workbook opens read-only.',
        ['public/whiteboard/sheet-editor-core.ts', 'const WORKBOOK_READ_ONLY_TEXT = \'An XLSX workbook is read-only on a board.\';'], ['public/whiteboard/SheetEditor.tsx', 'const grid = await createSheetGrid(parsed, readOnlyText !== null, panel);']]),
  ] },
  { id: 'packs', title: 'Packs and automation', features: [
    reviewedFeature('Agent hooks', '51aa5b5fbe733e19',
      ['Configure command or HTTP hooks in Settings. Some events, including SessionStart, only accept commands.',
        ['session/core/user-hooks-core.ts', 'if (type === \'http\' && catalogEntry.http === false) return fail(`'], ['session/core/user-hooks-core.ts', '{ name: \'SessionStart\', matcher: \'startup, resume,']]),
    reviewedFeature('Build a pack', '002ff889282f8413',
      ['Ask an agent to build a pack, check it with glimmervoid packs check and preview a panel with glimmervoid packs preview.', ['server/packs/packs-cli.ts', 'subcommand === \'check\'', 'return runPreview(packDir, typeof parsed.values.port']]),
    reviewedFeature('Panels and themes', '9108e8e240d034fe',
      ['Change the dashboard theme or add a panel as a tab. Pack panels run in a sandboxed frame.', ['public/packs/pack-views.ts', 'return createSandboxedFrame({ source: { kind: \'url\','], ['shared/contracts/pack.ts', 'Themes and panels this pack adds']]),
    reviewedFeature('Launchers and schedules', '5334d0c2e4a5dde8',
      ['A pack can launch sessions on a schedule or when a job reports a new event.', ['shared/contracts/pack.ts', 'if (launcher.startsOnJob !== undefined && (launcher.schedule']]),
    reviewedFeature('Agent extensions', '95a02624dea88955',
      ['A pack can supply skills or add another terminal agent to the session picker.', ['shared/contracts/pack.ts', 'Context and skills every session', 'agentClis: PackAgentClis.optional().describe(\'Agent']]),
    reviewedFeature('Session Board', '9c94508bdf97e45f',
      ['The Session Board example pack groups sessions into Needs you, Working, Ready and Idle. Select a card to focus the session.', ['examples/packs/session-board/pack.json', '"description": "A status Kanban board: sessions']]),
    reviewedFeature('Score Studio', '3f9cab795095d678',
      ['Open the Score Studio example pack in Display to edit MIDI notes, hear chords and loop video beside sheet music.',
        ['examples/packs/score-studio/pack.json', '"description": "Play video alongside an editable'], ['examples/packs/score-studio/skills/open-score/components/studio.mjs', 'this.player.setLoop(!this.player.loop);']]),
    reviewedFeature('PostHog Radar', '52100acdde9d2c15',
      ['Set up Telegram before enabling PostHog Radar to monitor errors and start investigations.', ['server/radar/radar-wiring.ts', 'return { start: false, reason: \'posthog.enabled but telegram']],
      ['An automatic fix stays on a local branch until you approve a pull request.', ['shared/settings/lanes-sections.ts', 'Let an agent fix an issue on a local branch']],
    ),
  ] },
  { id: 'usage', title: 'Usage and diagnostics', features: [
    reviewedFeature('Trace', '1d7234533c980b62',
      ['Set debugMode to true in config.json to open Trace from More. Follow a session’s prompts, tool calls and results in order.',
        ['public/boot/view-registry.ts', '{ view: \'trace\', label: \'Trace\', iconPath: TRACE_ICON_PATH,'], ['shared/contracts/trace.ts', 'kind: z.literal(\'tool_call\'),']]),
    reviewedFeature('Tokens and estimated cost', '9b0918b229a7998f',
      ['Usage estimates session costs from local Claude Code, Codex, Antigravity CLI and pi transcripts.',
        ['server/usage/usage-wiring.ts', 'const USAGE_VENDORS = Object.freeze({ codex: true,'], ['server/usage/usage-wiring.ts', 'if (!agentId || agentId === \'claude-code\') return \'claude\';']],
      ['You can add extra Claude project folders to the scan.', ['server/usage/core/usage-scan-core.ts', 'claudeRoots: projectDirCandidates(env, extraProjectsDirs, homeDir),']],
      ['Choose how long to keep transcript details.', ['shared/settings/file-only-settings.ts', 'Retain transcript detail']],
    ),
    reviewedFeature('Account limits', '098e2dcbbf26f8c1',
      ['Compare plan limits across accounts and check when a limit resets before starting another agent.', ['shared/plan-limits-core.ts', 'const resetsAtMs = typeof window.resetsAtMs ===', 'export function poolsOfReading(reading: PlanLimitReadingLike']]),
    reviewedFeature('Daily and monthly budgets', '0f62d407022945cb',
      ['Set daily and monthly budgets. At the limit, GV can snooze live sessions and hold new starts and wakes until the budget resets.',
        ['shared/settings/machine-sections.ts', 'id: \'usage-daily-budget\', path: \'usage.budget.dailyUsd\',', 'usage-monthly-budget', 'description: \'At 100% of a budget, snooze live sessions']]),
    reviewedFeature('Resource limits', 'ae52e7949520cb03',
      ['Reserve disk space for new worktrees.', ['server/git/git-workspace.ts', 'async function readDiskShortRefusal(worktreeParent:']],
      ['Set how many scheduled pack sessions can run at once.', ['shared/settings/file-only-settings.ts', 'Scheduled pack sessions']],
    ),
    reviewedFeature('Appearance and Lite mode', '281bd0df69378439',
      ['Lite performance mode reduces dashboard animations. If your build includes Nox, you can turn on the desktop raven in Appearance. Lite mode and reduced motion both hide Nox.',
        ['shared/settings/browser-sections.ts', "title: 'Appearance'", "id: 'lite-mode'", 'description: \'Pause Nox and flying animals and reduce', 'description: \'Show Nox, a 3D raven perched beside', "keywords: ['nox'"],
        ['scripts/build.mjs', 'await fetchNox();', 'build: skipping Nox companion bundle'],
        ['public/nox/nox-companion.ts', 'const shouldRun = isNoxEligible(', 'isEnabled: isNoxCompanionEnabled()', 'hasReducedMotion: prefersReducedMotion()', 'if (!shouldRun) { teardownNoxCompanion();'],
        ['public/nox/nox-brain-core.ts', 'return isEnabled && !isPhone && !hasReducedMotion;'],
        ['public/attention-banner.ts', 'const reducedMotion = window.matchMedia', 'return reducedMotion?.matches === true ||']]),
    reviewedFeature('Local dashboard', 'b8c212b28a884b9c',
      ['The standalone app runs on macOS, Windows and Linux without a separate Node installation.', ['scripts/build.mjs', 'const PKG_PLATFORM_BY_NODE_PLATFORM = { linux: \'linux\',']],
      [`Open localhost:${DEFAULT_PORT} by default or choose another port.`, ['shared/settings/file-only-settings.ts', 'Port used by the local dashboard listener']],
    ),
    reviewedFeature('Doctor and updates', '09bf14687ff213d0',
      ['Run glimmervoid doctor to check your PATH, installed agent CLIs and terminal support.', ['server/core/cli-spec-core.ts', 'doctor: { name: \'doctor\', summary: \'Check the install,']],
      ['Enable automatic update checks or run glimmervoid-update for a standalone install.', ['server/core/update-core.ts', 'const BINARY_UPDATER_NAME = \'glimmervoid-update\';'], ['shared/settings/machine-sections.ts', 'Check for updates automatically']],
    ),
    reviewedFeature('Telemetry controls', 'bfa81e1ffcb53985',
      ['Turn off usage and error reporting in Settings. Telemetry excludes your prompts, file paths and terminal output.',
        ['public/settings/settings-view-core.ts', '\'Never sent: prompts, project information, error'], ['shared/settings/machine-sections.ts', 'id: \'telemetry-enabled\'']]),
  ] },
];
