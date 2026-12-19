import { randomUUID } from 'node:crypto';
import type { Config } from '../config.js';
import { ExpectedError } from '../errors.js';
import { getLogger, withOperation } from '../logging/logger.js';
import { fingerprint } from '../logging/redact.js';
import { currentTrace } from '../logging/context.js';

const log = getLogger('telegram.fileStore');

/**
 * Наскрізне відстеження: traceId поточної операції йде у сховище заголовком x-trace-id,
 * file-api бере його за свій traceId — один і той самий id у логах обох сервісів.
 */
function traceHeaders(): Record<string, string> {
  const traceId = currentTrace()?.traceId;
  return traceId ? { 'x-trace-id': traceId } : {};
}

export interface DownloadedFile {
  name: string;
  mime: string;
  buffer: Buffer;
}

/** Постійне посилання «Поділитися» (/v1/s/<uuid>) або підписане (/v1/d/<токен>). */
const LINK_PATH = /^\/v1\/(s\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|d\/[A-Za-z0-9._~-]{16,})$/i;

/**
 * Перевіряє, що посилання веде саме у файлове сховище власника.
 * Інших адрес сервер не завантажує: інакше через нього можна було б дістатися
 * внутрішніх сервісів або підсунути довільний файл з інтернету.
 */
/** Адреса сховища; без неї файлові інструменти не реєструються, тож тут це лише страховка. */
function storeUrl(config: Config): URL {
  if (!config.fileStoreUrl) throw new Error('Файлове сховище не налаштоване на сервері. Нічого не надіслано.');
  return config.fileStoreUrl;
}

export function checkFileLink(config: Config, link: string): URL {
  const store = storeUrl(config);
  let url: URL;
  try {
    url = new URL(link.trim());
  } catch {
    throw new ExpectedError('Це не посилання. Потрібне посилання з файлового сховища (кнопка «Поділитися»).', 'invalid_link');
  }
  if (url.origin !== store.origin || !LINK_PATH.test(url.pathname) || url.search || url.username) {
    throw new ExpectedError(`Приймаються лише посилання на файли з ${store.host} (кнопка «Поділитися»). Нічого не надіслано.`, 'foreign_link');
  }
  return url;
}

/** Ім'я з Content-Disposition (filename*=UTF-8''... або filename="..."). */
function fileNameFrom(header: string | null): string | undefined {
  if (!header) return undefined;
  const star = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(header);
  if (star?.[1]) {
    try {
      return decodeURIComponent(star[1].trim());
    } catch {
      /* далі пробуємо звичайне filename */
    }
  }
  const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(header);
  return plain?.[1]?.trim();
}

/** Без шляхів і керувальних символів — ім'я потрапляє в Telegram як є. */
function safeName(name: string | undefined): string {
  const cleaned = (name ?? '')
    .replace(/[\\/]/g, '_')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, 200);
  return cleaned || 'file';
}

/**
 * Завантажує файл у пам'ять із жорсткою межею розміру.
 * У логах — відбиток посилання, тип і розмір; ім'я файлу та саме посилання не пишуться.
 */
export async function downloadFile(config: Config, link: string): Promise<DownloadedFile> {
  const url = checkFileLink(config, link);
  const limit = config.TELEGRAM_FILE_MAX_MB * 1024 * 1024;

  return withOperation(log, 'files.download', { host: url.host, linkFp: fingerprint(url.href) }, async (l) => {
    let response: Response;
    try {
      response = await fetch(url, {
        // Сховище віддає файл одразу; переадресація означала б іншу адресу, яку ми не перевіряли.
        redirect: 'error',
        headers: traceHeaders(),
        signal: AbortSignal.timeout(config.TELEGRAM_TIMEOUT_MS * 2)
      });
    } catch (err) {
      l.warn({ err }, 'file store unreachable');
      throw new Error('Не вдалося завантажити файл зі сховища. Нічого не надіслано.');
    }

    if (response.status === 202) {
      throw new ExpectedError('Файл зараз відновлюється з архіву сховища. Спробуйте за хвилину-дві.', 'restoring');
    }
    if (response.status === 404) throw new ExpectedError('Файл за цим посиланням не знайдено.', 'not_found');
    if (response.status === 410) throw new ExpectedError('Посилання відкликане або протерміноване.', 'link_gone');
    if (!response.ok || !response.body) throw new Error(`Сховище відповіло ${response.status}. Нічого не надіслано.`);

    const declared = Number(response.headers.get('content-length') ?? 0);
    if (declared > limit) throw new ExpectedError(`Файл більший за ${config.TELEGRAM_FILE_MAX_MB} МБ.`, 'too_large');

    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of response.body) {
      total += chunk.byteLength;
      if (total > limit) throw new ExpectedError(`Файл більший за ${config.TELEGRAM_FILE_MAX_MB} МБ.`, 'too_large');
      chunks.push(Buffer.from(chunk));
    }
    if (total === 0) throw new ExpectedError('Файл порожній.', 'empty_file');

    const mime = (response.headers.get('content-type') ?? 'application/octet-stream').split(';')[0]!.trim().toLowerCase();
    l.info({ bytes: total, mime }, 'file downloaded');
    return { name: safeName(fileNameFrom(response.headers.get('content-disposition'))), mime, buffer: Buffer.concat(chunks) };
  });
}

/** Виклик API сховища від імені сервера. Ключ і посилання в логи не потрапляють. */
async function storeApi(config: Config, path: string, body: unknown): Promise<{ status: number; data: Record<string, unknown> }> {
  if (!config.TELEGRAM_FILE_STORE_KEY) throw new Error('Завантаження у сховище не налаштоване на сервері.');
  let response: Response;
  try {
    response = await fetch(new URL(path, storeUrl(config)), {
      method: 'POST',
      redirect: 'error',
      headers: { ...traceHeaders(), authorization: `Bearer ${config.TELEGRAM_FILE_STORE_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(config.TELEGRAM_TIMEOUT_MS)
    });
  } catch (err) {
    log.warn({ op: 'files.api', err }, 'file store unreachable');
    throw new Error('Сховище файлів недоступне. Спробуйте пізніше.');
  }
  const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: response.status, data };
}

export interface PreparedUpload {
  fileId: string;
  uploadUrl: string;
  maxBytes: number;
  uploadExpiresAt: string;
  /** До коли сховище тримає файл (TTL бакета), якщо воно це повідомило. */
  storedUntil?: string;
  /** Посилання на читання; до заливки відповідає 404. Сховище до 1.0.9 його не видає. */
  downloadUrl?: string;
  downloadExpiresAt?: string;
}

/** Посилання на читання живе стільки ж, скільки файл у бакеті telegram (добу). */
const STORED_LINK_TTL_SEC = 86_400;

/**
 * Заводить у бакеті сервера порожній файл і повертає одноразове посилання для PUT.
 * Байти заливає сам Claude (curl -T), сервер їх не бачить до send_file.
 */
export async function prepareUpload(config: Config, fileName: string, opts: { maxBytes?: number } = {}): Promise<PreparedUpload> {
  const name = safeName(fileName);
  return withOperation(log, 'files.prepareUpload', { bucket: config.TELEGRAM_FILE_STORE_BUCKET }, async (l) => {
    const ttlSeconds = 3600;
    const { status, data } = await storeApi(config, '/v1/files', {
      bucket: config.TELEGRAM_FILE_STORE_BUCKET,
      originalName: name,
      ttlSeconds,
      maxBytes: opts.maxBytes ?? config.TELEGRAM_FILE_MAX_MB * 1024 * 1024,
      // посилання на читання одразу — без окремого /sign після заливки
      download: { ttlSeconds: STORED_LINK_TTL_SEC }
    });
    // Лишається error: бакет мав би існувати, а квоту й розмір сховище перевіряє вже на PUT.
    if (status !== 201 || typeof data.id !== 'string' || typeof data.uploadUrl !== 'string') {
      l.warn({ status, code: data.code }, 'file store refused to create file');
      throw new Error(`Сховище не створило файл (${status}${data.code ? `, ${String(data.code)}` : ''}).`);
    }
    l.info({ fileId: data.id }, 'upload prepared');
    return {
      fileId: data.id,
      uploadUrl: data.uploadUrl,
      maxBytes: Number(data.maxBytes ?? 0),
      uploadExpiresAt: new Date(Date.now() + ttlSeconds * 1000).toISOString(),
      ...(typeof data.expiresAt === 'string' ? { storedUntil: data.expiresAt } : {}),
      ...(typeof data.downloadUrl === 'string' && typeof data.downloadExpiresAt === 'string'
        ? { downloadUrl: data.downloadUrl, downloadExpiresAt: data.downloadExpiresAt }
        : {})
    };
  });
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Файл, залитий через prepareUpload: сховище видає коротке підписане посилання лише
 * на файли клієнта сервера, тож чужий file_id сюди не пролізе.
 */
export async function downloadUploaded(config: Config, fileId: string): Promise<DownloadedFile> {
  if (!UUID.test(fileId)) throw new ExpectedError('file_id має бути таким, як його повернув prepare_upload.', 'invalid_file_id');
  const { status, data } = await storeApi(config, `/v1/files/${fileId}/sign`, { ttlSeconds: 300 });
  if (status === 404) throw new ExpectedError('Файл із таким file_id не знайдено (або він уже видалений). Нічого не надіслано.', 'not_found');
  if (status !== 200 || typeof data.url !== 'string') throw new Error(`Сховище відповіло ${status}. Нічого не надіслано.`);
  try {
    return await downloadFile(config, data.url);
  } catch (err) {
    // Порожній файл = Claude ще не залив байти або заливка не вдалася.
    if (err instanceof Error && /не знайдено|порожній/.test(err.message)) {
      // cause — щоб зовнішня операція впізнала вже залоговану відмову і не писала другий рядок.
      throw new ExpectedError('Файл ще не залитий у сховище: спершу виконайте PUT на upload_url з prepare_upload. Нічого не надіслано.', 'not_uploaded', {
        cause: err
      });
    }
    throw err;
  }
}

export interface SignedLink {
  url: string;
  expiresAt: string;
}

/**
 * Підписане посилання на читання файлу сервера за file_id. Сховище видає його лише на
 * файли клієнта сервера; саме посилання в логи не пишеться, лише відбиток.
 */
export async function signDownload(config: Config, fileId: string, ttlSeconds: number): Promise<SignedLink> {
  if (!UUID.test(fileId)) throw new ExpectedError('Некоректний file_id.', 'invalid_file_id');
  const { status, data } = await storeApi(config, `/v1/files/${fileId}/sign`, { ttlSeconds });
  if (status === 404) throw new ExpectedError('Файл із таким file_id не знайдено (або він уже видалений).', 'not_found');
  if (status !== 200 || typeof data.url !== 'string') throw new Error(`Сховище відповіло ${status}.`);
  const expiresAt = typeof data.expiresAt === 'string' ? data.expiresAt : new Date(Date.now() + ttlSeconds * 1000).toISOString();
  return { url: data.url, expiresAt };
}

export interface StoredFile {
  fileId: string;
  url: string;
  urlExpiresAt: string;
  storedUntil?: string;
}

/**
 * Кладе байти, отримані сервером (вкладення з Telegram), у бакет сервера одним запитом:
 * сховище створює файл, приймає байти й одразу повертає file_id і посилання на читання.
 * У логах — розмір, тип, file_id і відбиток посилання; ім'я файлу й посилання не пишуться.
 */
export async function storeFile(config: Config, fileName: string, mime: string, buffer: Buffer): Promise<StoredFile> {
  const store = storeUrl(config);
  return withOperation(log, 'files.store', { bucket: config.TELEGRAM_FILE_STORE_BUCKET, bytes: buffer.length, mime }, async (l) => {
    if (!config.TELEGRAM_FILE_STORE_KEY) throw new Error('Завантаження у сховище не налаштоване на сервері.');
    const url = new URL(`/v1/buckets/${encodeURIComponent(config.TELEGRAM_FILE_STORE_BUCKET)}/upload`, store);
    url.searchParams.set('name', safeName(fileName));
    url.searchParams.set('link', String(STORED_LINK_TTL_SEC));

    let response: Response;
    try {
      response = await fetch(url, {
        method: 'PUT',
        redirect: 'error',
        headers: {
          ...traceHeaders(),
          authorization: `Bearer ${config.TELEGRAM_FILE_STORE_KEY}`,
          'content-type': mime,
          // повтор того самого запиту (обрив після заливки) не створить другий файл
          'idempotency-key': `tg-${randomUUID()}`
        },
        body: new Uint8Array(buffer),
        signal: AbortSignal.timeout(config.TELEGRAM_TIMEOUT_MS * 2)
      });
    } catch (err) {
      l.warn({ err }, 'file store unreachable');
      throw new Error('Не вдалося залити файл у сховище. Спробуйте пізніше.');
    }
    const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (response.status === 413) {
      throw data.code === 'quota_exceeded'
        ? new ExpectedError('У сховищі вичерпано квоту бакета.', 'quota_exceeded')
        : new ExpectedError('Файл завеликий для сховища.', 'too_large');
    }
    if (
      (response.status !== 201 && response.status !== 200) ||
      typeof data.id !== 'string' ||
      typeof data.url !== 'string' ||
      typeof data.urlExpiresAt !== 'string'
    ) {
      l.warn({ status: response.status, code: data.code }, 'file store refused upload');
      throw new Error(`Сховище не прийняло файл (${response.status}${data.code ? `, ${String(data.code)}` : ''}).`);
    }
    // посилання видає сховище; на іншу адресу байти власника нікого не поведуть
    if (new URL(data.url).origin !== store.origin) {
      l.warn({ linkFp: fingerprint(data.url) }, 'download url points outside the file store');
      throw new Error('Сховище повернуло посилання на іншу адресу.');
    }

    l.info({ fileId: data.id, linkFp: fingerprint(data.url) }, 'file stored');
    const stored: StoredFile = { fileId: data.id, url: data.url, urlExpiresAt: data.urlExpiresAt };
    if (typeof data.storedUntil === 'string') stored.storedUntil = data.storedUntil;
    return stored;
  });
}
