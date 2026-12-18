# telegram-mcp

Віддалений MCP-сервер для Telegram: читання і, за бажанням, надсилання тексту; транспорт **Streamable HTTP**, авторизація **OAuth 2.1**
(динамічна реєстрація клієнта + PKCE). Призначений для підключення як власний конектор у claude.ai.

**Щоб поставити собі, потрібні лише найпростіший VPS (від 1 ГБ пам'яті) і домен або піддомен, що на нього вказує.**
Решту — Docker, HTTPS, підключення до claude.ai — покроково описано в розділі [«Встановлення на новий сервер»](#встановлення-на-новий-сервер).

## Що вміє

| Інструмент | Призначення |
| --- | --- |
| `whoami` | Профіль акаунта, під яким працює сервер (перевірка сесії). |
| `list_folders` | Папки (вкладки) Telegram: назви та id. |
| `list_dialogs` | Діалоги від найсвіжіших; фільтри: папка, тип, підрядок у назві, архів. |
| `get_messages` | Історія конкретного чату з гортанням через `before_id`. |
| `search_messages` | Пошук по всіх чатах або в межах одного. |
| `send_message` | Надіслати текст (можна відповіддю на повідомлення). Типово вимкнено. |
| `send_file` | Надіслати фото чи файл зі сховища: за посиланням або за `file_id`. Вмикається разом із `send_message`. |
| `prepare_upload` | Одноразове посилання, щоб Claude сам залив файл зі свого диска у сховище. Потрібен `TELEGRAM_FILE_STORE_KEY`. |

У `src/telegram/client.ts` є білий список TL-запитів: усе, чого в ньому немає, не доходить до Telegram.
Редагування, видалення й пересилання не реалізовані.

### Надсилання

Щоб увімкнути: `TELEGRAM_SEND_ENABLED=true`, перезапустити сервер, перепідключити конектор і на сторінці входу
поставити галочку «Дозволити також надсилати повідомлення» (OAuth-область `telegram:send`). Без неї, як і зі старими
токенами, `send_message` клієнту не видно.

- У налаштуваннях конектора в claude.ai залиште для `send_message` запит дозволу **щоразу**. Сервер не може
  перевірити, чи підтвердив надсилання власник: вказівку надіслати щось може містити й чуже повідомлення.
- `recipient` мусить збігатися з назвою чату `chat`, інакше сервер відмовляє: у запиті дозволу видно справжнього отримувача.
- Не більше `TELEGRAM_SEND_MAX_PER_HOUR` повідомлень на годину (типово 20, лічильник скидається з перезапуском).
  Файли рахуються разом із текстом.

### Файли

`send_file` бере файл **лише** за посиланням із файлового сховища `TELEGRAM_FILE_STORE_URL`
(типово `https://files.example.com`, кнопка «Поділитися» дає `/v1/s/<id>`; підписані `/v1/d/<токен>` теж підходять).
Інших адрес сервер не завантажує, переадресацій не виконує: так його не вийде використати, щоб дістатися
внутрішніх сервісів чи надіслати довільний файл з інтернету.

Вкладення з чату Claude конектор отримати не може — claude.ai їх стороннім серверам не передає.
Тому файл спершу кладеться у сховище, одним із двох способів:

1. **Власник сам** — через кабінет `files.example.com/v1/app`, кнопка «Поділитися», посилання дає Claude (`url`).
2. **Claude сам**, якщо файл є там, де він виконує команди (Claude Code, Claude Desktop): `prepare_upload` →
   `curl -sS --fail -T <файл> '<upload_url>'` → `send_file` з `file_id`.

Для другого способу в file-api заведено бакет `telegram` (клієнт `telegram-mcp`, файли живуть 1 день,
квота 1 ГБ, до 20 МБ на файл) і ключ клієнта — він лежить у `.env` сервера як `TELEGRAM_FILE_STORE_KEY`.
`upload_url` одноразовий, діє годину і дозволяє залити лише цей один файл. За `file_id` сервер просить
у сховища підписане посилання на 5 хвилин — сховище видає його лише на файли клієнта `telegram-mcp`.

- Розмір — до `TELEGRAM_FILE_MAX_MB` (типово 20, як і ліміт аплоаду в nginx сховища); файл тримається в пам'яті.
- JPEG і PNG до 10 МБ ідуть як фото (Telegram їх стискає), решта і все з `as_document: true` — файлом без стиснення.
  Медіа збирається вручну (`InputMediaUploaded*`), бо GramJS для картинок знімає `forceFile`.
- Файл в архіві сховища (відповідь 202) не надсилається: сховище починає відновлення, повторити за хвилину.
- У логах — відбиток посилання (`linkFp`), тип, розмір і вид; ім'я файлу, підпис і саме посилання не пишуться.

## Логування

Один рядок JSON на подію, у stdout і, якщо задано `LOG_FILE`, у файл. На сервері це
`~/telegram-mcp/logs/out.jsonl`: журнал `docker logs` зникає при кожному оновленні контейнера, файл — ні.

Стабільні поля: `time` (ISO 8601), `level` (текст), `msg`, `module`, `service`, `version`, `commit`, `env`, `pid`, `host`.

`version` росте сама: `<major.minor з package.json>.<кількість комітів>` (`src/version.ts`, на сервері вшиває хук).

**Відстеження.** `traceId` береться з вхідного заголовка (`traceparent`, інакше `x-request-id` / `x-trace-id`),
інакше генерується. Він живе в `AsyncLocalStorage` і автоматично потрапляє в кожен рядок логу — від HTTP-запиту
через виклик інструмента до запиту в MTProto. У відповіді повертаються `x-trace-id` і `x-request-id`.
Вкладені операції мають `spanId` / `parentSpanId`.

Кожна операція (`op`) логує `phase: start` (на рівні `debug`) і `phase: end` з `outcome` та `durationMs`.
Помилки — з `err.type`, `err.message`, `err.stack`.

**Рівень** — зі змінної `LOG_LEVEL` (`trace`…`silent`), без змін у коді.

**Що в логи не потрапляє:** токени, `session string`, `api_hash`, паролі, номери телефонів і текст повідомлень.
Секрети у вигляді `tokenFp`/`sessionFp` — короткий необоротний відбиток, щоб розрізняти значення, не розкриваючи їх
(`src/logging/redact.ts`).

Приклад рядка:

```json
{"level":"info","time":"2026-12-17T07:46:28.052Z","service":"telegram-mcp","module":"auth.store",
 "traceId":"1bd77e5a7cdf42d5b6da5a981b25d686","requestId":"c23f76f4c10e46fd","spanId":"c23f76f4c10e46fd",
 "op":"auth.token.issue","kind":"access","tokenFp":"d2114658ccca","msg":"token issued"}
```

Ротація — `/etc/logrotate.d/telegram-mcp` (зразок у `deploy/`): 50 МБ на файл, 7 архівів, gzip.
Успішні запити `/healthz` пишуться на рівні `debug`, бо Docker робить їх кожні 30 секунд.

Зручний перегляд: `tail -f logs/out.jsonl | jq -c 'select(.level!="debug")'`
або вибірка одного трасування: `jq -c 'select(.traceId=="<id>")' logs/out.jsonl`.

## Авторизація

Сервер є і ресурсом, і сервером авторизації:

- `/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server` — метадані;
- `/register` — динамічна реєстрація клієнта (claude.ai реєструється сам);
- `/authorize` → `/login` — сторінка, де ви вводите `OAUTH_PASSWORD` і підтверджуєте доступ;
- `/token` — обмін коду на токени (PKCE S256 обов'язковий), ротація refresh-токена;
- `/revoke` — відкликання.

Токени на диску зберігаються **лише як sha256** (`data/oauth-state.json`, режим 0600). Після 5 невдалих
спроб пароля вхід блокується на 10 хвилин. Введений пароль обрізається по краях — вставка з менеджера
паролів часто тягне зайвий пробіл.

claude.ai реєструється як конфіденційний клієнт (`client_secret_post`). `client_secret` видається
**без терміну дії** (`clientSecretExpirySeconds: 0`): типові для SDK 30 днів означали б, що конектор
мовчки відвалиться через місяць. Відкликати клієнта — видалити його запис із `data/oauth-state.json`
і перезапустити контейнер.

Повідомлення помилок OAuth мають бути лише ASCII: SDK кладе їх у заголовок `WWW-Authenticate`,
і кирилиця там валить відповідь у 500. Тексти для сторінки входу йдуть окремо, через `LoginError`.

## Налаштування

Змінні середовища — див. `.env.example`. Обов'язкові: `PUBLIC_URL`, `TELEGRAM_API_ID`, `TELEGRAM_API_HASH`,
`TELEGRAM_SESSION`, `OAUTH_PASSWORD`.

## Вхід у Telegram

`api_id` / `api_hash` беруться на https://my.telegram.org.

```bash
TELEGRAM_API_ID=... TELEGRAM_API_HASH=... npm run login
```

Скрипт запитає номер, код із Telegram і, за потреби, пароль 2FA, після чого надрукує `session string`.
Нічого не записує на диск — рядок ви самі кладете у `.env` як `TELEGRAM_SESSION`.
Цей рядок дає повний доступ до акаунта; зберігайте його як пароль.

## Розробка у VSCode

```bash
npm ci
cp .env.example .env.local      # заповнити своїми значеннями
npm run login                   # окрема сесія Telegram для локальної роботи
npm run dev                     # http://localhost:6030, автоперезапуск при зміні файлів
```

Для локальної роботи у `.env.local` досить поставити `PUBLIC_URL=http://localhost:6030`
і `LOG_PRETTY=true` — логи стануть читабельними замість JSON-рядків.
Телеграм дозволяє кілька паралельних сесій, тож локальна сесія не розриває серверну.

**F5** запускає сервер під відлагоджувачем (конфігурації у `.vscode/launch.json`).
**Ctrl+Shift+B** перевіряє типи. Решта — у палітрі команд, «Tasks: Run Task»:
розгортання, логи сервера наживо, стан сервера.

## Встановлення на новий сервер

Покроково, від чистого сервера до підключеного конектора. Приклади — для Ubuntu 22.04 / 24.04,
усі команди виконуються на сервері.

**У налаштуваннях домен вписується лише один раз — у `.env`, рядок `PUBLIC_URL`.** Але він має
збігатися всюди, де потрібен. Приклад: ви вибрали домен `tg.example.org`, а IP вашого сервера — `203.0.113.10`:

| Де | Що там має бути | Хто це робить |
| --- | --- | --- |
| DNS (там, де куплено домен) | A-запис: `tg.example.org` → `203.0.113.10` | ви, до встановлення |
| `.env` на сервері | `PUBLIC_URL=https://tg.example.org` | ви (або `install.sh` спитає) |
| сертифікат HTTPS і nginx | на `tg.example.org` | команди беруть домен із `.env` самі |
| claude.ai → Add custom connector | `https://tg.example.org/mcp` | ви, після встановлення |

Якщо десь стоїть інший домен — не видасться сертифікат або claude.ai не зможе увійти.

> **Важливо.** Сервер працює під повноцінною сесією вашого акаунта Telegram. Хто має доступ
> до `.env` або знає пароль входу, той читає ваші чати (а з увімкненим надсиланням — пише від вашого імені).
> Ставте його лише на сервер, яким керуєте самі.

### Одною командою

Перед запуском потрібні лише дві речі: A-запис домену вказує на IP сервера і ви увійшли
на сервер під звичайним користувачем, не root (див. крок 1 нижче). Далі:

```bash
bash <(curl -fsSL https://raw.githubusercontent.com/yuri-mish/telegram-mcp-server/main/install.sh)
```

Скрипт спитає домен, `api_id` / `api_hash` Telegram і код входу, а решту зробить сам: Docker, nginx, сертифікат HTTPS, збірка,
вхід у Telegram, запуск, ротація логів. Наприкінці покаже адресу конектора і пароль для входу.
Повторний запуск тієї ж команди оновлює сервер до свіжої версії; налаштування не губляться.

Нижче — те саме вручну, крок за кроком.

### Що знадобиться

- сервер із публічною IP-адресою, від 1 ГБ пам'яті;
- домен або піддомен (як він пов'язаний із сервером — нижче);
- `api_id` і `api_hash`: https://my.telegram.org → *API development tools* → створити застосунок
  (назва і опис — будь-які);
- телефон з акаунтом Telegram — на нього прийде код входу.

### 1. Звичайний користувач (не root)

Усе робіть під звичайним користувачем, а не під root, інакше контейнер не зможе читати
налаштування і писати логи. Перевірка — команда `id -u` має показати `1000`.

Якщо показує `0` (ви під root — так буває на новому VPS), створіть користувача й перейдіть під нього:

```bash
adduser mcp              # придумати пароль, решту питань можна пропустити Enter
usermod -aG sudo mcp
su - mcp
```

### 2. Docker, nginx, certbot

```bash
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker "$USER"            # далі вийти з сервера й увійти знову
sudo apt install -y git nginx certbot python3-certbot-nginx
sudo ufw allow 'Nginx Full'                # лише якщо ufw увімкнено
```

### 3. Код і `.env`

```bash
git clone https://github.com/yuri-mish/telegram-mcp-server.git ~/telegram-mcp
cd ~/telegram-mcp
mkdir -p data logs
cp .env.example .env
chmod 600 .env
nano .env
```

У `.env` заповнити:

| Змінна | Що вписати |
| --- | --- |
| `PUBLIC_URL` | `https://` і ваш домен, напр. `https://tg.example.org`, без `/` у кінці |
| `OAUTH_PASSWORD` | пароль для підключення конектора, від 12 символів. Згенерувати: `openssl rand -base64 18` |
| `TELEGRAM_SEND_ENABLED` | `true`, якщо Claude має надсилати повідомлення; `false` — лише читання |

`HOST`, `PORT`, `OAUTH_DATA_DIR` і `LOG_FILE` не чіпати: у контейнері їх задає `docker-compose.yml`.
`TELEGRAM_API_ID`, `TELEGRAM_API_HASH` і `TELEGRAM_SESSION` заповнить наступний крок.

### 4. Збірка і вхід у Telegram

```bash
docker compose --env-file /dev/null build
bash deploy/setup-telegram.sh
```

Скрипт спитає `api_id`, `api_hash` (вводиться приховано), номер телефону у форматі `+380...`,
код із Telegram і пароль двоетапної перевірки, якщо він увімкнений. Результат — рядок сесії
в `.env`; на екран і в історію терміналу він не потрапляє.

Ключ `--env-file /dev/null` потрібен у **кожній** команді `docker compose`: без нього compose
сам читає `.env`, підставляє значення зі знаком `$` і друкує їхні уривки.

### 5. Запуск

```bash
docker compose --env-file /dev/null up -d
curl -s http://127.0.0.1:6030/healthz      # {"ok":true,"service":"telegram-mcp",...}
docker logs telegram-mcp --tail 20         # має бути telegram.connect без "level":"error"
```

Контейнер сам піднімається після збою і після перезавантаження сервера.

### 6. HTTPS

```bash
cd ~/telegram-mcp
DOMAIN=$(sed -n 's#^PUBLIC_URL=https://##p' .env)    # домен із .env
echo "$DOMAIN"                                    # перевірка: має бути ваш домен
sudo certbot certonly --nginx -d "$DOMAIN"
sed "s/tg.example.com/$DOMAIN/g" deploy/nginx-tg.example.com.conf \
  | sudo tee "/etc/nginx/sites-available/$DOMAIN" >/dev/null
sudo ln -s "/etc/nginx/sites-available/$DOMAIN" /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
curl -s "https://$DOMAIN/healthz"
```

Сертифікат certbot продовжує сам. Порт 6030 назовні не відкритий — лише через nginx.

### 7. Підключення в claude.ai

1. **Settings → Connectors → Add custom connector**, URL — ваш `PUBLIC_URL` з `/mcp` у кінці, напр. `https://tg.example.org/mcp`.
2. Відкриється сторінка входу: пароль з `OAUTH_PASSWORD`.
3. Галочка «Дозволити також надсилати повідомлення від мого імені» видно лише при
   `TELEGRAM_SEND_ENABLED=true`. Без неї конектор тільки читає.
4. Радимо в налаштуваннях конектора для інструментів надсилання поставити «Always ask» —
   тоді Claude питатиме дозволу перед кожним повідомленням.

### 8. Ротація логів (необов'язково)

Журнал `docker logs` обмежений сам, а `logs/out.jsonl` росте. Щоб він не займав диск:

```bash
sed -e "s#/home/deploy/telegram-mcp#$HOME/telegram-mcp#g" -e "s/su deploy deploy/su $USER $USER/" \
  deploy/logrotate-telegram-mcp | sudo tee /etc/logrotate.d/telegram-mcp >/dev/null
sudo logrotate -d /etc/logrotate.d/telegram-mcp     # перевірка без змін
```

### Надсилання файлів

`send_file` бере файли лише з файлового сховища за адресою `TELEGRAM_FILE_STORE_URL` — це окремий
сервіс (file-api), у цей репозиторій він не входить. Без нього `send_file` відповідатиме помилкою,
а читання і `send_message` працюють як звичайно.

### Оновлення

```bash
cd ~/telegram-mcp
git pull
docker compose --env-file /dev/null up -d --build
```

`.env`, `data/` (входи конектора) і `logs/` при оновленні не змінюються — перепідключати нічого не треба.

## Автоматичний деплой через `git push`

Так оновлюється сервер автора; для власного сервера — необов'язково. Деплой — звичайний `git push`.
На сервері стоїть bare-репозиторій `~/repos/telegram-mcp.git` із хуком `post-receive`:

```bash
npm run deploy        # typecheck -> git push deploy main
```

Налаштувати таке на своєму сервері (після кроків вище):

```bash
# на сервері
git init --bare ~/repos/telegram-mcp.git
cp ~/telegram-mcp/deploy/post-receive ~/repos/telegram-mcp.git/hooks/
chmod +x ~/repos/telegram-mcp.git/hooks/post-receive
nano ~/repos/telegram-mcp.git/hooks/post-receive     # GIT_REPO, WORK і HEALTH_URL — свої
# на робочій машині
git remote add deploy <користувач>@<сервер>:repos/telegram-mcp.git
```

Хук викладає код у `~/telegram-mcp`, збирає образ `telegram-mcp:<sha>`, замінює контейнер
і перевіряє `/healthz`. Якщо перевірка не проходить — **автоматично повертається
на попередній комміт**; його образ зберігається, тож перезбирати нічого не треба.
Поточна розгорнута версія лежить у `.deployed-sha`.

Контейнер (`docker-compose.yml`) працює від uid 1000, з файловою системою лише для читання і без привілеїв.
З сервера він бачить тільки `.env` (читання), `data/` (токени OAuth) і `logs/`. Порт 6030 відкритий лише на 127.0.0.1.
Ці три шляхи не відстежуються git, тож розгортання їх не чіпає.

Після зміни `.env` досить `npm run server:restart`. Команди `docker compose` запускати
з `--env-file /dev/null`, інакше compose сам читає `.env` і друкує уривки значень зі знаком `$`.

Сам хук пушем не оновлюється — після зміни `deploy/post-receive` його треба скопіювати:

```bash
scp deploy/post-receive <сервер>:repos/telegram-mcp.git/hooks/post-receive
```

Корисне:

```bash
npm run server:status    # стан контейнера + healthz
npm run server:logs      # логи наживо
npm run server:restart   # перезапуск без деплою
```

Перше встановлення з нуля — див. `deploy/`: конфіг nginx, logrotate і
`setup-telegram.sh` для входу в Telegram.

## Примітка про GramJS

Пакет `telegram` (GramJS) переведено в архів; розробка триває у сумісному форку `teleproto`.
Код використовує лише `TelegramClient`, `StringSession` і `Api` — перехід зводиться до заміни імпортів.
