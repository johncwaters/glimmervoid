Decide which of the messages ask a question about PostHog that a helpful reply could answer: a how-to, a bug report or a request for help.

- Greetings, thanks, announcements, chatter and answers to someone else are not questions.
- A message addressed to another member or asking them something is not a question either, whether or not it is a reply.

Each item is one message, or several one member sent in a row, joined by blank lines. Its first line names the channel and its `ref` is the message key.

Answer with exactly this JSON value:

{"questions": ["<the key of each message that is a question>"]}

List no key that is not a question, and an empty list when none is.
