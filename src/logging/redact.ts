/**
 * Маскування секретів і персональних даних.
 * Правило: у логи не потрапляють токени, session string, api_hash, паролі,
 * номери телефонів і текст повідомлень.
 */

/** Шляхи, які pino вирізає повністю. */
export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["proxy-authorization"]',
  'res.headers["set-cookie"]',
  'headers.authorization',
  'headers.cookie',
  'password',
  '*.password',
  'client_secret',
  '*.client_secret',
  'access_token',
  '*.access_token',
  'refresh_token',
  '*.refresh_token',
  'code_verifier',
  '*.code_verifier',
  'authorization_code',
  '*.authorization_code',
  'session',
  '*.session',
  'sessionString',
  '*.sessionString',
  'apiHash',
  '*.apiHash',
  'api_hash',
  '*.api_hash',
  'phone',
  '*.phone',
  'phoneNumber',
  '*.phoneNumber',
  'text',
  '*.text'
];

export const REDACT_CENSOR = '[redacted]';

/** Короткий необоротний відбиток секрету — щоб розрізняти значення, не розкриваючи їх. */
export function fingerprint(value: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < value.length; i++) {
    h1 = Math.imul(h1 ^ value.charCodeAt(i), 0x01000193);
    h2 = Math.imul(h2 ^ value.charCodeAt(value.length - 1 - i), 0x85ebca6b);
  }
  return ((h1 >>> 0).toString(16) + (h2 >>> 0).toString(16)).slice(0, 12);
}

/** Телефон у логах — лише код країни та дві останні цифри. */
export function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  if (digits.length < 6) return '***';
  return `+${digits.slice(0, 2)}***${digits.slice(-2)}`;
}

/** Замість тексту повідомлення — тільки його довжина. */
export function textMeta(text: string | undefined | null): { length: number } {
  return { length: text ? text.length : 0 };
}
