import { AGENT_CARDS, DEFAULT_PORT, SANE_YOLO_AGENT_LABELS } from './product-facts.ts';

interface FeatureTopic {
  id: string;
  title: string;
  features: readonly [name: string, detail: string][];
}

const firstClassAgents = new Intl.ListFormat('en-GB').format(
  AGENT_CARDS.filter((agent) => agent.support === 'Full support').map((agent) => agent.label),
);

if (typeof DEFAULT_PORT !== 'number') throw new TypeError('The dashboard port must be a number');

export const FEATURE_TOPICS: readonly FeatureTopic[] = [
  {
    id: 'machines',
    title: 'Linked machines',
    features: [
      ['One dashboard for your GV nodes', 'Run Claude Code on your laptop and Codex on a Linux box. Both sessions appear in Focus. Each terminal stays on its own machine, with that machine’s files, tools and login.'],
      ['Set up a remote host', 'With Tailscale on both machines and SSH access to the Linux host, choose Set up remote host in Settings. A session installs Glimmervoid as a headless service and links it to your dashboard.'],
      ['Choose where to run', 'Pick a machine in Add Session to see its projects, agents and accounts. If you pick the machine last, GV keeps your earlier choices when they match.'],
      ['Move a session', 'Between turns, open Change model and choose a connected machine with a clone of the same GitHub repository. GV transfers the branch, unpushed commits and local edits. The new conversation starts with a handoff from Trace. Both hosts need a version that supports transfers. The original closes once the new session starts.'],
      ['Remote helpers', 'A parent session can send a build to another machine with glimmervoid spawn --machine. Follow the child in Focus while the parent keeps working locally.'],
      ['Wake and sleep', 'Configure a wake command and a deadline for a machine that sleeps. Sending work can wake it. A separate sleep command and idle timer let it power down again.'],
      ['Connection status and updates', 'Check Machines or run glimmervoid machine list for connection state and version. Compatible hosts can update over the paired link. A restart waits for sessions whose terminals cannot stay running.'],
      ['Manual linking', 'Pair an existing host with glimmervoid machine add. Run glimmervoid doctor --remote on a Linux host to check its private route.'],
    ],
  },
  {
    id: 'sessions',
    title: 'Agents and sessions',
    features: [
      ['Your coding agents', `Run ${firstClassAgents} with your own subscriptions, skills, hooks and settings. Each CLI talks directly to its model. You can set a different default agent for each project.`],
      ['OpenRouter through pi', 'Choose pi in Add Session, sign in to OpenRouter and pick a model. For a linked machine, sign in with /login inside pi. Support is best effort and pi requires the session sandbox to be off.'],
      ['Projects and workspaces', 'Choose a project from your repository roots, clone from GitHub or work across several repositories in one session. Moving a session between machines requires a single repository.'],
      ['Quick sessions', 'Press Alt+Shift+0 or Cmd+Option+0 on Mac to start another session like the focused one. It reuses the project and agent with a fresh conversation.'],
      ['Change model or account', 'Use Change model to switch models. If a Claude Code or Codex account runs out of capacity, switch accounts and resume the conversation.'],
      ['Live terminals', 'Type directly into the agent’s terminal, follow commands as they run and scroll back through the output. Open a shell beside a session to check the result yourself.'],
      ['Local and remote shells', 'The terminal shortcut opens a shell in the focused repository. With linked machines you can choose the host, including one configured to wake on demand.'],
      ['File uploads', 'Drop or paste a screenshot, log or other file into the session. On a phone, use the attachment key above the keyboard. Each file can be up to 200 MB.'],
      ['Snooze a session', 'Stop the agent and keep its conversation for later. If the agent is in the middle of a turn, GV asks before interrupting it.'],
      ['Terminal link previews', 'Hover over a link to check the page title and icon before opening it. The host fetches the preview. You can turn previews off in Settings.'],
      ['Restarts and auto-resume', 'A terminal keeper lets agents keep working through a server restart and most updates. If a terminal has to close, auto-resume brings back supported conversations on startup.'],
    ],
  },
  {
    id: 'focus',
    title: 'Focus and attention',
    features: [
      ['Focus layout', 'Find a project in the sidebar, select a session and work in its terminal. Keep Changes, Display, a shell or a board beside it. Reorder sessions inside each project.'],
      ['Session status', 'See which agents are running, waiting for a reply, finished or in trouble. GV reads lifecycle hooks and falls back to the terminal title. It never has to guess from the text on screen.'],
      ['Next session with Alt+J', 'The attention banner numbers the sessions waiting for you. Press Alt+J from any tab to jump to the next one, or Cmd+J on Mac. The banner works by touch, too.'],
      ['Keyboard navigation', 'Jump to a session with Alt+1 through Alt+9 on Windows and Linux or Cmd+Option+1 through Cmd+Option+9 on Mac. Move through the list with Alt+Up or Alt+Down and add a session with Alt+0. On Mac those last three shortcuts use Cmd.'],
      ['View shortcuts', 'Move between tabs with Alt+PageUp and Alt+PageDown on Windows and Linux or Cmd+Left and Cmd+Right on Mac. Hide or restore the sidebar with Alt+B or Cmd+B. Inside Changes, J and K move between files.'],
      ['Plan approval', 'Turn on Approve plans on the dashboard to read and decide on a Claude Code or Codex plan from its card. Other agents ask in the terminal.'],
      ['Stuck sessions', 'Choose whether a loop should flag the session for your attention or stop it. With debugMode enabled in config.json, open Trace to see which steps the agent kept repeating.'],
      ['Camera gestures', 'Choose a camera in Settings. Raise an open palm to wake gesture controls and follow the hints in the sidebar to switch sessions without reaching for the keyboard.'],
      ['Gesture replies', 'With gesture controls active, wave right and back to approve or left and back to deny. A palm closing into a fist starts dictation.'],
      ['Pinned views', 'Reorder views in More. Pin up to two next to Focus on a computer and one beside Session on your phone. Each layout keeps its own picks.'],
    ],
  },
  {
    id: 'display',
    title: 'Display',
    features: [
      ['Answers beside the terminal', 'Ask an agent to show its work. Display opens alongside the terminal so you can inspect the answer without losing your place in the prompt.'],
      ['Questions and replies', 'Pick an option, read the recommendation or add your own answer. When several questions are waiting, Display shows one at a time and advances as you reply.'],
      ['Forms and approvals', 'Fill in fields, tick through a checklist or confirm a proposed action after reading its consequences. Your answer goes back to the session that asked.'],
      ['Live previews', 'Open a local app or HTML file inside Display. The preview follows edits and dev server reloads. Use Pick element to point the agent at the part of the page you want changed.'],
      ['Side-by-side comparisons', 'Compare screenshots at the same size, step through a gallery or switch tabs to compare approaches. Ask for a patch to see the exact lines that changed.'],
      ['Code, trees and diagrams', 'Read a code excerpt with notes on specific lines. Open a file tree, follow a flow diagram or inspect a timeline to see where a request took a wrong turn.'],
      ['Charts and tables', 'Ask for a number, a bar or line chart, or a table of results. Open a cell with extra detail to read its full text under the row.'],
      ['Long reports', 'Scan the summary, answer outstanding questions and check each item’s status. Supporting details stay folded until you need them.'],
      ['View history', 'Use the arrows to revisit previous answers, including after a restart. The agent can also restore a view you closed or replaced.'],
      ['Text editing', 'Ask the agent to open a draft for editing. Change the text directly in the dashboard instead of describing each correction in a prompt.'],
    ],
  },
  {
    id: 'worktrees',
    title: 'Git and Changes',
    features: [
      ['Separate worktrees', 'Start two sessions in the same Git project. Each gets its own checkout and branch, so one agent can run tests while the other edits the same files.'],
      ['Extra checkouts', 'An agent can use glimmervoid checkout to bring another project into the session. GV owns that extra worktree and removes it when the session closes.'],
      ['Blobless clones', 'GV fetches file contents as needed and reuses matching local caches. Select Full history when cloning or use glimmervoid checkout with --full to fill in an existing partial clone.'],
      ['Worktree setup', 'Choose the integration branch and where worktrees live. Specify local paths to copy or link into new worktrees so each checkout has what it needs to run.'],
      ['Live diffs and comments', 'Open Changes while the agent works. Read its patch, leave comments on the lines in question and let the agent read and reply to the open threads.'],
      ['Second opinions', 'Ask another agent for a read-only review. Changes lists findings by severity with the file and line. Send the verdict and findings back to the original agent for a fix.'],
      ['Verification checks', 'Set checks per repository. A session can also name its own acceptance checks with glimmervoid done. Each glimmervoid check reruns those commands and reports the outcome in Changes.'],
      ['Merge and conflict handling', 'Merge a session’s work back into the base branch. When changes conflict, the session can work through them. A manual merge stays visible until it is resolved.'],
      ['Commit provenance', 'Ask glimmervoid why about a line or commit to find the session, agent, task and prompt behind it. Choose whether to share provenance when Merge pushes the base branch.'],
      ['Branch cleanup', 'Choose which branch prefixes qualify for cleanup. Use a dry run to see which remote branches would be deleted before switching cleanup on.'],
    ],
  },
  {
    id: 'reviews',
    title: 'GitHub and reviews',
    features: [
      ['My pull requests', 'Ask your agent to run glimmervoid prs to list your open pull requests with their checks, reviews and merge state. Open Pull requests from a session’s menu to link one.'],
      ['Link a pull request', 'An agent can attach a PR with glimmervoid link-pr. A workflow can then send a failed check or a new review comment straight back to the agent with the relevant worktree.'],
      ['Keep mergeable', 'Turn this on for a pull request to have an agent repair conflicts and failing checks. You can also keep your open pull requests rebased as the base branch moves.'],
      ['Merge when ready', 'Enable automatic merge for a particular pull request. GV waits for the merge requirements to pass before merging it.'],
      ['Pull request flows', 'Configure commands that report findings on a new revision. Rules can act on individual review items, and separate commands can work on the whole pull request.'],
      ['Workflow rules', 'Match a pull request event to repositories and filters. Notify, add a label, comment, start a new session or route the event to an existing one. Limit how many agents the rules can start at once.'],
    ],
  },
  {
    id: 'teamwork',
    title: 'Agent teamwork',
    features: [
      ['Glimmervoid MCP and CLI', 'Agents can use the same session tools through MCP or the glimmervoid command. They can show results in Display, inspect available accounts and machines, ask for input and check what their session is allowed to do.'],
      ['Child sessions', 'Give a helper its own task, agent and project. A child can work in parallel, report back and wake its parent when a result is ready. Follow the children under their parent in Focus.'],
      ['Messages and held questions', 'Parents, children and sibling sessions can exchange messages. A parent can answer a child’s question or pass it up to you for a decision.'],
      ['Original instructions', 'A child can read your exact root prompts with glimmervoid steering. Its parent can forward those words with file or Git references when it delegates part of the job.'],
      ['Shared project memory', 'Let an agent save a project decision under a key so later sessions can find it. Agents can list, read, update and forget entries.'],
      ['File claims', 'An agent can mark a file it plans to edit. Other sessions on the project see the claim and can coordinate. A claim is advisory and leaves the file editable.'],
      ['Scheduled wake-ups', 'Tell a session to check back at a specific time, up to a year ahead. It can schedule its own return or wake a helper, even if the session has gone dormant.'],
      ['Session rules and reactions', 'Give new sessions shared instructions. Set a reaction to leave a note or wake an agent when a session finishes, fails, needs attention or lands commits.'],
      ['Director', 'Choose which stopped sessions Director should check for unfinished work. Learning mode asks you to approve follow-ups. Autonomous mode can send them within the limits you set.'],
    ],
  },
  {
    id: 'phone',
    title: 'Phone and alerts',
    features: [
      ['Pair a device', 'Set up remote access over HTTPS and open a single-use link from glimmervoid pair on your phone. The link expires in ten minutes. A paired device can control the host as your account.'],
      ['Manage paired devices', 'List paired devices and revoke one without restarting GV. Pairings expire after more than 30 days without a recorded connection.'],
      ['Phone Board', 'Start with the sessions waiting for you. Open one to answer a prompt, inspect a diff or read a Display report. The terminal resizes around the keyboard and puts Esc and arrow keys within reach.'],
      ['Browser and phone notifications', 'Get an alert when a session needs input, finishes or fails. Phone push can reach you with the dashboard closed. Alerts identify the machine running the session.'],
      ['Telegram replies', 'Connect a bot for session notifications. Enable replies in your private chat to answer the session by replying directly to its alert.'],
      ['Slack alerts', 'Connect an incoming webhook to send session alerts to a Slack channel.'],
      ['Custom sounds', 'Use your own audio files for session alerts. Put the files in ~/.glimmervoid/sounds/ so you can tell when work needs attention without watching the sidebar.'],
      ['Voice dictation', 'Speak a prompt with a supported browser or run Whisper on your own machine. Choose the local model to trade transcription speed for accuracy.'],
      ['ESP32 watch bridge', 'Enable watchBridge to see local and linked sessions on a compatible watch. Stream a spoken reply to the host for Whisper transcription and delivery to the session.'],
    ],
  },
  {
    id: 'permissions',
    title: 'Permissions and Vault',
    features: [
      ['Sane YOLO', `For ${SANE_YOLO_AGENT_LABELS}, let routine commands run while GV catches risky actions such as a hard reset or force push. It catches mistakes. Use a sandbox when you need isolation.`],
      ['Unreadable paths', 'Sane YOLO checks for reads of sensitive files such as SSH keys and .env files. Add your own files or directories to the list for new sessions.'],
      ['Session sandbox', 'Enable the optional OS sandbox for project sessions on Linux or macOS. Configure additional hosts when a task needs a service outside the default network list.'],
      ['Vault requests', 'The request lists the names the agent needs and what it plans to do with them. Review the request in the dashboard and decide which names the session can use.'],
      ['Local vault or 1Password', 'Keep encrypted values on the host or choose a 1Password vault as the source. With the local vault, you can supply a missing value the first time an agent asks.'],
      ['Scoped commands', 'A session can run a command with only the approved names it needs using glimmervoid secrets run --only. You can keep the values out of the prompt.'],
    ],
  },
  {
    id: 'boards',
    title: 'Whiteboard and files',
    features: [
      ['Shared whiteboard', 'Open Board from the Focus sidebar on desktop or More on your phone. Sessions across projects can share the same plan. Ask an agent to draw on the shared canvas and keep it open beside the terminal.'],
      ['Diagram annotations', 'Move boxes, draw on the board and leave sticky notes. The connected agent sees your changes on its next prompt.'],
      ['Documents and media', 'Keep a draft and its reference images on the board. Open a document to edit it or inspect an image, video or slide deck in context.'],
      ['Spreadsheets', 'Edit and save a CSV or TSV grid on the board. An Excel workbook opens read-only with a tab for each sheet.'],
    ],
  },
  {
    id: 'packs',
    title: 'Packs and automation',
    features: [
      ['Agent hooks', 'Open Hooks in Settings to inspect events and configure a command or HTTP hook. For example, run a formatter after a Claude Code edit or send a notification when the agent stops.'],
      ['Build a pack', 'Ask an agent to change your dashboard. It can check the pack against the schema and preview it with sample data. Review what it requests and approve it in Packs.'],
      ['Panels and themes', 'Add a panel as a tab or change the look of GV. Pack panels run in a sandboxed frame and use the dashboard’s own styles.'],
      ['Launchers and schedules', 'Add a shortcut to start a recurring task. A pack can also launch sessions on a schedule or when a job reports a new event.'],
      ['Agent extensions', 'A pack can supply skills, pull request commands or another terminal agent. For custom CLIs, GV uses the terminal title to track activity on a best-effort basis.'],
      ['Session Board', 'Install the Session Board pack to group sessions by status. Use it to scan what is running and what needs your attention across projects.'],
      ['Score Studio', 'Open the Score Studio pack in Display to edit MIDI notes, hear chords and loop a video beside sheet music. Saves keep a MIDI file and a record of the edits.'],
      ['PostHog Radar', 'Opt in to track new errors, regressions and spikes in selected projects. Radar can alert you on Telegram and start an investigation. An automatic fix stays on a local branch until you approve a pull request.'],
    ],
  },
  {
    id: 'usage',
    title: 'Usage and diagnostics',
    features: [
      ['Trace', 'Set debugMode to true in config.json to open Trace from More. Follow an agent’s steps in order. Inspect tool calls, prompts and results to see how a session reached a decision. A machine transfer uses recent trace records to brief the next conversation.'],
      ['Tokens and estimated cost', 'Usage reads local transcripts from Claude Code, Codex, Antigravity CLI and pi. See what a session cost, include extra transcript directories and choose how long to keep the details.'],
      ['Account limits', 'Compare available plan limits across accounts and check when a limit resets before moving work or starting another agent.'],
      ['Daily and monthly budgets', 'Set spending limits and choose whether to pause at the limit. GV can snooze live sessions and hold new starts and wakes until the budget resets.'],
      ['Resource limits', 'Reserve free memory for automatic starts and disk space for new worktrees. Set how many scheduled pack sessions can run at once.'],
      ['Appearance and Lite mode', 'Turn on Nox to have the desktop raven react when a session needs you. Lite mode pauses decorative effects and reduces motion in Focus and Usage.'],
      ['Local dashboard', `The standalone app runs on macOS, Windows and Linux without a separate Node installation. Open localhost:${DEFAULT_PORT} by default or choose another port. You can run the host as a Linux service.`],
      ['Doctor and updates', 'Run glimmervoid doctor to check your PATH, installed agent CLIs and terminal support. Enable automatic update checks or run glimmervoid-update for a standalone install.'],
      ['Telemetry controls', 'Turn off usage and error reporting in Settings. The telemetry excludes your prompts, file paths and terminal output.'],
    ],
  },
];
