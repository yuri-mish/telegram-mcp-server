/**
 * Інтерактивний вхід у Telegram. Запускається вручну:
 *
 *   TELEGRAM_API_ID=... TELEGRAM_API_HASH=... npm run login
 *
 * Скрипт запитує номер телефону, код із Telegram і, за потреби, пароль 2FA.
 * За замовчуванням друкує session string; якщо задано SESSION_OUT=<файл>,
 * записує його туди з режимом 0600, повз екран і історію терміналу.
 */
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { TelegramClient } from 'telegram';
import { StringSession } from 'telegram/sessions/index.js';

const apiId = Number(process.env.TELEGRAM_API_ID);
const apiHash = process.env.TELEGRAM_API_HASH ?? '';

if (!Number.isInteger(apiId) || apiId <= 0 || apiHash.length < 16) {
  console.error('Потрібні змінні TELEGRAM_API_ID і TELEGRAM_API_HASH (беруться на https://my.telegram.org).');
  process.exit(1);
}

const rl = createInterface({ input: stdin, output: stdout });

/** Приховане введення — щоб код і пароль не лишались на екрані. */
async function askHidden(question: string): Promise<string> {
  stdout.write(question);
  const wasRaw = stdin.isRaw;
  stdin.setRawMode?.(true);
  let value = '';
  await new Promise<void>((done) => {
    const onData = (chunk: Buffer): void => {
      const char = chunk.toString('utf8');
      if (char === '\r' || char === '\n') {
        stdin.off('data', onData);
        stdin.setRawMode?.(wasRaw ?? false);
        stdout.write('\n');
        done();
      } else if (char === '\u0003') {
        process.exit(130);
      } else if (char === '\u007f' || char === '\b') {
        value = value.slice(0, -1);
      } else {
        value += char;
      }
    };
    stdin.on('data', onData);
  });
  return value.trim();
}

const session = new StringSession('');
const client = new TelegramClient(session, apiId, apiHash, { connectionRetries: 5 });
client.setLogLevel('error' as never);

try {
  await client.start({
    phoneNumber: async () => (await rl.question('Номер телефону (у форматі +380...): ')).trim(),
    phoneCode: async () => askHidden('Код із Telegram: '),
    password: async () => askHidden('Пароль двоетапної перевірки (якщо увімкнена): '),
    onError: (err) => {
      console.error('Помилка входу:', err.message);
    }
  });

  const me = await client.getMe();
  const name = [me.firstName, me.lastName].filter(Boolean).join(' ') || me.username || String(me.id);

  console.log(`\nВхід виконано: ${name}`);

  // SESSION_OUT дозволяє покласти рядок одразу у файл (режим 0600),
  // щоб він не пройшов через екран і історію терміналу.
  const out = process.env.SESSION_OUT;
  if (out) {
    writeFileSync(out, session.save(), { mode: 0o600 });
    console.log(`Session string записано у ${out} (0600). Нікому не показуйте цей файл.`);
  } else {
    console.log('\nTELEGRAM_SESSION (покладіть у .env на сервері, нікому не показуйте):\n');
    console.log(session.save());
    console.log('\nЦей рядок дає повний доступ до акаунта. Зберігайте його як пароль.');
  }
} finally {
  rl.close();
  await client.disconnect();
  process.exit(0);
}
