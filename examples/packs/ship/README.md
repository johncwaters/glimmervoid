A full path from request to landed commit, for every session:

1. **specifying** turns the request into a design spec and asks you only what it cannot settle.
2. **gating-reviews** reviews the change once, fixes what the review proved broken, and stamps the tree.
3. **landing** commits exactly the stamped tree and pushes it. In a GitHub repository you own, it also merges the work into your main branch and pushes that. Anywhere else it leaves the pushed branch for a pull request.

## What changes in your sessions

Two gates hold agents to that path:

- The first edit in a git checkout is refused until a design spec covers it. A retry in the same session goes through.
- A raw `git commit` or `git push` is refused, with a pointer to the landing skill.

The gates catch accidents. They do not stop an agent set on getting around them.

## Good to know

- To keep a commit on this machine, ask for a local commit. Landing then skips the push.
- It needs `node` and `git`.
- Claude Code runs the review lanes in parallel. Other agents run them one after another, so a review takes longer there.
- Running sessions keep what they started with. Start a new one to use this.
