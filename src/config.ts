import { z } from 'zod';

const bool = z
  .string()
  .transform((v) => ['1', 'true', 'yes', 'on'].includes(v.trim().toLowerCase()));

const schema = z.object({
  // --- HTTP ---
  HOST: z.string().default('127.0.0.1'),
  PORT: z.coerce.number().int().min(1).max(65535).default(6030),
  /** Зовнішня адреса сервера (issuer для OAuth). Без слеша в кінці. */
  PUBLIC_URL: z.url(),
  /** Скільки проксі перед застосунком (nginx = 1) — для правильного client IP. */
  TRUST_PROXY: z.coerce.number().int().min(0).max(5).default(1),

  // --- Логування ---
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent']).default('info'),
  LOG_PRETTY: bool.default(false),
  /** Файл, куди дублюються логи зі stdout. Порожньо — лише stdout. Читає його logging/logger.ts. */
  LOG_FILE: z.string().optional(),
  NODE_ENV: z.string().default('production'),

  // --- Telegram (MTProto, вхід як користувач) ---
  TELEGRAM_API_ID: z.coerce.number().int().positive(),
  TELEGRAM_API_HASH: z.string().min(16),
  /** Session string, отриманий скриптом `npm run login`. */
  TELEGRAM_SESSION: z.string().min(16),
  /** Таймаут одного запиту до Telegram, мс. */
  TELEGRAM_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  /** Дозволити інструмент send_message. Вимкнено — сервер лише читає. */
  TELEGRAM_SEND_ENABLED: bool.default(false),
  /** Запобіжник: скільки повідомлень на годину можна надіслати. */
  TELEGRAM_SEND_MAX_PER_HOUR: z.coerce.number().int().positive().default(20),
  /** Файлове сховище, з якого send_file бере файли. Інших адрес сервер не завантажує. Не задано — send_file вимкнений. */
  TELEGRAM_FILE_STORE_URL: z.url().optional(),
  /** Найбільший файл для send_file, МБ. Telegram стискає фото понад 10 МБ лише як документ. */
  TELEGRAM_FILE_MAX_MB: z.coerce.number().int().positive().max(2000).default(20),
  /** Ключ клієнта file-api. Без нього prepare_upload і send_file з file_id вимкнені, працюють лише посилання. */
  TELEGRAM_FILE_STORE_KEY: z.string().min(20).optional(),
  /** Бакет file-api, куди prepare_upload кладе файли (свій, з коротким терміном життя). */
  TELEGRAM_FILE_STORE_BUCKET: z.string().default('telegram'),
  /** get_media: картинку до цього розміру (байти) віддаємо вмістом, більшу — прев'ю або посиланням. */
  TELEGRAM_MEDIA_INLINE_MAX_BYTES: z.coerce.number().int().positive().default(1_500_000),
  /** get_media: найбільший файл, який сервер завантажує з Telegram (байти). Більший — відмова. */
  TELEGRAM_MEDIA_MAX_BYTES: z.coerce.number().int().positive().default(20 * 1024 * 1024),

  // --- OAuth ---
  /** Пароль, яким ви підтверджуєте вхід на сторінці авторизації конектора. */
  OAUTH_PASSWORD: z.string().min(12),
  /** Де зберігати зареєстрованих клієнтів і видані токени. */
  OAUTH_DATA_DIR: z.string().default('./data'),
  OAUTH_ACCESS_TTL_SEC: z.coerce.number().int().positive().default(3600),
  OAUTH_REFRESH_TTL_SEC: z.coerce.number().int().positive().default(60 * 60 * 24 * 30),
  /** Вимкнути динамічну реєстрацію клієнтів (тоді потрібні STATIC_CLIENT_*). */
  OAUTH_ALLOW_DCR: bool.default(true),
  /** Власний client_id/secret, якщо реєструвати клієнта вручну. */
  OAUTH_STATIC_CLIENT_ID: z.string().optional(),
  OAUTH_STATIC_CLIENT_SECRET: z.string().optional(),
  /** Кома-розділений список дозволених redirect_uri для статичного клієнта. */
  OAUTH_STATIC_REDIRECT_URIS: z.string().optional()
});

export type Config = z.infer<typeof schema> & {
  publicUrl: URL;
  mcpResourceUrl: URL;
  /** Є лише коли задано TELEGRAM_FILE_STORE_URL; без нього send_file і prepare_upload не реєструються. */
  fileStoreUrl?: URL;
  staticRedirectUris: string[];
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join('.') || '(root)'}: ${i.message}`).join('\n');
    throw new Error(`Некоректна конфігурація середовища:\n${issues}`);
  }
  const value = parsed.data;
  const publicUrl = new URL(value.PUBLIC_URL.replace(/\/+$/, ''));
  if (publicUrl.protocol !== 'https:' && publicUrl.hostname !== 'localhost' && publicUrl.hostname !== '127.0.0.1') {
    throw new Error('PUBLIC_URL має бути https (крім localhost).');
  }
  const fileStoreUrl = value.TELEGRAM_FILE_STORE_URL ? new URL(value.TELEGRAM_FILE_STORE_URL) : undefined;
  if (fileStoreUrl && fileStoreUrl.protocol !== 'https:' && fileStoreUrl.hostname !== 'localhost' && fileStoreUrl.hostname !== '127.0.0.1') {
    throw new Error('TELEGRAM_FILE_STORE_URL має бути https (крім localhost).');
  }
  if (!value.OAUTH_ALLOW_DCR && !value.OAUTH_STATIC_CLIENT_ID) {
    throw new Error('OAUTH_ALLOW_DCR=false потребує OAUTH_STATIC_CLIENT_ID.');
  }
  return {
    ...value,
    publicUrl,
    mcpResourceUrl: new URL('/mcp', publicUrl),
    fileStoreUrl,
    staticRedirectUris: (value.OAUTH_STATIC_REDIRECT_URIS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  };
}
