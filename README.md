<img src="docs/banner.webp" alt="Drive RAG project banner">

# drive-rag

Ask questions about files in a Google Drive folder from a Cloudflare Worker, a terminal, or Discord.

![Diagram of Drive ingestion and question answering](diagram-export-10-27-2025-12_39_39-PM.jpg)

## Features

- Walks Drive subfolders and extracts text from PDFs, Word files, spreadsheets, plain text, and exported Google Docs and Sheets.
- Answers questions through a Worker endpoint, an interactive CLI, or a Discord `/ask` command.

## How it works

The ingestion script splits extracted text into chunks, embeds them with Workers AI, and stores the vectors and text previews in Vectorize. The Worker retrieves matching previews, prioritizes files whose names match the question, and generates an answer from the retrieved text.

## Run it

You need a Cloudflare account with Workers AI and Vectorize, and a Google OAuth client with Drive API access. From the repository root:

```sh
npm ci
cp .env.example .env
cp .dev.vars.example .dev.vars
mkdir -p secrets
```

Fill in the values in [.env.example](.env.example) and [.dev.vars.example](.dev.vars.example) in your local copies. Save your downloaded Google OAuth client JSON at `secrets/drive-oauth.json`, and set `DRIVE_FOLDER_ID` in `.env`.

```sh
node scripts/authorize.mjs
npx wrangler vectorize create drive-index --dimensions=768 --metric=cosine
node scripts/ingest.mjs
npm run dev
```

In another terminal, run `node scripts/ask.mjs` or send a `POST /` with JSON such as `{"query":"Summarize the planning document"}`. For Discord setup, see the [bot README](bot/README.md).

## Project structure

- [src/index.js](src/index.js) handles Worker requests; [wrangler.jsonc](wrangler.jsonc) declares bindings.
- [scripts](scripts/) contains ingestion, authorization, and index inspection commands.
- [bot](bot/) registers and handles the Discord slash command.

## Limits

Vectorize stores truncated previews, so answers may omit text from the source documents. Filename lookup and the file listing scripts sample the index and may miss files or chunks. Cloud services require your own credentials and can incur usage costs.
