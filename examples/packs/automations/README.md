Four sessions that start by themselves. It is a template: copy it, or ask an agent to, and change `acme/website` to your repository.

- **Update docs on release** starts when the watched repository publishes a release, checked every 15 minutes.
- **Hourly triage** goes through new issues and pull requests every hour.
- **Daily digest** sums up the repository at 9:00 on weekdays.
- **Look into Slack reports** starts on new messages in one Slack channel, checked every 5 minutes.

## Set it up

1. Set `project` of each launcher in `pack.json`, and delete the launchers, jobs and settings you do not want. With no job left, delete the whole `settings` and `jobs` keys too.
2. Install and approve the pack, then fill in its settings on this page. Each job waits only for its own settings.
3. For Slack, create an app of your own with the `channels:history` bot scope (`groups:history` for a private channel), install it, and invite it to the channel.

Releases are read with your `gh` login. The first check of a source only notes what is already there. Releases older than 7 days and messages older than 24 hours are not read, so anything that came in before that while Glimmervoid was off is skipped. This page shows how each one last ran, and Start runs it now.
