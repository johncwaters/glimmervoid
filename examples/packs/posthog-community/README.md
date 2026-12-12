Adds a Community tab that reads new questions from the posthog.com forum and the PostHog Discord channels you choose, has agents research them, and drafts replies for you to check. It never posts anything.

## Before you install

- A PostHog project that holds the forum table and the Discord events.
- A personal API key with `query:read` on that project. Create it in PostHog under Settings, Personal API keys.
- A GitHub read token in Settings, GitHub. Research waits until you set one.

## Set it up

1. Install the pack, then enter the project ID and the key in its settings on this page. Leave the host empty for PostHog Cloud US.
2. List the Discord channels to read, without the `#`. Discord waits until you list at least one; the forum does not.
3. Open the Community tab. Questions asked after the pack starts reading show up on its next check, every 30 minutes.

The key stays in the Glimmervoid vault and is given only to the two commands that query PostHog.
