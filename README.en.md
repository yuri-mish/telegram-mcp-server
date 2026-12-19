[Українська](README.md) · **English** · [Deutsch](README.de.md)

# telegram-mcp

A remote MCP server for Telegram: reading and, optionally, sending messages; **Streamable HTTP** transport,
**OAuth 2.1** authorization (dynamic client registration + PKCE). Built to be connected as a custom connector in claude.ai.

**To run your own, all you need is the cheapest VPS (1 GB of RAM or more) and a domain or subdomain pointing to it.**
It installs with one command — see [Installing on a new server](#installing-on-a-new-server).

## What it can do

| Tool | Purpose |
| --- | --- |
| `whoami` | The account the server runs as (session check). |
| `list_folders` | Telegram folders (tabs): names and ids. |
| `list_dialogs` | Chats, newest first; filters: folder, type, name substring, archive. |
| `get_messages` | History of one chat, paged with `before_id`. |
| `search_messages` | Search across all chats or within one. |
| `get_media` | A message's attachment: photos and small images come back as images, anything else as a link to a file in the store. `get_messages` also describes attachments (`mediaInfo`). |
| `send_message` | Send text (optionally as a reply). Disabled by default. |
| `send_file`, `prepare_upload` | Send a photo or a file. Requires the [file-api](https://github.com/yuri-mish/file-api-server) file store — see below. |

`src/telegram/client.ts` holds an allow list of TL requests: anything not on it never reaches Telegram.
Editing, deleting and forwarding are not implemented.

### Sending

To enable: set `TELEGRAM_SEND_ENABLED=true`, restart the server, reconnect the connector and tick
the "allow sending" checkbox on the login page (OAuth scope `telegram:send`). Without it,
as with older tokens, the client does not see `send_message`.

- In the claude.ai connector settings, keep `send_message` on **ask every time**. The server cannot tell
  whether the owner approved a send: an instruction to send something may come from someone else's message.
- `recipient` must match the name of chat `chat`, otherwise the server refuses: the permission prompt shows the real recipient.
- At most `TELEGRAM_SEND_MAX_PER_HOUR` messages per hour (20 by default; the counter resets on restart).
  Files count together with text.

### Files (optional)

Sending photos and files needs a file store — [**file-api**](https://github.com/yuri-mish/file-api-server).
It is a separate service with its own short install guide; it can live on the same server or another one.
Without it the server sends text only (`send_message`); everything else works as usual.

Why a store: the connector does not receive attachments from a claude.ai chat — claude.ai does not pass them
to third-party servers. So the file goes into the store first, and `send_file` takes it from there and nowhere else:

- **you** upload the file in the store's dashboard (`/v1/app`), press "Share" and give the link to Claude;
- **Claude itself**, if the file is where it runs commands (Claude Code, Claude Desktop): `prepare_upload`
  returns a one-time link, Claude uploads the file there and sends it.

To connect, once file-api is running:

1. In the store's admin page (`/v1/admin`) create a bucket `telegram` for client `telegram-mcp`
   (short retention, e.g. 1 day) and issue a key for that client.
2. Add to the telegram server's `.env` and restart it (`docker restart telegram-mcp`):
   ```ini
   TELEGRAM_FILE_STORE_URL=https://files.example.org
   TELEGRAM_FILE_STORE_KEY=<key from step 1>
   ```
   With the URL alone, "Share" links work; the key adds `prepare_upload`.
3. Reconnect the connector in claude.ai — `send_file` and `prepare_upload` appear.

### Attachments (`get_media`)

`get_messages` and `search_messages` describe attachments in a `mediaInfo` field: kind (`photo`, `document`, `video`,
`voice`, `sticker`, `gif`…), mime type, size, file name, duration and, for albums, a shared `groupedId`. `get_media`
returns the file itself:

- a photo as an image, at up to 1280 px on the longer side;
- an image document (JPEG, PNG, WebP) up to `TELEGRAM_MEDIA_INLINE_MAX_BYTES` (1.5 MB by default) as an image, a larger one as a preview;
- anything else, and anything with `as_link: true`, is put into the store bucket (the one `prepare_upload` uses; files
  live one day) and returned as a `file_id` with a signed link. Needs `TELEGRAM_FILE_STORE_URL` and `TELEGRAM_FILE_STORE_KEY`.

Files larger than `TELEGRAM_MEDIA_MAX_BYTES` (20 MB by default) are not downloaded.

## Logging

One JSON line per event, to stdout and, if `LOG_FILE` is set, to a file. On the server that is
`~/telegram-mcp/logs/out.jsonl`: the `docker logs` journal is lost on every container update, the file is not.

Stable fields: `time` (ISO 8601), `level` (text), `msg`, `module`, `service`, `version`, `commit`, `env`, `pid`, `host`.

`version` grows by itself: `<major.minor from package.json>.<commit count>` (`src/version.ts`; on the server the hook bakes it in).

**Tracing.** `traceId` comes from the incoming header (`traceparent`, otherwise `x-request-id` / `x-trace-id`)
or is generated. It lives in `AsyncLocalStorage` and lands in every log line automatically — from the HTTP request
through the tool call to the MTProto request. Responses carry `x-trace-id` and `x-request-id`.
Nested operations have `spanId` / `parentSpanId`.

Every operation (`op`) logs `phase: start` (at `debug`) and `phase: end` with `outcome` and `durationMs`.
Errors include `err.type`, `err.message`, `err.stack`.

**Level** comes from `LOG_LEVEL` (`trace`…`silent`), no code changes needed.

**Never logged:** tokens, the session string, `api_hash`, passwords, phone numbers and message text.
Secrets appear as `tokenFp`/`sessionFp` — a short irreversible fingerprint that tells values apart without revealing them
(`src/logging/redact.ts`).

Sample line:

```json
{"level":"info","time":"2026-12-17T07:46:28.052Z","service":"telegram-mcp","module":"auth.store",
 "traceId":"1bd77e5a7cdf42d5b6da5a981b25d686","requestId":"c23f76f4c10e46fd","spanId":"c23f76f4c10e46fd",
 "op":"auth.token.issue","kind":"access","tokenFp":"d2114658ccca","msg":"token issued"}
```

Rotation — `/etc/logrotate.d/telegram-mcp` (template in `deploy/`): 50 MB per file, 7 archives, gzip.
Successful `/healthz` requests are logged at `debug`, since Docker makes one every 30 seconds.

Handy viewing: `tail -f logs/out.jsonl | jq -c 'select(.level!="debug")'`
or a single trace: `jq -c 'select(.traceId=="<id>")' logs/out.jsonl`.

## Authorization

The server is both the resource and the authorization server:

- `/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server` — metadata;
- `/register` — dynamic client registration (claude.ai registers itself);
- `/authorize` → `/login` — the page where you enter `OAUTH_PASSWORD` and approve access;
- `/token` — code-for-token exchange (PKCE S256 required), refresh token rotation;
- `/revoke` — revocation.

Tokens are stored on disk **only as sha256** (`data/oauth-state.json`, mode 0600). After 5 failed
password attempts login is locked for 10 minutes. The entered password is trimmed — pasting from a password
manager often brings a stray space.

claude.ai registers as a confidential client (`client_secret_post`). The `client_secret` is issued
**without expiry** (`clientSecretExpirySeconds: 0`): the SDK default of 30 days would silently drop the connector
after a month. To revoke a client, delete its entry from `data/oauth-state.json` and restart the container.

OAuth error messages must be ASCII only: the SDK puts them in the `WWW-Authenticate` header,
and non-ASCII text there turns the response into a 500. Login page texts go separately, via `LoginError`.

## Configuration

Environment variables — see `.env.example`. Required: `PUBLIC_URL`, `TELEGRAM_API_ID`, `TELEGRAM_API_HASH`,
`TELEGRAM_SESSION`, `OAUTH_PASSWORD`.

## Logging in to Telegram

`api_id` / `api_hash` come from https://my.telegram.org.

```bash
TELEGRAM_API_ID=... TELEGRAM_API_HASH=... npm run login
```

The script asks for the phone number, the code from Telegram and, if needed, the 2FA password, then prints the `session string`.
It writes nothing to disk — you put the string into `.env` as `TELEGRAM_SESSION` yourself.
This string gives full access to the account; keep it like a password.

## Development in VSCode

```bash
npm ci
cp .env.example .env.local      # fill in your values
npm run login                   # a separate Telegram session for local work
npm run dev                     # http://localhost:6030, restarts on file changes
```

For local work `.env.local` needs just `PUBLIC_URL=http://localhost:6030`
and `LOG_PRETTY=true` — logs become readable instead of JSON lines.
Telegram allows several parallel sessions, so the local one does not break the server's.

**F5** starts the server under the debugger (configurations in `.vscode/launch.json`).
**Ctrl+Shift+B** checks types. The rest is in the command palette, "Tasks: Run Task":
deploy, live server logs, server status.

## Installing on a new server

What you need:

- the cheapest VPS with Ubuntu 22.04 / 24.04, 1 GB of RAM or more;
- a domain or subdomain pointing to the server's IP;
- Telegram `api_id` and `api_hash`: https://my.telegram.org → *API development tools* → create an app (any name);
- a phone with this Telegram account — the login code arrives there.

> **Important.** The server runs under a full session of your Telegram account. Anyone with access
> to the server or the connector's login password can read your chats (and, with sending enabled, write
> on your behalf). Install it only on a server you control yourself.

Log in to the server as a regular user (not root — if there is only root, the script tells you what to do)
and run:

```bash
bash <(curl -fsSL https://github.com/yuri-mish/telegram-mcp-server/raw/main/install.sh)
```

The script asks for the domain, `api_id` / `api_hash` and the Telegram login code, and does the rest itself.
At the end it shows the connector URL and password — enter them in claude.ai: **Settings → Connectors → Add custom connector**.

Running the same command again updates the server to the latest version; settings are kept.

## Automatic deploy with `git push`

This is how the author's server is updated; optional for your own. A deploy is a plain `git push`.
The server has a bare repository `~/repos/telegram-mcp.git` with a `post-receive` hook:

```bash
npm run deploy        # typecheck -> git push deploy main
```

To set this up on your server (after installing):

```bash
# on the server
git init --bare ~/repos/telegram-mcp.git
cp ~/telegram-mcp/deploy/post-receive ~/repos/telegram-mcp.git/hooks/
chmod +x ~/repos/telegram-mcp.git/hooks/post-receive
nano ~/repos/telegram-mcp.git/hooks/post-receive     # set your own GIT_REPO, WORK and HEALTH_URL
# on your workstation
git remote add deploy <user>@<server>:repos/telegram-mcp.git
```

The hook checks the code out to `~/telegram-mcp`, builds the image `telegram-mcp:<sha>`, replaces the container
and checks `/healthz`. If the check fails it **rolls back to the previous commit automatically**;
that image is kept, so nothing needs rebuilding. The deployed version is in `.deployed-sha`.

The container (`docker-compose.yml`) runs as uid 1000, with a read-only file system and no privileges.
From the host it sees only `.env` (read-only), `data/` (OAuth tokens) and `logs/`. Port 6030 is open on 127.0.0.1 only.
These three paths are not tracked by git, so deploys never touch them.

After changing `.env`, `npm run server:restart` is enough. Run `docker compose` commands
with `--env-file /dev/null`, otherwise compose reads `.env` itself and prints fragments of values containing `$`.

The hook itself is not updated by a push — after changing `deploy/post-receive`, copy it:

```bash
scp deploy/post-receive <server>:repos/telegram-mcp.git/hooks/post-receive
```

Useful:

```bash
npm run server:status    # container state + healthz
npm run server:logs      # live logs
npm run server:restart   # restart without deploying
```

## A note on GramJS

The `telegram` package (GramJS) has been archived; development continues in the compatible fork `teleproto`.
The code uses only `TelegramClient`, `StringSession` and `Api` — switching means replacing the imports.
