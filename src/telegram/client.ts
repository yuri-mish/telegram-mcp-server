import { Api, TelegramClient } from 'telegram';
import { StringSession } from 'telegram/sessions/index.js';
import type { Config } from '../config.js';
import { getLogger, withOperation } from '../logging/logger.js';
import { fingerprint } from '../logging/redact.js';

const log = getLogger('telegram.client');

/**
 * Білий список TL-запитів. Перевіряється в самому клієнті, тому діє і для
 * прямих invoke, і для високорівневих методів GramJS (getDialogs, sendMessage…).
 */
const READ_REQUESTS: readonly string[] = [
  'messages.GetDialogFilters',
  'messages.GetDialogs',
  'messages.GetHistory',
  'messages.GetMessages',
  'messages.GetChats',
  'messages.Search',
  'messages.SearchGlobal',
  'channels.GetChannels',
  'channels.GetMessages',
  'contacts.ResolveUsername',
  'users.GetUsers',
  // Службові запити самого GramJS: стан з'єднання та конфігурація дата-центрів.
  'updates.GetState',
  'help.GetConfig',
  // get_media. Частини файлу GramJS бере через invokeWithSender, повз цю перевірку, але
  // якщо файл лежить в іншому дата-центрі, перед тим він через invoke експортує туди
  // авторизацію цієї ж сесії. Без цього запиту вкладення з чужого DC не завантажились би.
  'upload.GetFile',
  'auth.ExportAuthorization'
];
// Частини файлу GramJS вивантажує через sender.send напряму, повз invoke, тож
// upload.SaveFilePart сюди не потрапляє: він лише кладе байти і нічого не надсилає.
const SEND_REQUESTS: readonly string[] = ['messages.SendMessage', 'messages.SendMedia'];

class GuardedTelegramClient extends TelegramClient {
  private allowedRequests: ReadonlySet<string> = new Set(READ_REQUESTS);

  allowSending(): void {
    this.allowedRequests = new Set([...READ_REQUESTS, ...SEND_REQUESTS]);
  }

  override async invoke<R extends Api.AnyRequest>(request: R, dcId?: number): Promise<R['__response']> {
    if (!this.allowedRequests.has(request.className)) {
      log.warn({ op: 'telegram.invoke.blocked', request: request.className }, 'request is not on the allow list');
      throw new Error(`Запит ${request.className} заборонений: його немає в білому списку сервера.`);
    }
    log.debug({ op: 'telegram.invoke', request: request.className }, 'telegram request');
    return super.invoke(request, dcId);
  }
}

let client: TelegramClient | undefined;
let connecting: Promise<TelegramClient> | undefined;

/**
 * Єдиний на процес MTProto-клієнт. Сесія лише читається зі змінної середовища —
 * ми ніколи не записуємо її назад і не створюємо нових сесій у рантаймі.
 */
export async function getClient(config: Config): Promise<TelegramClient> {
  if (client?.connected) return client;
  if (connecting) return connecting;

  connecting = withOperation(log, 'telegram.connect', { sessionFp: fingerprint(config.TELEGRAM_SESSION) }, async (l) => {
    const instance = new GuardedTelegramClient(
      new StringSession(config.TELEGRAM_SESSION),
      config.TELEGRAM_API_ID,
      config.TELEGRAM_API_HASH,
      {
        connectionRetries: 5,
        requestRetries: 2,
        timeout: Math.ceil(config.TELEGRAM_TIMEOUT_MS / 1000),
        autoReconnect: true,
        // На сервері йдемо звичайним TCP, не через WebSocket.
        useWSS: false
      }
    );
    if (config.TELEGRAM_SEND_ENABLED) instance.allowSending();
    instance.setLogLevel('error' as never);
    await instance.connect();
    const authorized = await instance.isUserAuthorized();
    if (!authorized) {
      throw new Error('TELEGRAM_SESSION недійсний або протермінований — потрібен повторний вхід (npm run login).');
    }
    l.info({ dc: instance.session.dcId }, 'telegram client connected');
    client = instance;
    return instance;
  }).finally(() => {
    connecting = undefined;
  });

  return connecting;
}

export async function disconnectClient(): Promise<void> {
  const instance = client;
  client = undefined;
  if (!instance) return;
  try {
    await instance.disconnect();
    log.info({ op: 'telegram.disconnect' }, 'telegram client disconnected');
  } catch (err) {
    log.warn({ op: 'telegram.disconnect', err }, 'telegram disconnect failed');
  }
}
