# drive-rag

**Ask questions about your Google Drive documents in plain English** — powered entirely by Cloudflare Workers AI and Vectorize.

`drive-rag` ingests the files in a Google Drive folder, embeds them into a vector database, and answers natural-language questions over them via a Cloudflare Worker, a local CLI, or a Discord bot.

This is a **BYOK (bring-your-own-keys)** project: it ships with **no credentials**. You plug in your own Cloudflare account, Google OAuth client, and (optionally) Discord bot, and run it on your own infrastructure.

> Status: experimental / hobby-grade. It works well for small-to-medium document sets. Expect verbose logging and a few one-off helper scripts.

---

## Features

- 📥 **Ingests many formats** — PDF, DOCX/DOC, XLSX/XLS, plain text, and native Google Docs & Sheets (auto-exported).
- 🔁 **Recursive** — walks the target Drive folder and all its subfolders.
- 🧠 **Semantic search** — embeddings via Workers AI (`@cf/baai/bge-base-en-v1.5`, 768-dim) stored in Cloudflare Vectorize.
- 🗂️ **Filename-aware retrieval** — if your question mentions a document by name, it pulls *all* chunks of that file in order, not just the top matches.
- 💬 **Three ways to ask** — HTTP Worker endpoint, interactive terminal CLI, or a Discord `/ask` slash command.
- 🔓 **100% BYOK** — no keys in the repo; everything is supplied via `.env` / `.dev.vars` / Wrangler secrets.

## Architecture

```
Google Drive folder
        │  node scripts/ingest.mjs
        ▼
 extract text (PDF · DOCX · XLSX · Google Docs/Sheets · TXT)
        │
        ▼
 chunk (~800 words) ──▶ embed  (Workers AI: @cf/baai/bge-base-en-v1.5)
        │
        ▼
 Cloudflare Vectorize index ("drive-index")
        ▲
        │  semantic query
 ┌──────┴──────────────────────────────────────────────┐
 │ Cloudflare Worker  (src/index.js)                    │  POST { "query": "..." }
 │  embed query → Vectorize search → build context →    │
 │  generate answer (Workers AI: @cf/meta/llama-3-8b-instruct)
 └──────────────────────────────────────────────────────┘
        ▲                          ▲
        │                          │
  scripts/ask.mjs           bot/index.mjs  (Discord /ask)
```

## Prerequisites

You'll need your own:

| Requirement | Notes |
|-------------|-------|
| **Node.js 18+** | For the ingestion scripts and Discord bot. |
| **Cloudflare account** | With **Workers AI** and **Vectorize** enabled. |
| **Cloudflare API token** | Scoped for Workers AI + Vectorize. Create at *Dashboard → My Profile → API Tokens*. |
| **Google Cloud OAuth client** | Desktop or Web type, with the **Drive API** enabled. Download the client JSON. |
| **Discord app** *(optional)* | Only if you want the Discord bot. |

## Setup

### 1. Clone & install

```bash
git clone https://github.com/<you>/drive-rag.git
cd drive-rag
npm install
```

### 2. Add your credentials (BYOK)

**a) Node scripts & bot** — copy the example env and fill it in:

```bash
cp .env.example .env
```

```dotenv
CLOUDFLARE_ACCOUNT_ID=...
CLOUDFLARE_API_TOKEN=...
VECTORIZE_INDEX=drive-index
DRIVE_FOLDER_ID=...          # the Drive folder you want to ingest
# Discord bot (optional)
DISCORD_TOKEN=...
DISCORD_APP_ID=...
DISCORD_GUILD_ID=...
WORKER_URL=https://<your-worker>.workers.dev/
```

**b) The Worker** — copy the example dev vars for local development:

```bash
cp .dev.vars.example .dev.vars   # fill in CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_API_TOKEN
```

**c) Google Drive OAuth** — place your OAuth client JSON at `secrets/drive-oauth.json`, then authorize:

```bash
node scripts/authorize.mjs        # opens a browser, writes secrets/token.json
```

> 🔒 `.env`, `.dev.vars`, and the entire `secrets/` folder are gitignored. **Never commit credentials.**

### 3. Create the Vectorize index

```bash
npx wrangler vectorize create drive-index --dimensions=768 --metric=cosine
```

Optionally add metadata indexes (lets you filter by filename etc. — see `metadata_cli.txt`):

```bash
npx wrangler vectorize create-metadata-index drive-index --property-name=filename --type=string
```

### 4. Ingest your Drive folder

```bash
node scripts/ingest.mjs
```

### 5. Run the Worker

```bash
# Local dev — reads CLOUDFLARE_* from .dev.vars
npm run dev

# Deploy to your Cloudflare account
npx wrangler secret put CLOUDFLARE_ACCOUNT_ID   # one-time
npx wrangler secret put CLOUDFLARE_API_TOKEN    # one-time
npm run deploy
```

### 6. Ask questions

Via HTTP:

```bash
curl -X POST http://127.0.0.1:8787 \
  -H "Content-Type: application/json" \
  -d '{"query":"Summarize the Q3 planning doc"}'
```

Via the interactive CLI:

```bash
node scripts/ask.mjs
```

Via Discord — see [`bot/README.md`](bot/README.md):

```bash
node bot/register-commands.mjs   # register the /ask command (once)
node bot/index.mjs               # run the bot
```

## Project layout

| Path | Purpose |
|------|---------|
| `src/index.js` | The Cloudflare Worker: RAG query endpoint (`POST /` with `{ "query": "..." }`). |
| `wrangler.jsonc` | Worker config — AI binding, Vectorize binding, non-secret vars. |
| `scripts/ingest.mjs` | Main ingestion: walk Drive → extract → chunk → embed → upsert to Vectorize. |
| `scripts/authorize.mjs` | One-time Google OAuth flow; writes `secrets/token.json`. |
| `scripts/ask.mjs` | Interactive CLI that queries the deployed/local Worker. |
| `scripts/cli.js` | Standalone CLI that talks to Cloudflare + Drive directly (no Worker). |
| `scripts/query.mjs` | Low-level Vectorize query helper. |
| `scripts/list-files.mjs` | List files in the Drive folder. |
| `scripts/list-ingested.mjs` | List files currently in the Vectorize index. |
| `scripts/list-meeting-files.mjs` | List ingested "meeting" documents. |
| `scripts/compare-files.mjs` | Compare Drive contents vs. what's ingested. |
| `scripts/clear-index.mjs` | Delete & recreate the index (Vectorize has no bulk-delete). |
| `bot/` | Discord bot exposing an `/ask` slash command. |
| `test/` | Vitest tests (Cloudflare Workers pool). |

## npm scripts

| Command | Description |
|---------|-------------|
| `npm run dev` | Run the Worker locally with Wrangler. |
| `npm run deploy` | Deploy the Worker to Cloudflare. |
| `npm test` | Run the Vitest suite. |

## Notes & caveats

- Vectorize metadata is capped at ~1 KB per vector, so ingestion stores a truncated `preview` (≤ 800 chars) per chunk rather than full text.
- The Worker's "all chunks from a file" path uses a zero-vector query with a large `topK` — fine for small indexes, not ideal at scale.
- Models: `@cf/baai/bge-base-en-v1.5` (embeddings) and `@cf/meta/llama-3-8b-instruct` (generation).

## License

MIT — see [`LICENSE`](LICENSE). Provided as-is; you are responsible for your own API usage and costs.
```
