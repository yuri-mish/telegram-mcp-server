#!/usr/bin/env bash
# Встановлення telegram-mcp на чистий сервер Ubuntu одним запуском:
#
#   bash <(curl -fsSL https://raw.githubusercontent.com/yuri-mish/telegram-mcp-server/main/install.sh)
#
# Питає домен і дані Telegram, решту робить сам: Docker, nginx, сертифікат HTTPS,
# збірка, вхід у Telegram, запуск, ротація логів. Повторний запуск безпечний:
# уже зроблені кроки пропускаються, заповнені налаштування не перезаписуються.
set -euo pipefail

APP=telegram-mcp
PORT=6030
REPO_URL=https://github.com/yuri-mish/telegram-mcp-server.git
DIR="$HOME/$APP"
NGINX_TEMPLATE=deploy/nginx-tg.example.com.conf
TEMPLATE_DOMAIN=tg.example.com

say()  { printf '\n\033[36m==> %s\033[0m\n' "$*"; }
warn() { printf '\033[33m!!! %s\033[0m\n' "$*"; }
die()  { printf '\033[31mПомилка: %s\033[0m\n' "$*" >&2; exit 1; }
ask()  { local reply; read -rp "$1" reply </dev/tty; printf '%s' "$reply"; }
yes_no() { local a; a=$(ask "$1 [y/N]: "); [[ "$a" =~ ^[YyТт] ]]; }
# Docker без повторного входу: група docker щойно додана, sg підхоплює її одразу.
dock() { sg docker -c "$*"; }
env_get() { sed -n "s/^$1=//p" .env | head -1; }
env_set() { sed -i "s#^$1=.*#$1=$2#" .env; grep -q "^$1=" .env || printf '%s=%s\n' "$1" "$2" >> .env; }

# --- 0. Користувач -------------------------------------------------------------
if [ "$(id -u)" = 0 ]; then
  die "запустіть під звичайним користувачем, не під root. Створити його:
    adduser mcp && usermod -aG sudo mcp && su - mcp
і запустити цю команду ще раз."
fi
if [ "$(id -u)" != 1000 ]; then
  die "контейнер працює від користувача з id 1000, а ви — $(id -un) з id $(id -u).
Увійдіть під користувачем $(getent passwd 1000 | cut -d: -f1 || echo '(немає — створіть: sudo adduser mcp)') і запустіть ще раз."
fi
say "Потрібні права адміністратора (sudo) — для встановлення програм і nginx"
sudo -v

# --- 1. Питання ----------------------------------------------------------------
cat <<'TXT'

Домен — адреса, за якою claude.ai знайде сервер, напр. tg.mydomain.com.
Його A-запис у DNS уже має вказувати на IP цього сервера.
TXT
DOMAIN=$(ask "Домен: ")
DOMAIN=${DOMAIN#https://}; DOMAIN=${DOMAIN%%/*}
[[ "$DOMAIN" =~ ^[A-Za-z0-9.-]+\.[A-Za-z]{2,}$ ]] || die "«$DOMAIN» не схоже на домен."

DNS_IP=$(getent ahostsv4 "$DOMAIN" | awk 'NR==1{print $1}')
[ -n "$DNS_IP" ] || die "домен $DOMAIN ще не вказує на жоден IP. Додайте A-запис у DNS і зачекайте кілька хвилин."
if ! hostname -I | tr ' ' '\n' | grep -qx "$DNS_IP"; then
  warn "Домен вказує на $DNS_IP, а в цього сервера адреси: $(hostname -I)"
  warn "Якщо IP не цього сервера, сертифікат HTTPS не видасться."
  yes_no "Продовжити все одно?" || exit 1
fi

SEND=false
yes_no "Дозволити Claude надсилати повідомлення від вашого імені? (без цього — лише читання)" && SEND=true
EMAIL=$(ask "Email для сповіщень Let's Encrypt про сертифікат (Enter — без пошти): ")

# --- 2. Програми ---------------------------------------------------------------
say "Встановлюю Docker, nginx, certbot"
if ! command -v docker >/dev/null; then
  curl -fsSL https://get.docker.com | sudo sh
fi
sudo apt-get update -qq
sudo apt-get install -y -qq git nginx certbot python3-certbot-nginx openssl >/dev/null
id -nG | tr ' ' '\n' | grep -qx docker || sudo usermod -aG docker "$USER"
if command -v ufw >/dev/null && sudo ufw status | grep -q 'Status: active'; then
  sudo ufw allow 'Nginx Full' >/dev/null
fi

# --- 3. Код і налаштування -----------------------------------------------------
say "Код у $DIR"
if [ -d "$DIR/.git" ]; then
  git -C "$DIR" pull -q --ff-only
else
  git clone -q "$REPO_URL" "$DIR"
fi
cd "$DIR"
mkdir -p data logs
[ -f .env ] || cp .env.example .env
chmod 600 .env

env_set PUBLIC_URL "https://$DOMAIN"
env_set TELEGRAM_SEND_ENABLED "$SEND"
NEW_PASSWORD=
if [ -z "$(env_get OAUTH_PASSWORD)" ]; then
  NEW_PASSWORD=$(openssl rand -base64 24 | tr -dc 'A-HJ-NP-Za-km-z3-9' | cut -c1-20)
  env_set OAUTH_PASSWORD "$NEW_PASSWORD"
fi

# --- 4. Збірка і вхід у Telegram -----------------------------------------------
say "Збираю образ (кілька хвилин)"
dock "cd '$DIR' && docker compose --env-file /dev/null build -q"

if [ -z "$(env_get TELEGRAM_SESSION)" ]; then
  cat <<'TXT'

Вхід у Telegram. Знадобляться api_id і api_hash:
  https://my.telegram.org -> API development tools -> створити застосунок (назва будь-яка).
Потім прийде код у застосунок Telegram.
TXT
  dock "bash '$DIR/deploy/setup-telegram.sh'" </dev/tty
else
  say "Вхід у Telegram уже виконано — пропускаю"
fi

# --- 5. Запуск -----------------------------------------------------------------
say "Запускаю контейнер"
dock "cd '$DIR' && docker compose --env-file /dev/null up -d"
for _ in $(seq 1 30); do
  curl -fs "http://127.0.0.1:$PORT/healthz" >/dev/null && break
  sleep 1
done
curl -fs "http://127.0.0.1:$PORT/healthz" >/dev/null \
  || die "сервер не відповідає. Подивіться журнал: docker logs $APP --tail 50"

# --- 6. HTTPS ------------------------------------------------------------------
say "Сертифікат HTTPS і nginx для $DOMAIN"
if [ ! -d "/etc/letsencrypt/live/$DOMAIN" ]; then
  if [ -n "$EMAIL" ]; then MAIL_ARGS=(-m "$EMAIL"); else MAIL_ARGS=(--register-unsafely-without-email); fi
  sudo certbot certonly --nginx -d "$DOMAIN" --non-interactive --agree-tos "${MAIL_ARGS[@]}"
fi
sed "s/$TEMPLATE_DOMAIN/$DOMAIN/g" "$NGINX_TEMPLATE" | sudo tee "/etc/nginx/sites-available/$DOMAIN" >/dev/null
sudo ln -sf "/etc/nginx/sites-available/$DOMAIN" /etc/nginx/sites-enabled/
sudo nginx -t -q
sudo systemctl reload nginx

# --- 7. Ротація логів ----------------------------------------------------------
sed -e "s#/home/deploy/$APP#$DIR#g" -e "s/su deploy deploy/su $USER $(id -gn)/" "deploy/logrotate-$APP" \
  | sudo tee "/etc/logrotate.d/$APP" >/dev/null

# --- 8. Перевірка і підсумок ---------------------------------------------------
sleep 1
curl -fs "https://$DOMAIN/healthz" >/dev/null \
  || warn "https://$DOMAIN/healthz не відповідає — перевірте DNS і nginx (sudo nginx -t)."

cat <<TXT

$(printf '\033[32m')Готово.$(printf '\033[0m')

Підключення в claude.ai: Settings -> Connectors -> Add custom connector
  URL:    https://$DOMAIN/mcp
TXT
if [ -n "$NEW_PASSWORD" ]; then
  echo "  Пароль: $NEW_PASSWORD"
  echo "  (збережіть його; він також лежить у $DIR/.env, рядок OAUTH_PASSWORD)"
else
  echo "  Пароль: той, що вже записаний у $DIR/.env, рядок OAUTH_PASSWORD"
fi
[ "$SEND" = true ] && echo "  На сторінці входу поставте галочку, щоб дозволити надсилання."
cat <<TXT

Оновити пізніше:  bash <(curl -fsSL https://raw.githubusercontent.com/yuri-mish/telegram-mcp-server/main/install.sh)
Журнал:           docker logs $APP --tail 50
TXT
