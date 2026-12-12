Executor keeps your connected accounts in one place on this machine. This pack adds its MCP server to every session, so each agent can use those accounts without its own setup.

## Set it up

1. Install Executor:

```
curl -fsSL https://executor.sh/docs/install.sh | sh
```

2. Start it:

```
executor service start
```

3. Start a session and ask the agent to use one of your accounts. The first time, it asks you to sign in.

## Good to know

- The server listens on this machine only, at `127.0.0.1:4312`.
- Agents can reach it only while Executor is running.
- A running session keeps the servers it started with. Start a new one to pick this up.
