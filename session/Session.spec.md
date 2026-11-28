# Session

The session domain: spawning, supervising, resuming and shutting down agent sessions on PTY (Focus) or ACP over stdio (Studio), and the per-agent adapters

## entrances
- pty output: an agent process writes to its terminal, and the bytes reach the screen keeper, the recorder and the dashboard
  handler: createPtyDriver in drivers/pty-driver.ts
  trust: agent-session
  control: none -- Sane YOLO guards against accidents, not a hostile agent; links open only on an operator click and link previews refuse private addresses, the clipboard needs focus plus user activation or an operator-confirmed prompt, color replies return to the same agent, and the task title refiner reads agent text by design

## invariants
- checkouts survive restart: A checkout a session made is found again from the owned-paths ledger after a restart or a session rebuild, so closing the session still refuses on its unsaved work and removes it once discard is confirmed.
  over: every checkout an earlier run of the same session id recorded in the owned-paths ledger
  via: a session rebuilt after a restart finds the checkouts its earlier run made, refuses removal on their unsaved work and removes them once discard is confirmed
  because: the checkout set lives in memory, so without the ledger a restart orphaned the checkouts and dropped the unsaved-work warning
  kinds: none
- checkout release keeps untracked checkouts: Releasing a session's checkouts deletes their folder only when no child of it still holds a .git.
  over: every checkout folder a session releases
  via: a checkout a plain session asks for comes back after a release, is refused at removal while it holds work, and is removed once discard is confirmed without taking a checkout it never tracked
  because: a checkout the in-memory plan does not track would be deleted with its uncommitted work by the unguarded folder removal
  kinds: none
- restart respawns after the kill: A forced restart respawns the agent once its killed process exits, and never reports the session inactive in between.
  over: every forced restart of a live session
  via: forceRestart never persists wasActive:false during its transient kill-then-respawn window
  because: a restart that never respawns leaves a dead card the operator asked to bring back, with no error shown
  kinds: none
- finish completes after the exit: Finish-and-merge runs its merge-and-reset step and returns the session to dormant once its agent process exits, at once when the agent already exited, after which the session can finish again; what the merge itself lands is the worktree lifecycle's to prove.
  over: every finish-and-merge request, with the agent live or already exited
  via: finishing a live agent runs merge-and-reset once its process exits, and an agent that already exited finishes at once
  because: a finish whose merge-and-reset never runs strands the worktree's work on a session stuck refusing every later finish as in progress
  kinds: none
- merge outcome lands last: A worktree merge's outcome is the merge status the session shows, whether the agent stays alive, exits, or has its clean worktree discarded while git merges.
  over: every merge outcome landing on a session worktree, with the agent alive, exited with unmerged work, or exited clean
  via: a merge outcome lands whether the agent stays alive or exits while the merge runs
  because: an exit, discard or reset writes pending-review or none while git merges, and a refused outcome leaves a merged worktree shown as unmerged with nothing to act on
  kinds: none
- a live child holds off snooze: A session is never snoozed while a child session linked to it holds a live agent.
  over: every way a session with a linked child, spawned or Studio branch, is snoozed: the Snooze action, the automatic idle snooze and the budget hold
  via: a session with a live child refuses snooze and is passed over by the idle sweep, which snoozes the next idle session, then the parent once its child is closed
  because: a snoozed parent's exit closed every session it had spawned mid-task, and a snoozed Studio main never heard its branches
  kinds: none
- a message wakes a snoozed session: A snoozed session with a saved conversation resumes when an agent channel message, a chat message or a board ask answer reaches it; an agent message under a budget hold waits for the hold to lift.
  over: every message path into a session: chat-send, session send from a parent, child or sibling, a Studio branch report, and a board ask answer
  via: a snoozed session wakes for a channel message once the budget hold lifts, resuming its conversation with the message line, and for a queued board answer, while a never-started one stays dormant on a channel message
  because: the idle sweep snoozes idle sessions, and a channel message or board answer to one sat unread until the operator pressed Start
  kinds: none
