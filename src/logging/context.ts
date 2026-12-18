import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

/**
 * Наскрізний контекст відстеження однієї операції.
 * traceId живе від вхідного HTTP-запиту до останнього виклику Telegram,
 * spanId ідентифікує вкладену операцію (виклик інструмента, запит до MTProto).
 */
export interface TraceContext {
  /** Ідентифікатор усієї операції; приймається з заголовка або генерується. */
  traceId: string;
  /** Ідентифікатор конкретного HTTP-запиту всередині трасування. */
  requestId: string;
  /** Поточний span (вкладена операція). */
  spanId?: string;
  /** Батьківський span. */
  parentSpanId?: string;
  /** Суб'єкт, якому видано токен (OAuth sub), без персональних даних. */
  sub?: string;
  /** Ім'я клієнта OAuth (конектор), якщо відоме. */
  clientId?: string;
}

const storage = new AsyncLocalStorage<TraceContext>();

export function newId(bytes: 16 | 8 = 16): string {
  return bytes === 16 ? randomUUID().replaceAll('-', '') : randomUUID().replaceAll('-', '').slice(0, 16);
}

/** Чи схожий рядок на валідний ідентифікатор трасування (щоб не тягнути сміття з мережі в логи). */
const ID_RE = /^[A-Za-z0-9._-]{8,128}$/;

/** Витягує traceId з W3C `traceparent` або з `x-request-id` / `x-trace-id`. */
export function traceIdFromHeaders(headers: Record<string, unknown>): string | undefined {
  const traceparent = headers['traceparent'];
  if (typeof traceparent === 'string') {
    const parts = traceparent.split('-');
    if (parts.length >= 3 && parts[1] && /^[0-9a-f]{32}$/.test(parts[1])) return parts[1];
  }
  for (const key of ['x-trace-id', 'x-request-id', 'x-correlation-id'] as const) {
    const value = headers[key];
    if (typeof value === 'string' && ID_RE.test(value)) return value;
  }
  return undefined;
}

export function runWithTrace<T>(ctx: TraceContext, fn: () => T): T {
  return storage.run(ctx, fn);
}

/** Запускає вкладений span, успадковуючи traceId. */
export function runInSpan<T>(fn: () => T): T {
  const parent = currentTrace();
  if (!parent) return runWithTrace({ traceId: newId(), requestId: newId(8), spanId: newId(8) }, fn);
  return storage.run({ ...parent, parentSpanId: parent.spanId, spanId: newId(8) }, fn);
}

export function currentTrace(): TraceContext | undefined {
  return storage.getStore();
}

/** Доповнює поточний контекст (напр. після перевірки токена). */
export function enrichTrace(patch: Partial<TraceContext>): void {
  const ctx = storage.getStore();
  if (ctx) Object.assign(ctx, patch);
}
