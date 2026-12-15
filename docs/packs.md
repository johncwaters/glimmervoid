# Packs

A pack is a folder with a `pack.json` that adds themes, panels, launchers, PR flows, agent context and skills, or MCP servers to Glimmervoid. Every field, message and command is in the generated [packs reference](packs-reference.md); this page says why packs work the way they do. `glimmervoid packs guide` gives an agent the same rules.

## Approval follows the files

A pack can run commands on the operator's machine, start agent sessions, and put text in front of every agent. So nothing in a pack runs or shows until the operator approves it in the Packs tab, and the approval is for exact bytes: Glimmervoid hashes every file in the folder into one fingerprint and stores the approved fingerprints, not pack names or versions. Any edit to any file, including a script a command runs or a page a panel loads, makes a new fingerprint that waits for approval again. The `version` field is for people; raising it or not changes nothing about approval.

No tool action, CLI command or panel can approve a pack. An agent installs a pack and calls `request-approval`, which only points the operator at the Packs tab, because an agent that could approve its own pack could grant itself anything a pack grants.

The pack's page in the Packs tab shows what each section grants before the operator decides: every launcher and worker prompt word for word, what each worker may reach, whether the pack notifies, the agent context file, the panel `reads` and `acts`, whether sessions skip permission prompts, and the MCP servers and status URLs. Install on that page approves in the same tap, because the operator has just read the same facts: it sends the fingerprint the page showed, so a source that changed meanwhile installs unapproved and the page asks again. Grants are declared up front so the operator judges what the pack can do, not what its code happens to do today.

The manifest `description` is the one line on a card, so setup steps and limits belong in the pack's `README.md`, which its page shows. Every example carries both a README and a preview or themes, because a card without a picture says little about what a pack is for; `tests/gates/example-packs.test.ts` fails when one is missing.

## The trust boundary

- **Panels** run in a sandboxed frame with an opaque origin and a fixed Content-Security-Policy: no network, no cookies or storage, no navigation, no access to the dashboard page. A panel sees only the bridge topics listed in its `reads`, and acts as the operator only through the actions its `acts` allows. The pack store is the one place a panel keeps state, capped so a panel cannot fill the disk.
- **Commands** (prFlows) run without a shell, from the Glimmervoid home folder, with Glimmervoid's own secrets stripped from their environment. They print JSON that Glimmervoid parses and caps, so a broken command shows an error on the pull request instead of breaking the view.
- **The engine** is a command Glimmervoid calls for each event, not a process a pack keeps running, so a crash loses nothing: the last saved state stands and a `start` event says which runs are still alive. Glimmervoid, not the pack, does the waiting, retrying and limiting, so a pack that loops can start a job only every 15 seconds. The engine never gets a secret, because it decides and its jobs act.
- **Workers** are agents nobody watches reading text anyone could have written, so a pack picks one of two postures Glimmervoid owns and cannot write a tool rule of its own. The prompt is a file the operator approved, and what the engine passes at run time arrives apart from it, marked as untrusted, so outside text never becomes an instruction the operator did not read. A worker cannot post anywhere: its one way out is a result file the engine reads. Workers run on Claude Code only, the one agent whose permission rules are proven to hold a run to reading.
- **Sessions** a pack starts follow the pack's `sessions` settings, which the operator approved. A pack whose panels both read reviews and start sessions gets a warning, because text other people wrote could steer what it starts.
- **Agent context and skills** reach sessions as a copy of the approved files, so an unapproved edit never reaches a running agent.
- **MCP secrets** come from the vault, only once the operator allows that secret for the project, and travel by environment variable, never argv.

## Settings and secrets

A pack asks for its values in `settings` instead of `requires.env`, because the server environment is shared by every pack and every session. Plain values live in `~/.glimmervoid/pack-settings.json`, outside the pack folder, so changing one never changes the fingerprint and never asks for approval again. A secret lives in the vault as `GLIMMERVOID_PACK_<PACK>__<KEY>`, a name only that pack owns: a session can never ask for it and a pack can never read another pack's or the operator's own secrets by picking a familiar key. It reaches only the commands its `commands` list names; the approval screen shows that list, so approving the pack is approving exactly those grants. Glimmervoid writes a secret only to the age file and never to 1Password, and masks every secret value it handed a command in that command's error text, since stderr can echo a key.

## What a pack may not do

- Approve itself, or change after approval without asking again.
- Hold symlinks or exceed 1 MiB, so the approved bytes are the bytes that run.
- Reach the network from a panel, or load anything from outside the pack.
- Hand a secret to its engine or a worker, choose a worker's tools, or have the engine start anything the approval screen did not list.
- Run anything at install time: install copies files and checks them, nothing more.
- Read the dashboard page, other packs' stores, or Glimmervoid's secrets.

## Pack sources

`glimmervoid packs add <https URL>` clones a team repository of packs with git hooks and symlinks off and only https allowed, so cloning runs no code from the repository. Every pack in it stays off until the operator installs it from its page. `update` pulls and reinstalls the enabled packs; a changed file means a new fingerprint and a new approval. A source never replaces a copy someone else installed since, so a hand-edited pack is not overwritten behind the operator's back.

## Looking native

A panel that wants the dashboard's look gets one stylesheet of the `primitive-layout` and `primitive-look` layers plus the design tokens, not a custom-element kit: a kit needs that same stylesheet and adds the Solid runtime on top (measured 2026-11-28: about 6 KB gzipped against about 17 KB). The stylesheet would be injected for panels that opt in, beside the bridge helper `withBridgeHelper` in `server/packs/core/pack-page-core.ts`, which serves both the dashboard and the pack preview server. Not built yet.
