import { requiredText } from './cli-spec-core.ts';
import type { CommandSpec } from './cli-spec-core.ts';

const BOARD_REFERENCE = requiredText('<board>');

const PLAN_SUBCOMMANDS: readonly CommandSpec[] = [
  {
    name: 'add',
    summary: 'Add a step to the plan on a board, as a box in the build-order band; a step is any size, from one ticket to a whole pull request',
    positionals: { usage: '<board> <title>', min: 2, max: null },
    options: [
      { name: 'after', type: 'string', valueName: 'steps', summary: 'Comma-separated ids of the steps this one comes after; each becomes a wire into it' },
      { name: 'id', type: 'string', valueName: 'id', summary: 'The step box id, when the one made from its title is taken' },
    ],
    missingArgumentHint: 'plan add needs a board and a title, for example "glimmervoid whiteboard plan add release-plan Diff index schema"',
  },
  { name: 'after', summary: 'Set which steps a step comes after, as the wires into it; naming none clears them', positionals: { usage: '<board> <step> [<step>...]', min: 2, max: null }, missingArgumentHint: 'plan after needs a board and a step' },
  { name: 'status', summary: 'Mark a step planned, building or landed; Glimmervoid checks the mark against the code session changes', positionals: { usage: '<board> <step> <planned|building|landed>', min: 3, max: 3 }, missingArgumentHint: 'plan status needs a board, a step and a status, for example "glimmervoid whiteboard plan status release-plan diff-index landed"' },
  { name: 'show', summary: 'Print the plan on a board in dependency order; steps that can run in parallel share a number, as 2a and 2b', positionals: BOARD_REFERENCE },
];

const WHITEBOARD_SUBCOMMANDS: readonly CommandSpec[] = [
  { name: 'new', summary: 'Join the board every Glimmervoid session shares, or create it when there is none; this session is told when others change it', positionals: requiredText('<title>'), missingArgumentHint: 'a new board needs a title, for example "glimmervoid whiteboard new release plan"' },
  {
    name: 'list',
    summary: "List the shared board and this project's boards in use with their connected sessions; --all lists every board, archived ones too",
    options: [{ name: 'all', type: 'boolean', summary: 'List every board in every project, archived ones too' }],
  },
  { name: 'connect', summary: 'Be told in this session when others change a board', positionals: BOARD_REFERENCE },
  { name: 'disconnect', summary: 'Stop being told when others change a board', positionals: BOARD_REFERENCE },
  {
    name: 'get',
    summary: 'Read a board and the changes since this session last read it; --layout prints where every box, wire and label landed instead',
    positionals: BOARD_REFERENCE,
    options: [{ name: 'layout', type: 'boolean', summary: 'Print the laid-out positions and layout warnings instead of the stored board' }],
  },
  {
    name: 'put',
    summary: 'Apply a JSON op or array of ops to a board; - reads them from stdin and --file reads them from a file',
    positionals: { usage: '<board> [<ops-json|->]', min: 1, max: null },
    options: [{ name: 'file', type: 'string', valueName: 'path', summary: 'A file holding the JSON op or array of ops' }],
    missingArgumentHint: 'put needs a board and ops, for example "glimmervoid whiteboard put flow --file ops.json"',
  },
  {
    name: 'render',
    summary: 'Draw a board as the dashboard does and write it to an SVG file',
    positionals: BOARD_REFERENCE,
    options: [{ name: 'out', type: 'string', valueName: 'path', summary: 'The SVG file to write' }],
    missingArgumentHint: 'render needs a board and --out, for example "glimmervoid whiteboard render flow --out flow.svg"',
  },
  { name: 'doc', summary: 'Print the text of the Markdown or Fountain document or CSV, TSV or XLSX sheet a box shows, as the operator last saved it', positionals: { usage: '<board> <box>', min: 2, max: 2 }, missingArgumentHint: 'doc needs a board and a box, for example "glimmervoid whiteboard doc flow abstract"' },
  { name: 'attach', summary: 'Store a PNG, JPEG, WebP, GIF, SVG, MP4, WebM, HTML, Markdown, Fountain, CSV, TSV, XLSX or PPTX file and print the media a box takes to show it', positionals: { usage: '<path>', min: 1, max: null } },
  { name: 'delete', summary: "Delete a board of this session's project; the operator deletes any board from the dashboard", positionals: BOARD_REFERENCE },
  { name: 'plan', summary: 'Lay out plan steps on a board in dependency order, above its free drawing', subcommands: PLAN_SUBCOMMANDS, missingArgumentHint: null },
  { name: 'run', summary: "Spawn a session for each planned step whose earlier steps landed, mark it building, and mark it landed when that session's work merges, which starts the steps waiting on it", positionals: BOARD_REFERENCE },
];

export { WHITEBOARD_SUBCOMMANDS };
