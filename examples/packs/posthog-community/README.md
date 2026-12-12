Brings questions from the posthog.com forum and chosen PostHog Discord channels into the Community tab, where agents research them and draft replies for you to check.

## Before you install

- A PostHog project that holds the forum table and the Discord events.
- A personal API key with `query:read` on that project. Create it in PostHog under Settings, Personal API keys.
- A GitHub read token in Settings, GitHub. Community research does not start without one.

## Set it up

1. Install the pack, then enter the host, the project ID and the key in its settings on this page.
2. List the Discord channels to read, without the `#`. The Discord source reports an error until you list at least one.
3. Turn on **Show the Community tab** in Settings, Community.
4. Open the tab. Questions arrive on its next check.

The key stays in the Glimmervoid vault and is given only to the two commands that query PostHog.
