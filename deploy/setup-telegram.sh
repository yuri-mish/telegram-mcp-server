#!/usr/bin/env bash
# Одноразове налаштування доступу до Telegram.
# Запитує api_id/api_hash, виконує вхід (код вводите ви) і кладе session string у .env.
set -euo pipefail

cd "$(dirname "$0")/.."
ENV_FILE=.env
[ -f "$ENV_FILE" ] || { echo "Немає файлу .env"; exit 1; }

set_env() {
  local key=$1 value=$2
  if grep -q "^${key}=" "$ENV_FILE"; then
    python3 - "$ENV_FILE" "$key" "$value" <<'PY'
import sys
path, key, value = sys.argv[1], sys.argv[2], sys.argv[3]
lines = open(path, encoding='utf-8').read().splitlines(keepends=True)
out = []
for line in lines:
    out.append(f'{key}={value}\n' if line.startswith(f'{key}=') else line)
open(path, 'w', encoding='utf-8').writelines(out)
PY
  else
    printf '%s=%s\n' "$key" "$value" >> "$ENV_FILE"
  fi
}

read -rp 'TELEGRAM_API_ID: ' API_ID
read -rsp 'TELEGRAM_API_HASH (вводиться приховано): ' API_HASH; echo

[ -n "$API_ID" ] && [ -n "$API_HASH" ] || { echo 'api_id та api_hash обовʼязкові'; exit 1; }

set_env TELEGRAM_API_ID "$API_ID"
set_env TELEGRAM_API_HASH "$API_HASH"
chmod 600 "$ENV_FILE"

SESSION_FILE=$(mktemp -p "$PWD/data" session.XXXXXX)
chmod 600 "$SESSION_FILE"
trap 'rm -f "$SESSION_FILE"' EXIT

echo
echo '--- Вхід у Telegram (код прийде у застосунок Telegram) ---'
TELEGRAM_API_ID="$API_ID" TELEGRAM_API_HASH="$API_HASH" SESSION_OUT="/data/$(basename "$SESSION_FILE")" \
  docker compose --env-file /dev/null run --rm --no-deps -e TELEGRAM_API_ID -e TELEGRAM_API_HASH -e SESSION_OUT \
  telegram-mcp node dist/scripts/login.js

[ -s "$SESSION_FILE" ] || { echo 'Session string не отримано — вхід не завершився.'; exit 1; }
set_env TELEGRAM_SESSION "$(cat "$SESSION_FILE")"
chmod 600 "$ENV_FILE"

echo
echo 'Готово: api_id, api_hash і TELEGRAM_SESSION записані у .env (0600).'
echo 'Щоб сервер їх підхопив: docker restart telegram-mcp'
