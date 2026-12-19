import { Api } from 'telegram';
import { CustomFile } from 'telegram/client/uploads.js';
import bigInt from 'big-integer';
import type { Config } from '../config.js';
import { ExpectedError } from '../errors.js';
import { getLogger, withOperation } from '../logging/logger.js';
import { getClient } from './client.js';
import { downloadFile, downloadUploaded, storeFile } from './fileStore.js';
import {
  INLINE_IMAGE_MIME,
  ensureMediaFits,
  megabytes,
  type MediaKind,
  describeMedia,
  fallbackFileName,
  pickPhotoSize,
  pickThumb,
  sniffImageMime
} from './media.js';
import {
  type NormalizedMessage,
  type PeerRef,
  entityKind,
  entityTitle,
  entityUsername,
  filterTitle,
  indexEntities,
  normalizeMessage,
  peerKey,
  toPeerRef
} from './normalize.js';

const log = getLogger('telegram.service');

export interface FolderInfo {
  id: number;
  title: string;
  emoticon?: string;
  /** Папки з явним переліком чатів дозволяють точну фільтрацію діалогів. */
  explicitPeers: number;
  kind: 'default' | 'filter' | 'chatlist';
}

export interface DialogInfo extends PeerRef {
  unreadCount: number;
  pinned: boolean;
  archived: boolean;
  lastMessageAt?: string;
  lastMessagePreview?: string;
}

/** Хто ми (діагностика сесії). Повертає лише id та ім'я, без телефону. */
export async function whoami(config: Config): Promise<PeerRef & { premium?: boolean }> {
  const client = await getClient(config);
  return withOperation(log, 'tg.whoami', {}, async () => {
    const me = await client.getMe();
    const ref = toPeerRef(me);
    if (!ref) throw new Error('Не вдалося прочитати власний профіль.');
    return { ...ref, premium: Boolean((me as Api.User).premium) };
  });
}

async function rawFilters(config: Config): Promise<Api.TypeDialogFilter[]> {
  const client = await getClient(config);
  const result = await client.invoke(new Api.messages.GetDialogFilters());
  return Array.isArray(result)
    ? (result as Api.TypeDialogFilter[])
    : ((result as { filters?: Api.TypeDialogFilter[] }).filters ?? []);
}

/** Папки чатів (dialog filters) — те саме, що вкладки у клієнті Telegram. */
export async function listFolders(config: Config): Promise<FolderInfo[]> {
  return withOperation(log, 'tg.listFolders', {}, async (l) => {
    const raw = await rawFilters(config);
    const folders: FolderInfo[] = [];
    for (const filter of raw) {
      if (filter instanceof Api.DialogFilterDefault) {
        folders.push({ id: 0, title: 'All chats', explicitPeers: 0, kind: 'default' });
        continue;
      }
      if (filter instanceof Api.DialogFilter || filter instanceof Api.DialogFilterChatlist) {
        const info: FolderInfo = {
          id: filter.id,
          title: filterTitle(filter.title),
          explicitPeers: filter.includePeers.length + filter.pinnedPeers.length,
          kind: filter instanceof Api.DialogFilter ? 'filter' : 'chatlist'
        };
        if (filter.emoticon) info.emoticon = filter.emoticon;
        folders.push(info);
      }
    }
    l.info({ folders: folders.length }, 'dialog filters fetched');
    return folders;
  });
}

/** Набір peer-id, які входять до папки (включно із закріпленими). */
async function folderPeerIds(config: Config, folder: string): Promise<{ title: string; ids: Set<string> }> {
  const filters = await rawFilters(config);
  const needle = folder.trim().toLowerCase();

  const match = filters.find((f) => {
    if (f instanceof Api.DialogFilter || f instanceof Api.DialogFilterChatlist) {
      return filterTitle(f.title).trim().toLowerCase() === needle || String(f.id) === needle;
    }
    return false;
  }) as Api.DialogFilter | Api.DialogFilterChatlist | undefined;

  if (!match) {
    const names = filters
      .map((f) => (f instanceof Api.DialogFilterDefault ? 'All chats' : filterTitle((f as Api.DialogFilter).title)))
      .filter(Boolean);
    throw new ExpectedError(`Папку "${folder}" не знайдено. Доступні: ${names.join(', ') || '-'}`, 'folder_not_found');
  }

  const ids = new Set<string>();
  for (const peer of [...match.pinnedPeers, ...match.includePeers]) {
    const key = peerKey(peer);
    if (key) ids.add(key);
  }
  return { title: filterTitle(match.title), ids };
}

export interface ListDialogsParams {
  folder?: string;
  query?: string;
  limit: number;
  archived: boolean;
  kinds?: Array<'user' | 'bot' | 'group' | 'channel'>;
}

export async function listDialogs(
  config: Config,
  params: ListDialogsParams
): Promise<{ folder?: string; dialogs: DialogInfo[] }> {
  const client = await getClient(config);
  return withOperation(
    log,
    'tg.listDialogs',
    { folder: params.folder, limit: params.limit, archived: params.archived, hasQuery: Boolean(params.query) },
    async (l) => {
      const folderFilter = params.folder ? await folderPeerIds(config, params.folder) : undefined;

      // Коли фільтруємо за папкою або текстом, беремо ширшу вибірку й звужуємо локально.
      const fetchLimit = folderFilter || params.query ? Math.min(500, Math.max(params.limit * 5, 200)) : params.limit;
      const dialogs = await client.getDialogs({ limit: fetchLimit, archived: params.archived });
      const needle = params.query?.trim().toLowerCase();

      const out: DialogInfo[] = [];
      for (const dialog of dialogs) {
        const entity = dialog.entity;
        if (!entity) continue;
        const id = (entity as { id?: { toString(): string } }).id?.toString();
        if (!id) continue;
        if (folderFilter && !folderFilter.ids.has(id)) continue;

        const kind = entityKind(entity);
        if (params.kinds?.length && !params.kinds.includes(kind as never)) continue;

        const title = entityTitle(entity);
        const username = entityUsername(entity);
        if (needle && !title.toLowerCase().includes(needle) && !(username ?? '').toLowerCase().includes(needle)) {
          continue;
        }

        const info: DialogInfo = {
          id,
          kind,
          title,
          unreadCount: dialog.unreadCount ?? 0,
          pinned: Boolean(dialog.pinned),
          archived: Boolean(dialog.archived)
        };
        if (username) info.username = username;
        if (dialog.date) info.lastMessageAt = new Date(dialog.date * 1000).toISOString();
        if (dialog.message?.message) info.lastMessagePreview = dialog.message.message.slice(0, 200);

        out.push(info);
        if (out.length >= params.limit) break;
      }

      l.info({ scanned: dialogs.length, returned: out.length }, 'dialogs listed');
      return folderFilter ? { folder: folderFilter.title, dialogs: out } : { dialogs: out };
    }
  );
}

/** Приймає @username, числовий id або точну назву чату зі списку діалогів. */
/** Відповіді Telegram, які означають «такого чату немає або він нам недоступний», а не збій. */
const CHAT_NOT_FOUND_RPC: ReadonlySet<string> = new Set([
  'USERNAME_NOT_OCCUPIED',
  'USERNAME_INVALID',
  'PEER_ID_INVALID',
  'CHANNEL_PRIVATE',
  'CHANNEL_INVALID'
]);
/** Так GramJS повідомляє, що username ні на кого не вказує (users.js, getInputEntity). */
const NO_USER_WITH_USERNAME = /^No user has ".*" as username$/;

function chatNotFound(chat: string, cause?: unknown, message?: string): ExpectedError {
  return new ExpectedError(
    message ?? `Чат "${chat}" не знайдено. Передайте @username, числовий id або точну назву з list_dialogs.`,
    'chat_not_found',
    cause === undefined ? undefined : { cause }
  );
}

/**
 * Помилку пошуку чату в GramJS перетворює на ExpectedError chat_not_found, якщо вона означає
 * «не знайдено / недоступно». Решту (мережа, FLOOD_WAIT, неочікуване) повертає як є — це збій.
 */
export function asChatNotFound(err: unknown, chat: string, message?: string): unknown {
  const rpc = (err as { errorMessage?: unknown } | undefined)?.errorMessage;
  if (typeof rpc === 'string' && CHAT_NOT_FOUND_RPC.has(rpc)) return chatNotFound(chat, err, message);
  if (err instanceof Error && NO_USER_WITH_USERNAME.test(err.message)) return chatNotFound(chat, err, message);
  return err;
}

/** Для надсилання: без назви чату (текст помилки потрапляє в лог) і з тим, що нічого не пішло. */
export const RECIPIENT_NOT_FOUND = 'Чат із таким @username не знайдено. Нічого не надіслано; звірте з list_dialogs.';

async function resolveChat(config: Config, chat: string): Promise<Api.TypeEntityLike> {
  const client = await getClient(config);
  const value = chat.trim();

  // Інші помилки GramJS (наприклад, id, якого немає в кеші сутностей) лишаються error.
  try {
    if (/^-?\d+$/.test(value)) {
      return await client.getEntity(bigInt(value));
    }
    if (value.startsWith('@') || /^[A-Za-z][A-Za-z0-9_]{3,}$/.test(value)) {
      return await client.getEntity(value.startsWith('@') ? value : `@${value}`);
    }
  } catch (err) {
    throw asChatNotFound(err, chat);
  }

  // Назва чату: шукаємо серед діалогів, у тому числі архівних.
  for (const archived of [false, true]) {
    const dialogs = await client.getDialogs({ limit: 400, archived });
    const found = dialogs.find((d) => d.entity && entityTitle(d.entity).trim().toLowerCase() === value.toLowerCase());
    if (found?.entity) return found.entity;
  }
  throw chatNotFound(chat);
}

function senderRef(message: unknown): PeerRef | undefined {
  const sender = (message as { sender?: unknown }).sender;
  return sender ? toPeerRef(sender) : undefined;
}

export interface GetMessagesParams {
  chat: string;
  limit: number;
  beforeId?: number;
  sinceIso?: string;
}

export async function getMessages(
  config: Config,
  params: GetMessagesParams
): Promise<{ chat: PeerRef; messages: NormalizedMessage[] }> {
  const client = await getClient(config);
  return withOperation(log, 'tg.getMessages', { limit: params.limit, beforeId: params.beforeId }, async (l) => {
    const entity = await resolveChat(config, params.chat);
    const chatRef = toPeerRef(entity);
    if (!chatRef) throw new Error('Не вдалося визначити чат.');

    const query: Record<string, unknown> = { limit: params.limit };
    if (params.beforeId) query.offsetId = params.beforeId;
    const messages = await client.getMessages(entity, query as never);

    const entities = new Map<string, PeerRef>([[chatRef.id, chatRef]]);
    for (const message of messages) {
      const ref = senderRef(message);
      if (ref) entities.set(ref.id, ref);
    }

    const normalized = messages
      .map((m) => normalizeMessage(m as Api.TypeMessage, entities, chatRef))
      .filter((m): m is NormalizedMessage => Boolean(m))
      .filter((m) => (params.sinceIso ? m.date >= params.sinceIso : true));

    l.info({ chatKind: chatRef.kind, returned: normalized.length }, 'messages fetched');
    return { chat: chatRef, messages: normalized };
  });
}

export interface SearchParams {
  query: string;
  chat?: string;
  limit: number;
}

export async function searchMessages(
  config: Config,
  params: SearchParams
): Promise<{ scope: string; messages: NormalizedMessage[] }> {
  const client = await getClient(config);
  return withOperation(log, 'tg.search', { limit: params.limit, scoped: Boolean(params.chat) }, async (l) => {
    if (params.chat) {
      const entity = await resolveChat(config, params.chat);
      const chatRef = toPeerRef(entity);
      const messages = await client.getMessages(entity, { search: params.query, limit: params.limit } as never);

      const entities = new Map<string, PeerRef>();
      if (chatRef) entities.set(chatRef.id, chatRef);
      for (const message of messages) {
        const ref = senderRef(message);
        if (ref) entities.set(ref.id, ref);
      }

      const normalized = messages
        .map((m) => normalizeMessage(m as Api.TypeMessage, entities, chatRef))
        .filter((m): m is NormalizedMessage => Boolean(m));
      l.info({ returned: normalized.length }, 'chat search done');
      return { scope: chatRef?.title ?? params.chat, messages: normalized };
    }

    const result = await client.invoke(
      new Api.messages.SearchGlobal({
        q: params.query,
        filter: new Api.InputMessagesFilterEmpty(),
        minDate: 0,
        maxDate: 0,
        offsetRate: 0,
        offsetPeer: new Api.InputPeerEmpty(),
        offsetId: 0,
        limit: params.limit
      })
    );

    const entities = indexEntities(result);
    const messages = ((result as { messages?: Api.TypeMessage[] }).messages ?? [])
      .map((m) => normalizeMessage(m, entities))
      .filter((m): m is NormalizedMessage => Boolean(m));

    l.info({ returned: messages.length }, 'global search done');
    return { scope: 'all chats', messages };
  });
}

export interface SendMessageParams {
  /** Числовий id з list_dialogs або @username. */
  chat: string;
  /** Назва, яку бачить власник, підтверджуючи надсилання. */
  recipient: string;
  text: string;
  replyToId?: number;
}

const HOUR_MS = 60 * 60 * 1000;
let recentSends: number[] = [];

function reserveSend(maxPerHour: number): void {
  const now = Date.now();
  recentSends = recentSends.filter((at) => now - at < HOUR_MS);
  if (recentSends.length >= maxPerHour) {
    throw new ExpectedError(`Досягнуто ліміту: ${maxPerHour} повідомлень на годину.`, 'rate_limited');
  }
  recentSends.push(now);
}

function sameName(a: string, b: string): boolean {
  const normalize = (v: string): string => v.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();
  return normalize(a) === normalize(b);
}

/**
 * Отримувач надсилання. Суворіше за resolveChat: id шукаємо лише серед наявних
 * діалогів (числові id користувачів і каналів можуть збігатися), а назва мусить
 * відповідати чату — інакше власник підтвердив би одне, а пішло б іншому.
 * Назв у помилках немає: вони потрапляють у логи.
 */
async function resolveRecipient(config: Config, chat: string, recipient: string): Promise<Api.TypeEntityLike> {
  const client = await getClient(config);
  if (chat.startsWith('@')) {
    let entity: Api.TypeEntityLike;
    try {
      entity = await client.getEntity(chat);
    } catch (err) {
      // Інші помилки GramJS (мережа, FLOOD_WAIT) лишаються error.
      throw asChatNotFound(err, chat, RECIPIENT_NOT_FOUND);
    }
    if (sameName(recipient, entityTitle(entity)) || sameName(recipient, chat)) return entity;
    throw new ExpectedError('Назва отримувача не збігається з чатом. Нічого не надіслано; звірте з list_dialogs.', 'recipient_mismatch');
  }

  let idFound = false;
  for (const archived of [false, true]) {
    const dialogs = await client.getDialogs({ limit: 500, archived });
    for (const { entity } of dialogs) {
      if (!entity || toPeerRef(entity)?.id !== chat) continue;
      if (sameName(recipient, entityTitle(entity))) return entity;
      idFound = true;
    }
  }
  throw idFound
    ? new ExpectedError('Назва отримувача не збігається з чатом. Нічого не надіслано; звірте з list_dialogs.', 'recipient_mismatch')
    : new ExpectedError('Чат із таким id не знайдено серед діалогів. Нічого не надіслано.', 'chat_not_found');
}

/** Надсилає текст дослівно. У логах — тип чату, довжина та id, без тексту й назви. */
export async function sendMessage(
  config: Config,
  params: SendMessageParams
): Promise<{ sent: true; chat: PeerRef; messageId: number; date: string }> {
  const meta = { textLength: params.text.length, replyToId: params.replyToId };
  return withOperation(log, 'tg.sendMessage', meta, async (l) => {
    const client = await getClient(config);
    const entity = await resolveRecipient(config, params.chat, params.recipient);
    const chat = toPeerRef(entity);
    if (!chat) throw new Error('Не вдалося визначити чат.');

    reserveSend(config.TELEGRAM_SEND_MAX_PER_HOUR);
    const message = await client.sendMessage(entity, {
      message: params.text,
      parseMode: false,
      replyTo: params.replyToId
    });

    l.info({ chatKind: chat.kind, chatId: chat.id, messageId: message.id }, 'message sent');
    return { sent: true as const, chat, messageId: message.id, date: new Date(message.date * 1000).toISOString() };
  });
}

export interface SendFileParams {
  chat: string;
  recipient: string;
  /** Посилання з файлового сховища власника… */
  url?: string;
  /** …або id файлу, залитого через prepare_upload. Рівно одне з двох. */
  fileId?: string;
  caption?: string;
  /** Надіслати картинку файлом, без стиснення. */
  asDocument?: boolean;
  replyToId?: number;
}

/** Telegram стискає як фото лише JPEG/PNG до 10 МБ; решта йде документом. */
const PHOTO_MIME: Record<string, string> = { 'image/jpeg': '.jpg', 'image/png': '.png' };
const PHOTO_MAX_BYTES = 10 * 1024 * 1024;

/**
 * Надсилає файл зі сховища. Отримувача перевіряємо до завантаження файлу,
 * ліміт рахуємо разом із текстовими повідомленнями.
 * У логах — тип, розмір і вид (photo/document), без імені файлу й підпису.
 */
export async function sendFile(
  config: Config,
  params: SendFileParams
): Promise<{ sent: true; chat: PeerRef; messageId: number; date: string; kind: 'photo' | 'document'; bytes: number }> {
  const meta = { captionLength: params.caption?.length ?? 0, replyToId: params.replyToId };
  return withOperation(log, 'tg.sendFile', meta, async (l) => {
    const client = await getClient(config);
    const entity = await resolveRecipient(config, params.chat, params.recipient);
    const chat = toPeerRef(entity);
    if (!chat) throw new Error('Не вдалося визначити чат.');

    if (Boolean(params.url) === Boolean(params.fileId)) throw new ExpectedError('Потрібне щось одне: url або file_id.', 'invalid_arguments');
    const file = params.fileId ? await downloadUploaded(config, params.fileId) : await downloadFile(config, params.url!);
    const photoExt = PHOTO_MIME[file.mime];
    const asPhoto = Boolean(photoExt) && !params.asDocument && file.buffer.length <= PHOTO_MAX_BYTES;
    // GramJS визначає фото за розширенням імені, тож воно має відповідати справжньому типу.
    // Без розширення Telegram показав би файл безіменним шматком байтів.
    let name = file.name;
    if (photoExt && !name.toLowerCase().endsWith(photoExt) && !(photoExt === '.jpg' && /\.jpeg$/i.test(name))) {
      name += photoExt;
    }

    reserveSend(config.TELEGRAM_SEND_MAX_PER_HOUR);
    // Медіа збираємо самі: GramJS вгадує фото за розширенням і для картинки,
    // яку просили надіслати файлом, зняв би forceFile — і Telegram показав би її як фото.
    const uploaded = await client.uploadFile({ file: new CustomFile(name, file.buffer.length, '', file.buffer), workers: 4 });
    const media = asPhoto
      ? new Api.InputMediaUploadedPhoto({ file: uploaded })
      : new Api.InputMediaUploadedDocument({
          file: uploaded,
          mimeType: file.mime,
          attributes: [new Api.DocumentAttributeFilename({ fileName: name })],
          forceFile: true
        });
    const message = await client.sendFile(entity, {
      file: media,
      caption: params.caption ?? '',
      parseMode: false,
      replyTo: params.replyToId
    });

    const kind = asPhoto ? ('photo' as const) : ('document' as const);
    l.info({ chatKind: chat.kind, chatId: chat.id, messageId: message.id, kind, bytes: file.buffer.length, mime: file.mime }, 'file sent');
    return {
      sent: true as const,
      chat,
      messageId: message.id,
      date: new Date(message.date * 1000).toISOString(),
      kind,
      bytes: file.buffer.length
    };
  });
}

export interface GetMediaParams {
  /** id з list_dialogs або @username. */
  chat: string;
  messageId: number;
  /** Віддати посиланням на сховище навіть картинку. */
  asLink: boolean;
}

export type GetMediaResult =
  | { delivery: 'inline' | 'preview'; image: Buffer; mimeType: string; info: Record<string, unknown> }
  | { delivery: 'link'; info: Record<string, unknown> };

/** Telegram видає посилання на файл (file reference) на обмежений час; після перечитування повідомлення воно нове. */
const FILE_REFERENCE_ERROR = /^FILE_REFERENCE_|^FILEREF_/;

function rpcErrorCode(err: unknown): string | undefined {
  const code = (err as { errorMessage?: unknown } | undefined)?.errorMessage;
  return typeof code === 'string' ? code : undefined;
}


/**
 * Вкладення повідомлення. Фото і невеликі картинки — вмістом (image), велика картинка — прев'ю,
 * усе інше — файлом у сховищі з посиланням. Повідомлення лише читається.
 * У логах — чат, id, тип, розмір і спосіб видачі; ні імені файлу, ні підпису, ні посилання.
 */
export async function getMedia(config: Config, params: GetMediaParams): Promise<GetMediaResult> {
  // withOperation дописує meta у підсумковий рядок логу, тож поля доповнюємо по ходу.
  const meta: Record<string, unknown> = { messageId: params.messageId, asLink: params.asLink };
  return withOperation(log, 'media.get', meta, async (l) => {
    const client = await getClient(config);
    const entity = await resolveChat(config, params.chat);
    const chat = toPeerRef(entity);
    if (!chat) throw new Error('Не вдалося визначити чат.');
    meta.chatId = chat.id;
    meta.chatKind = chat.kind;

    const load = async (): Promise<Api.Message> => {
      const [found] = await client.getMessages(entity, { ids: [params.messageId] });
      if (!(found instanceof Api.Message)) {
        throw new ExpectedError(`Повідомлення ${params.messageId} у цьому чаті не знайдено.`, 'message_not_found');
      }
      if (!found.media) throw new ExpectedError(`У повідомленні ${params.messageId} немає вкладення.`, 'no_media');
      return found;
    };
    let message = await load();

    const info = describeMedia(message.media, message.groupedId);
    if (!info) {
      const type = message.media?.className.replace(/^MessageMedia/, '') ?? 'unknown';
      throw new ExpectedError(`Вкладення типу ${type} не є файлом: get_media віддає лише фото й документи.`, 'unsupported_media');
    }
    meta.kind = info.kind;

    const ensureFits = (bytes: number): void => ensureMediaFits(bytes, config.TELEGRAM_MEDIA_MAX_BYTES);

    const downloadFailed = (err: unknown): Error => {
      const own = err instanceof Error && /^[A-Z_]+$/.test(err.message) ? err.message : undefined;
      const code = rpcErrorCode(err) ?? own ?? (err instanceof Error ? err.name : 'Error');
      return new Error(`Не вдалося завантажити вкладення з Telegram (${code}).`, { cause: err });
    };

    /** thumb — тип розміру ("y", "x"…): GramJS шукає його в sizes/thumbs. Без нього — файл цілком. */
    const fetchBytes = async (thumb?: string): Promise<Buffer> => {
      const once = async (): Promise<Buffer> => {
        // Тип thumb у d.ts вужчий, ніж приймає GramJS: рядок-тип розміру він теж розуміє.
        const out = await client.downloadMedia(message, thumb ? { thumb: thumb as never } : {});
        if (!Buffer.isBuffer(out) || out.length === 0) throw new Error('EMPTY_FILE');
        return out;
      };
      try {
        return await once();
      } catch (err) {
        const code = rpcErrorCode(err);
        if (!code || !FILE_REFERENCE_ERROR.test(code)) throw downloadFailed(err);
        l.warn({ rpcError: code }, 'file reference expired, refetching message');
        message = await load();
        try {
          return await once();
        } catch (retryErr) {
          throw downloadFailed(retryErr);
        }
      }
    };

    const base = { id: params.messageId, chat, kind: info.kind as MediaKind, ...(info.groupedId ? { groupedId: info.groupedId } : {}) };
    const media = message.media;

    // --- Картинка вмістом ---
    if (!params.asLink) {
      if (media instanceof Api.MessageMediaPhoto && media.photo instanceof Api.Photo) {
        const size = pickPhotoSize(media.photo.sizes);
        if (!size) throw new ExpectedError('У фото немає розміру, який можна завантажити.', 'no_size');
        ensureFits(size.bytes);
        const image = await fetchBytes(size.type);
        ensureFits(image.length);
        const mimeType = sniffImageMime(image) ?? 'image/jpeg';
        Object.assign(meta, { mimeType, bytes: image.length, delivery: 'inline' });
        l.info({ sizeType: size.type }, 'photo delivered inline');
        return {
          delivery: 'inline',
          image,
          mimeType,
          info: { ...base, width: size.width, height: size.height, bytes: image.length, delivery: 'inline' }
        };
      }

      const doc = media instanceof Api.MessageMediaDocument && media.document instanceof Api.Document ? media.document : undefined;
      if (doc && info.mimeType && INLINE_IMAGE_MIME.has(info.mimeType)) {
        const declared = info.size ?? 0;
        if (declared <= config.TELEGRAM_MEDIA_INLINE_MAX_BYTES) {
          const image = await fetchBytes();
          const mimeType = sniffImageMime(image);
          // Вміст не схожий на заявлений тип — не видаємо його за картинку, далі піде посиланням.
          if (mimeType && image.length <= config.TELEGRAM_MEDIA_INLINE_MAX_BYTES) {
            Object.assign(meta, { mimeType, bytes: image.length, delivery: 'inline' });
            return {
              delivery: 'inline',
              image,
              mimeType,
              info: {
                ...base,
                ...(info.fileName ? { fileName: info.fileName } : {}),
                ...(info.width ? { width: info.width, height: info.height } : {}),
                mimeType,
                bytes: image.length,
                delivery: 'inline'
              }
            };
          }
        } else {
          const thumb = pickThumb(doc.thumbs);
          if (thumb) {
            const image = await fetchBytes(thumb.type);
            const mimeType = sniffImageMime(image);
            if (mimeType) {
              Object.assign(meta, { mimeType: info.mimeType, bytes: image.length, delivery: 'preview' });
              return {
                delivery: 'preview',
                image,
                mimeType,
                info: {
                  ...base,
                  ...(info.fileName ? { fileName: info.fileName } : {}),
                  mimeType: info.mimeType,
                  size: declared,
                  preview: { width: thumb.width, height: thumb.height, bytes: image.length, mimeType },
                  delivery: 'preview',
                  note: `Це прев'ю. Повний файл (${megabytes(declared)} МБ) — get_media з as_link: true.`
                }
              };
            }
          }
        }
      }
    }

    // --- Файл у сховище, назад — посилання ---
    if (!config.fileStoreUrl) {
      throw new Error(
        'Файлове сховище не налаштоване на сервері (TELEGRAM_FILE_STORE_URL), тож цей файл посиланням не віддати. ' +
          'Фото й невеликі картинки get_media віддає вмістом і без нього.'
      );
    }
    if (!config.TELEGRAM_FILE_STORE_KEY) {
      throw new Error('Завантаження у сховище не налаштоване на сервері (немає ключа), тож цей файл посиланням не віддати.');
    }

    let thumbType: string | undefined;
    let mimeType = info.mimeType ?? 'application/octet-stream';
    let declared = info.size ?? 0;
    if (media instanceof Api.MessageMediaPhoto && media.photo instanceof Api.Photo) {
      const largest = pickPhotoSize(media.photo.sizes, Number.POSITIVE_INFINITY);
      if (!largest) throw new ExpectedError('У фото немає розміру, який можна завантажити.', 'no_size');
      thumbType = largest.type;
      mimeType = 'image/jpeg';
      declared = largest.bytes;
    }
    ensureFits(declared);
    const data = await fetchBytes(thumbType);
    ensureFits(data.length);

    const fileName = info.fileName ?? fallbackFileName(info.kind, mimeType, chat.id, params.messageId);
    const stored = await storeFile(config, fileName, mimeType, data);
    Object.assign(meta, { mimeType, bytes: data.length, delivery: 'link' });
    return {
      delivery: 'link',
      info: {
        ...base,
        delivery: 'link',
        file_id: stored.fileId,
        url: stored.url,
        fileName,
        mimeType,
        size: data.length,
        ...(info.width ? { width: info.width, height: info.height } : {}),
        ...(info.duration !== undefined ? { duration: info.duration } : {}),
        url_expires_at: stored.urlExpiresAt,
        ...(stored.storedUntil ? { stored_until: stored.storedUntil } : {}),
        note:
          `Файл покладено у сховище ${config.fileStoreUrl.host} (бакет ${config.TELEGRAM_FILE_STORE_BUCKET}), ` +
          'він зберігається добу, потім видаляється. Посилання дає доступ до файлу без входу: не публікуйте його.'
      }
    };
  });
}
