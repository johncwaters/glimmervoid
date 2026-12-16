# server/github

Shared GitHub store and lanes: pull request polling, My PRs, and PR flows.

## Invariants

### Shared GitHub Store

- Only the store modules read GitHub on the host; host handlers hold the gh client for writes only, and a lane session reads through `laneAccess` with the operator's read token or a GitHub App grant, because one reader keeps every view's PR status the same and one rate-limit budget.
