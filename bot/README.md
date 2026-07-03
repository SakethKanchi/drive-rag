## Discord Bot for RAG Worker

This folder contains a minimal Discord bot that exposes a `/ask` slash command and forwards questions to your existing Worker at `WORKER_URL`.

### Prerequisites

- Create a Discord application and bot at the [Discord Developer Portal](https://discord.com/developers/applications).
- Invite the bot to your server with the `applications.commands` scope and appropriate permissions.
- Ensure your Worker is running and accessible (dev: `http://127.0.0.1:8787`, or set `WORKER_URL`).

### Environment Variables

Set these in your shell or `.env` file at the repo root:

- `DISCORD_TOKEN` — Bot token
- `DISCORD_APP_ID` — Application (client) ID
- `DISCORD_GUILD_ID` — Optional; if set, commands are registered to this guild for instant availability
- `WORKER_URL` — URL of your RAG worker (defaults to `http://127.0.0.1:8787`)

### Install Dependencies

This project does not modify your existing `package.json`. Install the needed packages directly:

```bash
npm i discord.js @discordjs/rest discord-api-types axios dotenv
```

### Register Slash Commands

Register the `/ask` command. Guild registration is instant; global can take up to an hour to propagate.

```bash
node bot/register-commands.mjs
```

### Run the Bot

```bash
node bot/index.mjs
```

### Usage

In your Discord server, type:

- `/ask question:<your question>`
- Optionally set `ephemeral:true` to receive the answer as a private response (default true).

The bot posts your question to `WORKER_URL` with `{ query: "..." }` and returns the `answer` plus a short list of top context matches.

