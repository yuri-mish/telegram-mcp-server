import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { newId, runWithTrace, traceIdFromHeaders } from './context.js';
import { getLogger } from './logger.js';


/**
 * Мідлвар трасування: бере traceId із вхідного заголовка (traceparent / x-request-id),
 * інакше генерує новий, кладе його в AsyncLocalStorage на весь час обробки
 * і повертає клієнту в заголовках `x-request-id` та `x-trace-id`.
 */
export function traceMiddleware(): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const traceId = traceIdFromHeaders(req.headers as Record<string, unknown>) ?? newId();
    const requestId = newId(8);
    res.setHeader('x-trace-id', traceId);
    res.setHeader('x-request-id', requestId);
    runWithTrace({ traceId, requestId, spanId: requestId }, () => next());
  };
}

/** Логування HTTP-запиту: один рядок на завершений запит, з тривалістю і статусом. */
export function requestLogMiddleware(): RequestHandler {
  const logger = getLogger('http');
  return (req: Request, res: Response, next: NextFunction) => {
    const startedAt = process.hrtime.bigint();
    res.on('finish', () => {
      const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
      const payload = {
        op: 'http.request',
        method: req.method,
        path: req.path,
        status: res.statusCode,
        durationMs: Math.round(durationMs * 1000) / 1000,
        ip: req.ip,
        ua: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'].slice(0, 120) : undefined,
        bytes: Number(res.getHeader('content-length') ?? 0) || undefined
      };
      if (res.statusCode >= 500) logger.error(payload, 'http request failed');
      else if (res.statusCode >= 400) logger.warn(payload, 'http request rejected');
      // Docker перевіряє /healthz кожні 30 с — на рівні info це засмітило б журнал.
      else if (req.path === '/healthz') logger.debug(payload, 'http request');
      else logger.info(payload, 'http request');
    });
    next();
  };
}

/** Останній рубіж: будь-яка неперехоплена помилка стає JSON-рядком рівня error. */
export function errorMiddleware(): (err: unknown, req: Request, res: Response, next: NextFunction) => void {
  const logger = getLogger('http');
  return (err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    logger.error({ op: 'http.unhandled', err }, 'unhandled error');
    if (res.headersSent) return;
    res.status(500).json({ error: 'server_error' });
  };
}
