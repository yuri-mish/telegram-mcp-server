import { Api } from 'telegram';
import { type MediaInfo, describeMedia } from './media.js';

export type PeerKind = 'user' | 'bot' | 'group' | 'channel' | 'unknown';

export interface PeerRef {
  id: string;
  kind: PeerKind;
  title: string;
  username?: string;
}

/** Стабільний рядковий ключ для будь-якого peer/InputPeer — щоб порівнювати між викликами. */
export function peerKey(peer: unknown): string | undefined {
  const p = peer as Record<string, { toString(): string } | undefined>;
  const raw = p?.userId ?? p?.chatId ?? p?.channelId;
  return raw ? raw.toString() : undefined;
}

export function entityKind(entity: unknown): PeerKind {
  if (entity instanceof Api.User) return entity.bot ? 'bot' : 'user';
  if (entity instanceof Api.Chat || entity instanceof Api.ChatForbidden) return 'group';
  if (entity instanceof Api.Channel) return entity.megagroup ? 'group' : 'channel';
  return 'unknown';
}

export function entityTitle(entity: unknown): string {
  if (entity instanceof Api.User) {
    const name = [entity.firstName, entity.lastName].filter(Boolean).join(' ').trim();
    return name || entity.username || `user:${entity.id.toString()}`;
  }
  if (entity instanceof Api.Chat || entity instanceof Api.ChatForbidden) return entity.title;
  if (entity instanceof Api.Channel || entity instanceof Api.ChannelForbidden) return entity.title;
  return 'unknown';
}

export function entityUsername(entity: unknown): string | undefined {
  const e = entity as { username?: string };
  return e?.username || undefined;
}

export function toPeerRef(entity: unknown): PeerRef | undefined {
  const e = entity as { id?: { toString(): string } };
  if (!e?.id) return undefined;
  const ref: PeerRef = { id: e.id.toString(), kind: entityKind(entity), title: entityTitle(entity) };
  const username = entityUsername(entity);
  if (username) ref.username = username;
  return ref;
}

/** Індекс users+chats із відповіді TL — щоб підставляти імена до повідомлень. */
export function indexEntities(result: unknown): Map<string, PeerRef> {
  const map = new Map<string, PeerRef>();
  const r = result as { users?: unknown[]; chats?: unknown[] };
  for (const entity of [...(r.users ?? []), ...(r.chats ?? [])]) {
    const ref = toPeerRef(entity);
    if (ref) map.set(ref.id, ref);
  }
  return map;
}

export interface NormalizedMessage {
  id: number;
  date: string;
  chat?: PeerRef;
  from?: PeerRef;
  out: boolean;
  text: string;
  /** Тип вкладення (className без MessageMedia), як і раніше: photo, document, webPage… */
  media?: string;
  /** Подробиці вкладення-файлу; сам файл — через get_media. */
  mediaInfo?: MediaInfo;
  replyToMessageId?: number;
  forwardedFrom?: string;
  views?: number;
  link?: string;
}

function mediaKind(media: Api.TypeMessageMedia | undefined): string | undefined {
  if (!media) return undefined;
  const name = media.className.replace(/^MessageMedia/, '');
  return name.charAt(0).toLowerCase() + name.slice(1);
}

function messageLink(chat: PeerRef | undefined, messageId: number): string | undefined {
  if (!chat) return undefined;
  if (chat.username) return `https://t.me/${chat.username}/${messageId}`;
  if (chat.kind === 'channel' || chat.kind === 'group') return `https://t.me/c/${chat.id}/${messageId}`;
  return undefined;
}

export function normalizeMessage(
  message: Api.TypeMessage,
  entities: Map<string, PeerRef>,
  chatHint?: PeerRef
): NormalizedMessage | undefined {
  if (message instanceof Api.MessageEmpty) return undefined;

  const chatId = peerKey(message.peerId);
  const chat = chatHint ?? (chatId ? entities.get(chatId) : undefined);
  const fromId = peerKey((message as Api.Message).fromId);
  const from = fromId ? entities.get(fromId) : undefined;

  const base: NormalizedMessage = {
    id: message.id,
    date: new Date(message.date * 1000).toISOString(),
    out: Boolean((message as Api.Message).out),
    text: ''
  };
  if (chat) base.chat = chat;
  if (from) base.from = from;

  if (message instanceof Api.MessageService) {
    base.text = `[service: ${message.action.className.replace(/^MessageAction/, '')}]`;
  } else if (message instanceof Api.Message) {
    base.text = message.message ?? '';
    const media = mediaKind(message.media);
    if (media) base.media = media;
    const mediaInfo = describeMedia(message.media, message.groupedId);
    if (mediaInfo) base.mediaInfo = mediaInfo;
    if (message.replyTo instanceof Api.MessageReplyHeader && message.replyTo.replyToMsgId) {
      base.replyToMessageId = message.replyTo.replyToMsgId;
    }
    if (message.fwdFrom) {
      base.forwardedFrom =
        message.fwdFrom.fromName ||
        (peerKey(message.fwdFrom.fromId) ? entities.get(peerKey(message.fwdFrom.fromId)!)?.title : undefined) ||
        'unknown';
    }
    if (typeof message.views === 'number') base.views = message.views;
  }

  const link = messageLink(base.chat, message.id);
  if (link) base.link = link;
  return base;
}

/** Текст заголовка папки: нові шари віддають TextWithEntities, старі — рядок. */
export function filterTitle(title: unknown): string {
  if (typeof title === 'string') return title;
  const t = title as { text?: string };
  return t?.text ?? '';
}
