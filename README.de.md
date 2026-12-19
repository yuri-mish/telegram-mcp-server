[Українська](README.md) · [English](README.en.md) · **Deutsch**

# telegram-mcp

Ein entfernter MCP-Server für Telegram: Lesen und auf Wunsch Senden von Nachrichten; Transport **Streamable HTTP**,
Autorisierung **OAuth 2.1** (dynamische Client-Registrierung + PKCE). Gedacht als eigener Connector in claude.ai.

**Für den eigenen Betrieb genügen der einfachste VPS (ab 1 GB RAM) und eine Domain oder Subdomain, die darauf zeigt.**
Die Installation ist ein einziger Befehl — siehe [Installation auf einem neuen Server](#installation-auf-einem-neuen-server).

## Funktionen

| Werkzeug | Zweck |
| --- | --- |
| `whoami` | Das Konto, unter dem der Server läuft (Sitzungsprüfung). |
| `list_folders` | Telegram-Ordner (Tabs): Namen und IDs. |
| `list_dialogs` | Chats, neueste zuerst; Filter: Ordner, Typ, Namensteil, Archiv. |
| `get_messages` | Verlauf eines Chats, Blättern über `before_id`. |
| `search_messages` | Suche in allen Chats oder in einem. |
| `get_media` | Anhang einer Nachricht: Fotos und kleine Bilder als Bild, alles andere als Link auf eine Datei im Speicher. Auch `get_messages` beschreibt Anhänge (`mediaInfo`). |
| `send_message` | Text senden (auch als Antwort). Standardmäßig aus. |
| `send_file`, `prepare_upload` | Foto oder Datei senden. Benötigt den Dateispeicher [file-api](https://github.com/yuri-mish/file-api-server) — siehe unten. |

`src/telegram/client.ts` enthält eine Positivliste von TL-Anfragen: Was nicht darauf steht, erreicht Telegram nie.
Bearbeiten, Löschen und Weiterleiten sind nicht implementiert.

### Senden

Einschalten: `TELEGRAM_SEND_ENABLED=true` setzen, Server neu starten, Connector neu verbinden und auf der Anmeldeseite
das Häkchen für das Senden setzen (OAuth-Scope `telegram:send`). Ohne das Häkchen, wie auch mit
älteren Tokens, sieht der Client `send_message` nicht.

- In den Connector-Einstellungen von claude.ai für `send_message` **jedes Mal fragen** lassen. Der Server kann nicht
  prüfen, ob der Besitzer das Senden bestätigt hat: Eine Aufforderung zum Senden kann auch aus einer fremden Nachricht stammen.
- `recipient` muss mit dem Namen des Chats `chat` übereinstimmen, sonst lehnt der Server ab: Die Rückfrage zeigt den echten Empfänger.
- Höchstens `TELEGRAM_SEND_MAX_PER_HOUR` Nachrichten pro Stunde (Standard 20, der Zähler beginnt beim Neustart neu).
  Dateien zählen zusammen mit Text.

### Dateien (optional)

Zum Senden von Fotos und Dateien braucht es einen Dateispeicher — [**file-api**](https://github.com/yuri-mish/file-api-server).
Das ist ein eigener Dienst mit eigener kurzer Installationsanleitung; er läuft auf demselben oder einem anderen Server.
Ohne ihn sendet der Server nur Text (`send_message`), alles andere funktioniert wie gewohnt.

Warum ein Speicher: Anhänge aus einem claude.ai-Chat erreichen den Connector nicht — claude.ai gibt sie an fremde
Server nicht weiter. Deshalb kommt die Datei zuerst in den Speicher, und `send_file` holt sie von dort und von nirgends sonst:

- **Sie selbst** laden die Datei im Kundenbereich des Speichers (`/v1/app`) hoch, klicken „Teilen“ und geben Claude den Link;
- **Claude selbst**, wenn die Datei dort liegt, wo es Befehle ausführt (Claude Code, Claude Desktop): `prepare_upload`
  liefert einen Einmal-Link, Claude lädt die Datei dorthin und sendet sie.

Anbinden, sobald file-api läuft:

1. Im Admin-Bereich des Speichers (`/v1/admin`) einen Bucket `telegram` für den Client `telegram-mcp` anlegen
   (kurze Aufbewahrung, z. B. 1 Tag) und für diesen Client einen Schlüssel ausstellen.
2. In die `.env` des Telegram-Servers eintragen und ihn neu starten (`docker restart telegram-mcp`):
   ```ini
   TELEGRAM_FILE_STORE_URL=https://files.example.org
   TELEGRAM_FILE_STORE_KEY=<Schlüssel aus Schritt 1>
   ```
   Nur mit der Adresse funktionieren „Teilen“-Links; der Schlüssel ergänzt `prepare_upload`.
3. Den Connector in claude.ai neu verbinden — `send_file` und `prepare_upload` erscheinen.

### Anhänge (`get_media`)

`get_messages` und `search_messages` beschreiben Anhänge im Feld `mediaInfo`: Art (`photo`, `document`, `video`,
`voice`, `sticker`, `gif`…), MIME-Typ, Größe, Dateiname, Dauer und bei Alben eine gemeinsame `groupedId`. Die Datei
selbst liefert `get_media`:

- ein Foto als Bild, mit höchstens 1280 px an der längeren Seite;
- ein Bilddokument (JPEG, PNG, WebP) bis `TELEGRAM_MEDIA_INLINE_MAX_BYTES` (standardmäßig 1,5 MB) als Bild, ein größeres als Vorschau;
- alles andere und alles mit `as_link: true` legt der Server in den Speicher-Bucket (denselben wie `prepare_upload`;
  Dateien bleiben einen Tag) und gibt `file_id` und einen signierten Link zurück. Benötigt `TELEGRAM_FILE_STORE_URL` und `TELEGRAM_FILE_STORE_KEY`.

Dateien über `TELEGRAM_MEDIA_MAX_BYTES` (standardmäßig 20 MB) lädt der Server nicht herunter.

## Protokollierung

Eine JSON-Zeile pro Ereignis, nach stdout und, falls `LOG_FILE` gesetzt ist, in eine Datei. Auf dem Server ist das
`~/telegram-mcp/logs/out.jsonl`: Das Journal von `docker logs` geht bei jedem Container-Update verloren, die Datei nicht.

Feste Felder: `time` (ISO 8601), `level` (Text), `msg`, `module`, `service`, `version`, `commit`, `env`, `pid`, `host`.

`version` zählt selbst hoch: `<major.minor aus package.json>.<Anzahl Commits>` (`src/version.ts`; auf dem Server setzt sie der Hook).

**Nachverfolgung.** `traceId` stammt aus dem eingehenden Header (`traceparent`, sonst `x-request-id` / `x-trace-id`)
oder wird erzeugt. Sie liegt in `AsyncLocalStorage` und landet automatisch in jeder Logzeile — von der HTTP-Anfrage
über den Werkzeugaufruf bis zur MTProto-Anfrage. Antworten enthalten `x-trace-id` und `x-request-id`.
Verschachtelte Operationen haben `spanId` / `parentSpanId`.

Jede Operation (`op`) protokolliert `phase: start` (auf `debug`) und `phase: end` mit `outcome` und `durationMs`.
Fehler mit `err.type`, `err.message`, `err.stack`.

**Level** kommt aus `LOG_LEVEL` (`trace`…`silent`), ohne Codeänderung.

**Nie im Log:** Tokens, der Session-String, `api_hash`, Passwörter, Telefonnummern und Nachrichtentexte.
Geheimnisse erscheinen als `tokenFp`/`sessionFp` — ein kurzer, nicht umkehrbarer Fingerabdruck, der Werte unterscheidet,
ohne sie preiszugeben (`src/logging/redact.ts`).

Beispielzeile:

```json
{"level":"info","time":"2026-12-17T07:46:28.052Z","service":"telegram-mcp","module":"auth.store",
 "traceId":"1bd77e5a7cdf42d5b6da5a981b25d686","requestId":"c23f76f4c10e46fd","spanId":"c23f76f4c10e46fd",
 "op":"auth.token.issue","kind":"access","tokenFp":"d2114658ccca","msg":"token issued"}
```

Rotation — `/etc/logrotate.d/telegram-mcp` (Vorlage in `deploy/`): 50 MB pro Datei, 7 Archive, gzip.
Erfolgreiche `/healthz`-Anfragen werden auf `debug` geschrieben, da Docker alle 30 Sekunden eine stellt.

Bequem ansehen: `tail -f logs/out.jsonl | jq -c 'select(.level!="debug")'`
oder eine einzelne Spur: `jq -c 'select(.traceId=="<id>")' logs/out.jsonl`.

## Autorisierung

Der Server ist zugleich Ressource und Autorisierungsserver:

- `/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server` — Metadaten;
- `/register` — dynamische Client-Registrierung (claude.ai registriert sich selbst);
- `/authorize` → `/login` — die Seite, auf der Sie `OAUTH_PASSWORD` eingeben und den Zugriff bestätigen;
- `/token` — Tausch Code gegen Tokens (PKCE S256 Pflicht), Rotation des Refresh-Tokens;
- `/revoke` — Widerruf.

Tokens liegen auf der Festplatte **nur als sha256** (`data/oauth-state.json`, Modus 0600). Nach 5 falschen
Passworteingaben wird die Anmeldung für 10 Minuten gesperrt. Das eingegebene Passwort wird an den Rändern gekürzt —
beim Einfügen aus einem Passwortmanager kommt oft ein Leerzeichen mit.

claude.ai registriert sich als vertraulicher Client (`client_secret_post`). Das `client_secret` wird
**ohne Ablauf** ausgestellt (`clientSecretExpirySeconds: 0`): Die SDK-üblichen 30 Tage würden den Connector
nach einem Monat stillschweigend trennen. Einen Client widerrufen: seinen Eintrag aus `data/oauth-state.json`
löschen und den Container neu starten.

OAuth-Fehlermeldungen dürfen nur ASCII enthalten: Das SDK schreibt sie in den Header `WWW-Authenticate`,
und Nicht-ASCII-Text macht daraus eine 500. Texte der Anmeldeseite laufen getrennt über `LoginError`.

## Einstellungen

Umgebungsvariablen — siehe `.env.example`. Pflicht: `PUBLIC_URL`, `TELEGRAM_API_ID`, `TELEGRAM_API_HASH`,
`TELEGRAM_SESSION`, `OAUTH_PASSWORD`.

## Anmeldung bei Telegram

`api_id` / `api_hash` gibt es auf https://my.telegram.org.

```bash
TELEGRAM_API_ID=... TELEGRAM_API_HASH=... npm run login
```

Das Skript fragt nach Telefonnummer, Code aus Telegram und ggf. dem 2FA-Passwort und gibt dann den `session string` aus.
Es schreibt nichts auf die Festplatte — den String tragen Sie selbst als `TELEGRAM_SESSION` in `.env` ein.
Er gewährt vollen Zugriff auf das Konto; bewahren Sie ihn wie ein Passwort auf.

## Entwicklung in VSCode

```bash
npm ci
cp .env.example .env.local      # eigene Werte eintragen
npm run login                   # eigene Telegram-Sitzung für lokales Arbeiten
npm run dev                     # http://localhost:6030, Neustart bei Dateiänderungen
```

Für lokales Arbeiten genügen in `.env.local` `PUBLIC_URL=http://localhost:6030`
und `LOG_PRETTY=true` — die Logs werden dann lesbar statt JSON-Zeilen.
Telegram erlaubt mehrere parallele Sitzungen, die lokale trennt also die des Servers nicht.

**F5** startet den Server im Debugger (Konfigurationen in `.vscode/launch.json`).
**Strg+Umschalt+B** prüft die Typen. Der Rest steht in der Befehlspalette unter „Tasks: Run Task“:
Deploy, Live-Logs des Servers, Serverstatus.

## Installation auf einem neuen Server

Was Sie brauchen:

- den einfachsten VPS mit Ubuntu 22.04 / 24.04, ab 1 GB RAM;
- eine Domain oder Subdomain, die auf die IP des Servers zeigt;
- Telegram-`api_id` und `api_hash`: https://my.telegram.org → *API development tools* → App anlegen (Name beliebig);
- ein Telefon mit diesem Telegram-Konto — dorthin kommt der Anmeldecode.

> **Wichtig.** Der Server läuft unter einer vollwertigen Sitzung Ihres Telegram-Kontos. Wer Zugang zum Server
> hat oder das Anmeldepasswort des Connectors kennt, liest Ihre Chats (und schreibt bei eingeschaltetem Senden
> in Ihrem Namen). Installieren Sie ihn nur auf einem Server, den Sie selbst verwalten.

Melden Sie sich auf dem Server als normaler Benutzer an (nicht root — gibt es nur root, sagt das Skript, was zu tun ist)
und führen Sie aus:

```bash
bash <(curl -fsSL https://github.com/yuri-mish/telegram-mcp-server/raw/main/install.sh)
```

Das Skript fragt nach Domain, `api_id` / `api_hash` und dem Telegram-Anmeldecode und erledigt den Rest selbst.
Am Ende zeigt es Connector-Adresse und Passwort — diese in claude.ai eintragen: **Settings → Connectors → Add custom connector**.

Derselbe Befehl erneut ausgeführt aktualisiert den Server auf die neueste Version; die Einstellungen bleiben erhalten.

## Automatischer Deploy per `git push`

So wird der Server des Autors aktualisiert; für den eigenen Server optional. Ein Deploy ist ein normales `git push`.
Auf dem Server liegt ein Bare-Repository `~/repos/telegram-mcp.git` mit einem `post-receive`-Hook:

```bash
npm run deploy        # typecheck -> git push deploy main
```

Auf dem eigenen Server einrichten (nach der Installation):

```bash
# auf dem Server
git init --bare ~/repos/telegram-mcp.git
cp ~/telegram-mcp/deploy/post-receive ~/repos/telegram-mcp.git/hooks/
chmod +x ~/repos/telegram-mcp.git/hooks/post-receive
nano ~/repos/telegram-mcp.git/hooks/post-receive     # eigene GIT_REPO, WORK und HEALTH_URL
# auf dem Arbeitsrechner
git remote add deploy <benutzer>@<server>:repos/telegram-mcp.git
```

Der Hook checkt den Code nach `~/telegram-mcp` aus, baut das Image `telegram-mcp:<sha>`, ersetzt den Container
und prüft `/healthz`. Schlägt die Prüfung fehl, **kehrt er automatisch zum vorherigen Commit zurück**;
dessen Image bleibt erhalten, neu bauen ist nicht nötig. Die laufende Version steht in `.deployed-sha`.

Der Container (`docker-compose.yml`) läuft als uid 1000, mit schreibgeschütztem Dateisystem und ohne Privilegien.
Vom Host sieht er nur `.env` (lesend), `data/` (OAuth-Tokens) und `logs/`. Port 6030 ist nur auf 127.0.0.1 offen.
Diese drei Pfade verfolgt git nicht, ein Deploy berührt sie also nicht.

Nach einer Änderung an `.env` genügt `npm run server:restart`. `docker compose`-Befehle immer
mit `--env-file /dev/null` ausführen, sonst liest compose `.env` selbst und gibt Teile von Werten mit `$` aus.

Der Hook selbst wird per Push nicht aktualisiert — nach einer Änderung an `deploy/post-receive` kopieren:

```bash
scp deploy/post-receive <server>:repos/telegram-mcp.git/hooks/post-receive
```

Nützlich:

```bash
npm run server:status    # Containerstatus + healthz
npm run server:logs      # Live-Logs
npm run server:restart   # Neustart ohne Deploy
```

## Hinweis zu GramJS

Das Paket `telegram` (GramJS) wurde archiviert; die Entwicklung geht im kompatiblen Fork `teleproto` weiter.
Der Code nutzt nur `TelegramClient`, `StringSession` und `Api` — ein Wechsel bedeutet nur andere Imports.
