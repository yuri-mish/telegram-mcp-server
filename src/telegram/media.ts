import { Api } from 'telegram';
import { ExpectedError } from '../errors.js';

/**
 * Опис вкладень і вибір розміру для завантаження. Лише чисті функції над TL-об'єктами,
 * без мережі — тому їх легко перевірити тестами на сконструйованих Api-об'єктах.
 */

export type MediaKind = 'photo' | 'document' | 'sticker' | 'gif' | 'video' | 'videoNote' | 'voice' | 'audio';

export interface MediaInfo {
  kind: MediaKind;
  mimeType?: string;
  size?: number;
  width?: number;
  height?: number;
  /** Секунди, для відео, голосу й аудіо. */
  duration?: number;
  fileName?: string;
  /** Спільний для всіх повідомлень одного альбому. */
  groupedId?: string;
}

/** Розмір фото чи прев'ю, який можна завантажити через thumb. */
export interface PickedSize {
  type: string;
  width: number;
  height: number;
  /** Розмір у байтах, як його оголошує Telegram (для прогресивного JPEG — найбільший). */
  bytes: number;
}

/** Найбільша сторона прев'ю, яке віддаємо картинкою: цього досить, щоб роздивитися фото. */
export const PHOTO_INLINE_MAX_SIDE = 1280;

/** Документи-картинки, які клієнт MCP покаже як зображення. */
export const INLINE_IMAGE_MIME: ReadonlySet<string> = new Set(['image/jpeg', 'image/png', 'image/webp']);

function toNumber(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  const n = Number(typeof value === 'object' ? String(value) : value);
  return Number.isFinite(n) ? n : undefined;
}

/** Розміри, які мають ширину й висоту і завантажуються за типом. Stripped/Path/Empty — ні. */
function sizedEntries(sizes: readonly Api.TypePhotoSize[] | undefined): PickedSize[] {
  const out: PickedSize[] = [];
  for (const s of sizes ?? []) {
    if (s instanceof Api.PhotoSize) out.push({ type: s.type, width: s.w, height: s.h, bytes: s.size });
    else if (s instanceof Api.PhotoSizeProgressive) {
      out.push({ type: s.type, width: s.w, height: s.h, bytes: Math.max(0, ...s.sizes) });
    } else if (s instanceof Api.PhotoCachedSize) {
      out.push({ type: s.type, width: s.w, height: s.h, bytes: s.bytes.length });
    }
  }
  return out;
}

function larger(a: PickedSize, b: PickedSize): PickedSize {
  const areaA = a.width * a.height;
  const areaB = b.width * b.height;
  if (areaA !== areaB) return areaA > areaB ? a : b;
  return a.bytes >= b.bytes ? a : b;
}

/**
 * Найбільший розмір, довша сторона якого не більша за maxSide (зазвичай тип "y" або "x").
 * Якщо таких немає — найбільший доступний. Немає жодного — undefined.
 */
export function pickPhotoSize(
  sizes: readonly Api.TypePhotoSize[] | undefined,
  maxSide: number = PHOTO_INLINE_MAX_SIDE
): PickedSize | undefined {
  const all = sizedEntries(sizes);
  if (!all.length) return undefined;
  const fitting = all.filter((s) => Math.max(s.width, s.height) <= maxSide);
  return (fitting.length ? fitting : all).reduce(larger);
}

/** Найбільше прев'ю документа (без розмитого stripped-варіанта). */
export function pickThumb(thumbs: readonly Api.TypePhotoSize[] | undefined): PickedSize | undefined {
  const all = sizedEntries(thumbs);
  return all.length ? all.reduce(larger) : undefined;
}

/** Тип картинки за сигнатурою: Telegram не завжди вказує, у чому прев'ю. */
export function sniffImageMime(buffer: Buffer): string | undefined {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return 'image/png';
  }
  if (buffer.length >= 12 && buffer.toString('latin1', 0, 4) === 'RIFF' && buffer.toString('latin1', 8, 12) === 'WEBP') {
    return 'image/webp';
  }
  return undefined;
}

/** Опис документа з його DocumentAttribute*. */
export function describeDocument(doc: Api.Document): MediaInfo {
  const info: MediaInfo = { kind: 'document', mimeType: doc.mimeType };
  const size = toNumber(doc.size);
  if (size !== undefined) info.size = size;

  let sticker = false;
  let animated = false;
  let video: Api.DocumentAttributeVideo | undefined;
  let audio: Api.DocumentAttributeAudio | undefined;
  for (const attr of doc.attributes ?? []) {
    if (attr instanceof Api.DocumentAttributeFilename) {
      if (attr.fileName) info.fileName = attr.fileName;
    } else if (attr instanceof Api.DocumentAttributeImageSize) {
      info.width = attr.w;
      info.height = attr.h;
    } else if (attr instanceof Api.DocumentAttributeSticker) {
      sticker = true;
    } else if (attr instanceof Api.DocumentAttributeAnimated) {
      animated = true;
    } else if (attr instanceof Api.DocumentAttributeVideo) {
      video = attr;
    } else if (attr instanceof Api.DocumentAttributeAudio) {
      audio = attr;
    }
  }

  if (video) {
    info.width = video.w;
    info.height = video.h;
    const duration = toNumber(video.duration);
    if (duration !== undefined) info.duration = duration;
  }
  if (audio) {
    const duration = toNumber(audio.duration);
    if (duration !== undefined) info.duration = duration;
  }

  // Порядок важливий: відеостікер має і Sticker, і Video; GIF — і Animated, і Video.
  if (sticker) info.kind = 'sticker';
  else if (animated) info.kind = 'gif';
  else if (video) info.kind = video.roundMessage ? 'videoNote' : 'video';
  else if (audio) info.kind = audio.voice ? 'voice' : 'audio';
  return info;
}

/**
 * Опис вкладення для get_messages. Лише для фото й документів (файлів, які можна
 * отримати через get_media); для решти (геоточка, опитування, сторінка) — undefined.
 */
export function describeMedia(media: Api.TypeMessageMedia | undefined, groupedId?: unknown): MediaInfo | undefined {
  let info: MediaInfo | undefined;
  if (media instanceof Api.MessageMediaPhoto && media.photo instanceof Api.Photo) {
    const largest = pickPhotoSize(media.photo.sizes, Number.POSITIVE_INFINITY);
    info = { kind: 'photo' };
    if (largest) {
      info.width = largest.width;
      info.height = largest.height;
    }
  } else if (media instanceof Api.MessageMediaDocument && media.document instanceof Api.Document) {
    info = describeDocument(media.document);
  }
  if (info && groupedId !== undefined && groupedId !== null) info.groupedId = String(groupedId);
  return info;
}

const EXT_BY_MIME: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'audio/ogg': 'ogg',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'application/pdf': 'pdf',
  'application/x-tgsticker': 'tgs',
  'application/zip': 'zip',
  'text/plain': 'txt'
};

/** Ім'я для файлу без власного імені (фото, голосові, відео): тип + чат + повідомлення. */
export function fallbackFileName(kind: MediaKind, mimeType: string | undefined, chatId: string, messageId: number): string {
  const ext = (mimeType && EXT_BY_MIME[mimeType]) || 'bin';
  return `${kind}-${chatId}-${messageId}.${ext}`;
}

export function megabytes(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(1);
}

/** Ліміт TELEGRAM_MEDIA_MAX_BYTES: більші вкладення сервер не завантажує. Це штатна відмова, не збій. */
export function ensureMediaFits(bytes: number, max: number): void {
  if (bytes > max) {
    throw new ExpectedError(`Вкладення завелике: ${megabytes(bytes)} МБ при ліміті сервера ${megabytes(max)} МБ. Не завантажено.`, 'too_large');
  }
}
