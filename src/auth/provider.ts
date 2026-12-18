import { timingSafeEqual } from 'node:crypto';
import type { Response } from 'express';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import type { AuthorizationParams, OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import {
  InvalidGrantError,
  InvalidRequestError,
  InvalidTokenError,
  ServerError
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { OAuthClientInformationFull, OAuthTokenRevocationRequest, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import type { Config } from '../config.js';
import { getLogger } from '../logging/logger.js';
import { fingerprint } from '../logging/redact.js';
import { AuthStore, newSecret } from './store.js';

/**
 * Помилка кроку входу власника. Несе текст для сторінки /login українською;
 * помилки протоколу OAuth лишаються ASCII, бо йдуть у HTTP-заголовки.
 */
export class LoginError extends Error {
  constructor(
    readonly uiMessage: string,
    readonly status: number
  ) {
    super(uiMessage);
    this.name = 'LoginError';
  }
}

const log = getLogger('auth.provider');

/** Області доступу: читання є завжди, надсилання — лише якщо увімкнене на сервері. */
export const SCOPE_READ = 'telegram:read';
export const SCOPE_SEND = 'telegram:send';

export function supportedScopes(config: Config): string[] {
  return config.TELEGRAM_SEND_ENABLED ? [SCOPE_READ, SCOPE_SEND] : [SCOPE_READ];
}

/** Власник сервера — єдиний суб'єкт, якому видаються токени. */
const OWNER_SUB = 'owner';

interface PendingAuthorization {
  clientId: string;
  params: AuthorizationParams;
  expiresAt: number;
}

interface AuthorizationCode {
  clientId: string;
  codeChallenge: string;
  redirectUri: string;
  scopes: string[];
  resource?: string;
  expiresAt: number;
}

const PENDING_TTL_MS = 10 * 60 * 1000;
const CODE_TTL_MS = 5 * 60 * 1000;

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    // Порівнюємо однакову довжину, щоб не зливати її через час відповіді.
    timingSafeEqual(bufA, bufA);
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

class ClientsStore implements OAuthRegisteredClientsStore {
  constructor(
    private readonly store: AuthStore,
    private readonly config: Config
  ) {
    const staticId = config.OAUTH_STATIC_CLIENT_ID;
    if (staticId && !store.getClient(staticId)) {
      const client: OAuthClientInformationFull = {
        client_id: staticId,
        redirect_uris: config.staticRedirectUris,
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: config.OAUTH_STATIC_CLIENT_SECRET ? 'client_secret_post' : 'none',
        scope: supportedScopes(config).join(' '),
        client_name: 'static'
      };
      if (config.OAUTH_STATIC_CLIENT_SECRET) client.client_secret = config.OAUTH_STATIC_CLIENT_SECRET;
      store.putClient(client);
    }
  }

  getClient(clientId: string): OAuthClientInformationFull | undefined {
    return this.store.getClient(clientId);
  }

  registerClient(
    client: Omit<OAuthClientInformationFull, 'client_id' | 'client_id_issued_at'>
  ): OAuthClientInformationFull {
    if (!this.config.OAUTH_ALLOW_DCR) {
      throw new InvalidRequestError('Dynamic client registration is disabled on this server.');
    }
    const full = client as OAuthClientInformationFull;
    if (!full.client_id) {
      throw new ServerError('Client registration without client_id.');
    }
    return this.store.putClient({ ...full, scope: full.scope ?? supportedScopes(this.config).join(' ') });
  }
}

/**
 * Сервер авторизації для одного користувача: підтвердження входу —
 * пароль із OAUTH_PASSWORD на сторінці /login. PKCE перевіряє сам MCP SDK.
 */
export class OwnerPasswordProvider implements OAuthServerProvider {
  readonly clientsStore: OAuthRegisteredClientsStore;

  private readonly pending = new Map<string, PendingAuthorization>();
  private readonly codes = new Map<string, AuthorizationCode>();
  /** Лічильник невдалих спроб пароля, щоб його не перебрали. */
  private failures: { count: number; blockedUntil: number } = { count: 0, blockedUntil: 0 };

  constructor(
    private readonly config: Config,
    private readonly store: AuthStore
  ) {
    this.clientsStore = new ClientsStore(store, config);
  }

  // --- крок 1: /authorize -> сторінка входу ---

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    this.sweep();
    const pendingId = newSecret(24);
    this.pending.set(pendingId, {
      clientId: client.client_id,
      params,
      expiresAt: Date.now() + PENDING_TTL_MS
    });
    log.info(
      { op: 'auth.authorize.begin', clientId: client.client_id, redirectUri: params.redirectUri, scopes: params.scopes },
      'authorization started'
    );
    res.redirect(302, `/login?pid=${encodeURIComponent(pendingId)}`);
  }

  getPending(pendingId: string): { client: OAuthClientInformationFull; params: AuthorizationParams } | undefined {
    this.sweep();
    const entry = this.pending.get(pendingId);
    if (!entry) return undefined;
    const client = this.store.getClient(entry.clientId);
    if (!client) return undefined;
    return { client, params: entry.params };
  }

  get sendEnabled(): boolean {
    return this.config.TELEGRAM_SEND_ENABLED;
  }

  get blockedForMs(): number {
    return Math.max(0, this.failures.blockedUntil - Date.now());
  }

  /**
   * Крок 2: перевірка пароля. У разі успіху повертає URL, куди перенаправити
   * клієнта (redirect_uri з `code` і `state`).
   *
   * Обсяг доступу визначає власник галочкою на сторінці, а не клієнт у запиті:
   * claude.ai може просити лише telegram:read (саме він указаний у WWW-Authenticate),
   * а чужий запит telegram:send не має пройти непомітно. Виданий обсяг є у відповіді /token.
   */
  approve(pendingId: string, password: string, allowSend: boolean): { redirectTo: string } {
    if (this.blockedForMs > 0) {
      throw new LoginError('Забагато невдалих спроб. Спробуйте за кілька хвилин.', 429);
    }
    const entry = this.pending.get(pendingId);
    if (!entry || entry.expiresAt < Date.now()) {
      this.pending.delete(pendingId);
      throw new LoginError('Сесія авторизації застаріла. Почніть підключення конектора заново.', 400);
    }
    if (!safeEqual(password, this.config.OAUTH_PASSWORD)) {
      this.failures.count += 1;
      if (this.failures.count >= 5) {
        this.failures = { count: 0, blockedUntil: Date.now() + 10 * 60 * 1000 };
      }
      log.warn(
        {
          op: 'auth.login.failed',
          clientId: entry.clientId,
          attempt: this.failures.count,
          submittedLength: password.length,
          expectedLength: this.config.OAUTH_PASSWORD.length
        },
        'wrong password'
      );
      throw new LoginError('Невірний пароль.', 401);
    }

    this.failures = { count: 0, blockedUntil: 0 };
    this.pending.delete(pendingId);

    const code = newSecret(32);
    const scopes = allowSend && this.sendEnabled ? [SCOPE_READ, SCOPE_SEND] : [SCOPE_READ];
    const record: AuthorizationCode = {
      clientId: entry.clientId,
      codeChallenge: entry.params.codeChallenge,
      redirectUri: entry.params.redirectUri,
      scopes,
      expiresAt: Date.now() + CODE_TTL_MS
    };
    if (entry.params.resource) record.resource = entry.params.resource.href;
    this.codes.set(code, record);

    const redirectTo = new URL(entry.params.redirectUri);
    redirectTo.searchParams.set('code', code);
    if (entry.params.state) redirectTo.searchParams.set('state', entry.params.state);

    log.info({ op: 'auth.login.ok', clientId: entry.clientId, scopes }, 'owner approved authorization');
    return { redirectTo: redirectTo.href };
  }

  // --- крок 3: обмін коду на токени ---

  async challengeForAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string
  ): Promise<string> {
    const record = this.codes.get(authorizationCode);
    if (!record || record.clientId !== client.client_id || record.expiresAt < Date.now()) {
      throw new InvalidGrantError('Authorization code is invalid or expired.');
    }
    return record.codeChallenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL
  ): Promise<OAuthTokens> {
    const record = this.codes.get(authorizationCode);
    if (!record || record.clientId !== client.client_id || record.expiresAt < Date.now()) {
      throw new InvalidGrantError('Authorization code is invalid or expired.');
    }
    // Код одноразовий.
    this.codes.delete(authorizationCode);

    if (redirectUri && redirectUri !== record.redirectUri) {
      throw new InvalidGrantError('redirect_uri does not match the one used during authorization.');
    }
    this.checkResource(record.resource, resource?.href);
    return this.issueTokens(client.client_id, record.scopes);
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    resource?: URL
  ): Promise<OAuthTokens> {
    const stored = this.store.getToken(refreshToken);
    if (!stored || stored.kind !== 'refresh' || stored.clientId !== client.client_id) {
      throw new InvalidGrantError('Refresh token is invalid.');
    }
    const granted = scopes?.length ? scopes.filter((s) => stored.scopes.includes(s)) : stored.scopes;
    if (!granted.length) throw new InvalidRequestError('Requested scopes were not granted to this token.');

    this.checkResource(resource?.href, stored.resource);

    // Ротація: старий refresh більше не дійсний.
    this.store.deleteToken(refreshToken);
    return this.issueTokens(client.client_id, granted);
  }

  /**
   * Сервер захищає рівно один ресурс (${PUBLIC_URL}/mcp), тому audience токена
   * завжди канонічний — це прибирає розбіжності на кшталт зайвого слеша чи
   * іншого написання хоста, через які конектор діставав би 401.
   */
  private checkResource(...requested: Array<string | undefined>): void {
    for (const value of requested) {
      if (value && !this.isOwnResource(value)) {
        // Не відмовляємо: сервер захищає єдиний ресурс, тож токен усе одно
        // дійсний лише тут. Але розбіжність варта рядка в логах.
        log.warn({ op: 'auth.resource.mismatch', requested: value }, 'client asked for a different resource');
      }
    }
  }

  private isOwnResource(value: string): boolean {
    const normalize = (url: string): string => {
      try {
        const parsed = new URL(url);
        parsed.hash = '';
        parsed.pathname = parsed.pathname.replace(/\/+$/, '') || '/';
        return parsed.href;
      } catch {
        return url;
      }
    };
    return normalize(value) === normalize(this.config.mcpResourceUrl.href);
  }

  private issueTokens(clientId: string, scopes: string[]): OAuthTokens {
    this.store.prune();
    const now = Math.floor(Date.now() / 1000);
    const accessToken = newSecret(32);
    const refreshToken = newSecret(32);
    const effectiveResource = this.config.mcpResourceUrl.href;

    this.store.putToken(accessToken, {
      clientId,
      sub: OWNER_SUB,
      scopes,
      resource: effectiveResource,
      expiresAt: now + this.config.OAUTH_ACCESS_TTL_SEC,
      kind: 'access'
    });
    this.store.putToken(refreshToken, {
      clientId,
      sub: OWNER_SUB,
      scopes,
      resource: effectiveResource,
      expiresAt: now + this.config.OAUTH_REFRESH_TTL_SEC,
      kind: 'refresh'
    });

    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: this.config.OAUTH_ACCESS_TTL_SEC,
      refresh_token: refreshToken,
      scope: scopes.join(' ')
    };
  }

  // --- перевірка та відкликання ---

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const stored = this.store.getToken(token);
    if (!stored || stored.kind !== 'access') {
      log.warn({ op: 'auth.verify.failed', tokenFp: fingerprint(token) }, 'invalid access token');
      throw new InvalidTokenError('Token is invalid or expired.');
    }
    const info: AuthInfo = {
      token,
      clientId: stored.clientId,
      scopes: stored.scopes,
      expiresAt: stored.expiresAt,
      extra: { sub: stored.sub }
    };
    if (stored.resource) info.resource = new URL(stored.resource);
    return info;
  }

  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    const stored = this.store.getToken(request.token);
    if (!stored || stored.clientId !== client.client_id) return;
    this.store.deleteToken(request.token);
  }

  private sweep(): void {
    const now = Date.now();
    for (const [key, value] of this.pending) if (value.expiresAt < now) this.pending.delete(key);
    for (const [key, value] of this.codes) if (value.expiresAt < now) this.codes.delete(key);
  }
}
