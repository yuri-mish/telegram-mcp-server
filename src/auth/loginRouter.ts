import express, { type Request, type Response, type Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { getLogger } from '../logging/logger.js';
import { LoginError, type OwnerPasswordProvider } from './provider.js';

const log = getLogger('auth.login');

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function page(options: { pendingId: string; clientName: string; sendEnabled: boolean; error?: string }): string {
  const error = options.error
    ? `<p class="err" role="alert">${escapeHtml(options.error)}</p>`
    : '';
  const sendChoice = options.sendEnabled
    ? `<label class="check"><input type="checkbox" name="allow_send" value="1"> Дозволити також надсилати повідомлення від мого імені</label>`
    : '';
  const note = options.sendEnabled
    ? 'Без галочки надається лише читання: список діалогів, повідомлення, пошук.'
    : 'Надається лише читання: список діалогів, повідомлення, пошук. Надсилання та зміни в акаунті недоступні.';
  return `<!doctype html>
<html lang="uk">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>Доступ до Telegram MCP</title>
<style>
  :root { color-scheme: light dark; --fg: #1a1a1a; --bg: #fbfbfa; --muted: #6b6b6b; --line: #dcdcd8; --accent: #2f6f4f; }
  @media (prefers-color-scheme: dark) {
    :root { --fg: #ececec; --bg: #1a1a19; --muted: #9a9a96; --line: #343432; --accent: #6dbd92; }
  }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px;
         font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; color: var(--fg); background: var(--bg); }
  main { width: 100%; max-width: 380px; border: 1px solid var(--line); border-radius: 12px; padding: 28px; background: var(--bg); }
  h1 { font-size: 17px; margin: 0 0 4px; }
  p.sub { margin: 0 0 20px; color: var(--muted); font-size: 13px; }
  label { display: block; font-size: 13px; margin-bottom: 6px; color: var(--muted); }
  input { width: 100%; padding: 10px 12px; font-size: 15px; border: 1px solid var(--line);
          border-radius: 8px; background: transparent; color: var(--fg); }
  .check { display: flex; gap: 8px; align-items: flex-start; margin: 16px 0 0; color: var(--fg); }
  .check input { width: auto; margin: 3px 0 0; }
  button { width: 100%; margin-top: 16px; padding: 10px 12px; font-size: 15px; font-weight: 500;
           border: 0; border-radius: 8px; background: var(--accent); color: #fff; cursor: pointer; }
  .err { margin: 0 0 14px; padding: 9px 11px; border-radius: 8px; font-size: 13px;
         background: color-mix(in srgb, #c0392b 14%, transparent); color: #c0392b; }
  .note { margin: 18px 0 0; font-size: 12px; color: var(--muted); }
</style>
</head>
<body>
<main>
  <h1>Доступ до Telegram MCP</h1>
  <p class="sub">Клієнт <strong>${escapeHtml(options.clientName)}</strong> просить доступ до вашого Telegram.</p>
  ${error}
  <form method="post" action="/login" autocomplete="off">
    <input type="hidden" name="pid" value="${escapeHtml(options.pendingId)}">
    <label for="password">Пароль доступу</label>
    <input id="password" name="password" type="password" required autofocus autocomplete="current-password">
    ${sendChoice}
    <button type="submit">Дозволити доступ</button>
  </form>
  <p class="note">${note}</p>
</main>
</body>
</html>`;
}

/** Сторінка підтвердження входу власником (крок між /authorize і видачею коду). */
export function loginRouter(provider: OwnerPasswordProvider): Router {
  const router = express.Router();
  router.use(express.urlencoded({ extended: false, limit: '8kb' }));

  const limiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 30,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'too_many_requests' }
  });

  router.get('/login', limiter, (req: Request, res: Response) => {
    const pendingId = typeof req.query.pid === 'string' ? req.query.pid : '';
    const pending = pendingId ? provider.getPending(pendingId) : undefined;
    if (!pending) {
      res.status(400).type('html').send(
        page({ pendingId: '', clientName: '—', sendEnabled: false, error: 'Посилання застаріле. Почніть підключення конектора заново.' })
      );
      return;
    }
    res
      .status(200)
      .type('html')
      .set('Cache-Control', 'no-store')
      .send(
        page({
          pendingId,
          clientName: pending.client.client_name ?? pending.client.client_id,
          sendEnabled: provider.sendEnabled
        })
      );
  });

  router.post('/login', limiter, (req: Request, res: Response) => {
    const body = req.body as { pid?: unknown; password?: unknown; allow_send?: unknown };
    const pendingId = typeof body.pid === 'string' ? body.pid : '';
    // Вставка з менеджера паролів часто тягне пробіл або перенос рядка.
    const password = typeof body.password === 'string' ? body.password.trim() : '';
    const pending = pendingId ? provider.getPending(pendingId) : undefined;
    const clientName = pending?.client.client_name ?? pending?.client.client_id ?? '—';

    try {
      const { redirectTo } = provider.approve(pendingId, password, body.allow_send === '1');
      res.set('Cache-Control', 'no-store').redirect(302, redirectTo);
    } catch (err) {
      const blockedMs = provider.blockedForMs;
      const text =
        blockedMs > 0
          ? `Забагато спроб. Спробуйте за ${Math.ceil(blockedMs / 60000)} хв.`
          : err instanceof LoginError
            ? err.uiMessage
            : 'Не вдалося підтвердити доступ.';
      const status = blockedMs > 0 ? 429 : err instanceof LoginError ? err.status : 400;
      log.warn({ op: 'auth.login.reject', clientId: pending?.client.client_id, status }, 'login rejected');
      res
        .status(status)
        .type('html')
        .set('Cache-Control', 'no-store')
        .send(page({ pendingId, clientName, sendEnabled: provider.sendEnabled, error: text }));
    }
  });

  return router;
}
