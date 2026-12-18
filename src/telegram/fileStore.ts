import type { Config } from '../config.js';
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
    throw new Error('Це не посилання. Потрібне посилання з файлового сховища (кнопка «Поділитися»).');
  }
  if (url.origin !== store.origin || !LINK_PATH.test(url.pathname) || url.search || url.username) {
    throw new Error(`Приймаються лише посилання на файли з ${store.host} (кнопка «Поділитися»). Нічого не надіслано.`);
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
      throw new Error('Файл зараз відновлюється з архіву сховища. Спробуйте за хвилину-дві.');
    }
    if (response.status === 404) throw new Error('Файл за цим посиланням не знайдено.');
    if (response.status === 410) throw new Error('Посилання відкликане або протерміноване.');
    if (!response.ok || !response.body) throw new Error(`Сховище відповіло ${response.status}. Нічого не надіслано.`);

    const declared = Number(response.headers.get('content-length') ?? 0);
    if (declared > limit) throw new Error(`Файл більший за ${config.TELEGRAM_FILE_MAX_MB} МБ.`);

    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of response.body) {
      total += chunk.byteLength;
      if (total > limit) throw new Error(`Файл більший за ${config.TELEGRAM_FILE_MAX_MB} МБ.`);
      chunks.push(Buffer.from(chunk));
    }
    if (total === 0) throw new Error('Файл порожній.');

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
}

/**
 * Заводить у бакеті сервера порожній файл і повертає одноразове посилання для PUT.
 * Байти заливає сам Claude (curl -T), сервер їх не бачить до send_file.
 */
export async function prepareUpload(config: Config, fileName: string): Promise<PreparedUpload> {
  const name = safeName(fileName);
  return withOperation(log, 'files.prepareUpload', { bucket: config.TELEGRAM_FILE_STORE_BUCKET }, async (l) => {
    const ttlSeconds = 3600;
    const { status, data } = await storeApi(config, '/v1/files', {
      bucket: config.TELEGRAM_FILE_STORE_BUCKET,
      originalName: name,
      ttlSeconds,
      maxBytes: config.TELEGRAM_FILE_MAX_MB * 1024 * 1024
    });
    if (status !== 201 || typeof data.id !== 'string' || typeof data.uploadUrl !== 'string') {
      l.warn({ status, code: data.code }, 'file store refused to create file');
      throw new Error(`Сховище не створило файл (${status}${data.code ? `, ${String(data.code)}` : ''}).`);
    }
    l.info({ fileId: data.id }, 'upload prepared');
    return {
      fileId: data.id,
      uploadUrl: data.uploadUrl,
      maxBytes: Number(data.maxBytes ?? 0),
      uploadExpiresAt: new Date(Date.now() + ttlSeconds * 1000).toISOString()
    };
  });
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Файл, залитий через prepareUpload: сховище видає коротке підписане посилання лише
 * на файли клієнта сервера, тож чужий file_id сюди не пролізе.
 */
export async function downloadUploaded(config: Config, fileId: string): Promise<DownloadedFile> {
  if (!UUID.test(fileId)) throw new Error('file_id має бути таким, як його повернув prepare_upload.');
  const { status, data } = await storeApi(config, `/v1/files/${fileId}/sign`, { ttlSeconds: 300 });
  if (status === 404) throw new Error('Файл із таким file_id не знайдено (або він уже видалений). Нічого не надіслано.');
  if (status !== 200 || typeof data.url !== 'string') throw new Error(`Сховище відповіло ${status}. Нічого не надіслано.`);
  try {
    return await downloadFile(config, data.url);
  } catch (err) {
    // Порожній файл = Claude ще не залив байти або заливка не вдалася.
    if (err instanceof Error && /не знайдено|порожній/.test(err.message)) {
      throw new Error('Файл ще не залитий у сховище: спершу виконайте PUT на upload_url з prepare_upload. Нічого не надіслано.');
    }
    throw err;
  }
}
