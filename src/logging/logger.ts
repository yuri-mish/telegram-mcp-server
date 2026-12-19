import { hostname } from 'node:os';
import pino, { type Logger, type LoggerOptions } from 'pino';
import { SERVICE_COMMIT, SERVICE_NAME, SERVICE_VERSION } from '../version.js';
import { currentTrace, runInSpan } from './context.js';
import { ExpectedError, isLogged, markLogged } from '../errors.js';
import { REDACT_CENSOR, REDACT_PATHS } from './redact.js';

export type { Logger };

/**
 * Кореневий логер створюється лінизно, при першому getLogger().
 * Так модулі можуть оголошувати свій логер на рівні модуля, попри підйом імпортів ESM.
 * Рівень і формат — зі змінних середовища, без змін у коді.
 */
let root: Logger | undefined;

/**
 * Серіалізатор err/error. Стандартний з pino вважає помилкою будь-який об'єкт із message
 * і переписав би вже готовий опис відмови ({ type, code, message }) на type "Object" з порожнім stack.
 * Тож він — лише для справжніх Error; ExpectedError — коротко, без стеку; решта — як є.
 */
export function serializeErr(err: unknown): unknown {
  if (err instanceof ExpectedError) return { type: err.name, code: err.code, message: err.message };
  if (err instanceof Error) return pino.stdSerializers.err(err);
  return err;
}

const LEVELS = new Set(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent']);

function buildRoot(): Logger {
  const envLevel = (process.env.LOG_LEVEL ?? 'info').toLowerCase();
  const level = LEVELS.has(envLevel) ? envLevel : 'info';
  const pretty = ['1', 'true', 'yes', 'on'].includes((process.env.LOG_PRETTY ?? '').toLowerCase());

  const options: LoggerOptions = {
    level,
    base: {
      service: SERVICE_NAME,
      version: SERVICE_VERSION,
      commit: SERVICE_COMMIT,
      env: process.env.NODE_ENV ?? 'production',
      pid: process.pid,
      host: hostname()
    },
    // ISO-час замість epoch — щоб логи читалися без постобробки.
    timestamp: () => `,"time":"${new Date().toISOString()}"`,
    formatters: {
      // Рівень як текст ("info"), а не число.
      level: (label) => ({ level: label })
    },
    redact: { paths: REDACT_PATHS, censor: REDACT_CENSOR },
    serializers: {
      err: serializeErr,
      error: serializeErr
    },
    // traceId/requestId/spanId підмішуються автоматично з AsyncLocalStorage —
    // жоден виклик не мусить передавати їх руками.
    mixin() {
      const ctx = currentTrace();
      if (!ctx) return {};
      const out: Record<string, string> = { traceId: ctx.traceId, requestId: ctx.requestId };
      if (ctx.spanId) out.spanId = ctx.spanId;
      if (ctx.parentSpanId) out.parentSpanId = ctx.parentSpanId;
      if (ctx.sub) out.sub = ctx.sub;
      if (ctx.clientId) out.clientId = ctx.clientId;
      return out;
    }
  };

  if (pretty) {
    return pino(options, pino.transport({ target: 'pino-pretty', options: { colorize: true, translateTime: false } }));
  }

  // Журнал docker зникає разом із контейнером при кожному розгортанні,
  // тому рядки дублюються у файл на диску сервера. Дозапис (append) потрібен,
  // щоб ротація через copytruncate не лишала дірок.
  const file = process.env.LOG_FILE?.trim();
  if (!file) return pino(options);
  // level: 'trace' — фільтрує сам логер, інакше multistream відкинув би debug.
  return pino(
    options,
    pino.multistream([
      { level: 'trace', stream: process.stdout },
      { level: 'trace', stream: pino.destination({ dest: file, append: true, mkdir: true, sync: true }) }
    ])
  );
}

/** Логер компонента; поле `module` присутнє в кожному рядку. */
export function getLogger(module: string): Logger {
  root ??= buildRoot();
  return root.child({ module });
}

export interface OperationMeta {
  [key: string]: unknown;
}

/**
 * Обгортка операції: власний span, лог старту й завершення, тривалість, помилка зі стеком.
 * Усе, що має початок і кінець (HTTP-запит, виклик інструмента, запит до Telegram),
 * проходить через неї — щоб тривалість і результат були в логах завжди.
 */
export async function withOperation<T>(
  log: Logger,
  op: string,
  meta: OperationMeta,
  fn: (log: Logger) => Promise<T>
): Promise<T> {
  return runInSpan(async () => {
    const scoped = log.child({ op });
    const startedAt = process.hrtime.bigint();
    scoped.debug({ ...meta, phase: 'start' }, `${op} start`);
    try {
      const result = await fn(scoped);
      const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
      scoped.info({ ...meta, phase: 'end', outcome: 'ok', durationMs: round(durationMs) }, `${op} ok`);
      return result;
    } catch (err) {
      const durationMs = round(Number(process.hrtime.bigint() - startedAt) / 1e6);
      const expected = err instanceof ExpectedError;
      const outcome = expected ? 'rejected' : 'error';
      const verb = expected ? 'rejected' : 'failed';
      // Одна відмова — один рядок warn/error, від найглибшої операції; зовнішні лише позначають кінець на debug.
      // traceId спільний, тож ланцюжок операцій видно й так.
      if (isLogged(err)) {
        const errType = err instanceof Error ? err.name : typeof err;
        scoped.debug({ ...meta, phase: 'end', outcome, durationMs, errType }, `${op} ${verb}`);
      } else if (expected) {
        scoped.warn(
          { ...meta, phase: 'end', outcome, durationMs, err: { type: err.name, code: err.code, message: err.message } },
          `${op} ${verb}`
        );
      } else {
        scoped.error({ ...meta, phase: 'end', outcome, durationMs, err }, `${op} ${verb}`);
      }
      markLogged(err);
      throw err;
    }
  });
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}
