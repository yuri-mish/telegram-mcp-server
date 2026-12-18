import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js';
import { getLogger } from '../logging/logger.js';
import { fingerprint } from '../logging/redact.js';

const log = getLogger('auth.store');

export interface StoredToken {
  /** sha256 токена — самого токена на диску немає. */
  hash: string;
  clientId: string;
  sub: string;
  scopes: string[];
  resource?: string;
  expiresAt: number;
  /** Для refresh-токена: з якого access-токена ланцюжок. */
  kind: 'access' | 'refresh';
}

interface StateFile {
  version: 1;
  clients: Record<string, OAuthClientInformationFull>;
  tokens: Record<string, StoredToken>;
}

const EMPTY: StateFile = { version: 1, clients: {}, tokens: {} };

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function newSecret(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

/**
 * Простий файловий стан: зареєстровані клієнти OAuth і видані токени.
 * Файл потрібен, щоб конектор переживав перезапуск сервера без повторної авторизації.
 */
export class AuthStore {
  private readonly file: string;
  private state: StateFile;

  constructor(dataDir: string) {
    this.file = join(resolve(dataDir), 'oauth-state.json');
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    this.state = this.read();
    this.prune();
  }

  private read(): StateFile {
    try {
      const raw = readFileSync(this.file, 'utf8');
      const parsed = JSON.parse(raw) as StateFile;
      if (parsed.version !== 1) throw new Error(`unsupported state version ${parsed.version}`);
      return { version: 1, clients: parsed.clients ?? {}, tokens: parsed.tokens ?? {} };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') log.warn({ op: 'auth.state.read', err }, 'cannot read oauth state, starting empty');
      return structuredClone(EMPTY);
    }
  }

  private write(): void {
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state), { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  /** Прибирає протерміновані токени (викликається на старті й при видачі нових). */
  prune(): void {
    const now = Math.floor(Date.now() / 1000);
    let removed = 0;
    for (const [hash, token] of Object.entries(this.state.tokens)) {
      if (token.expiresAt <= now) {
        delete this.state.tokens[hash];
        removed++;
      }
    }
    if (removed) {
      this.write();
      log.info({ op: 'auth.state.prune', removed }, 'expired tokens pruned');
    }
  }

  // --- клієнти ---

  getClient(clientId: string): OAuthClientInformationFull | undefined {
    return this.state.clients[clientId];
  }

  putClient(client: OAuthClientInformationFull): OAuthClientInformationFull {
    this.state.clients[client.client_id] = client;
    this.write();
    log.info(
      { op: 'auth.client.register', clientId: client.client_id, name: client.client_name, redirects: client.redirect_uris?.length },
      'oauth client registered'
    );
    return client;
  }

  listClients(): OAuthClientInformationFull[] {
    return Object.values(this.state.clients);
  }

  // --- токени ---

  putToken(token: string, data: Omit<StoredToken, 'hash'>): void {
    const hash = sha256(token);
    this.state.tokens[hash] = { ...data, hash };
    this.write();
    log.info(
      { op: 'auth.token.issue', kind: data.kind, clientId: data.clientId, tokenFp: fingerprint(token), expiresAt: data.expiresAt },
      'token issued'
    );
  }

  getToken(token: string): StoredToken | undefined {
    const found = this.state.tokens[sha256(token)];
    if (!found) return undefined;
    if (found.expiresAt <= Math.floor(Date.now() / 1000)) {
      this.deleteToken(token);
      return undefined;
    }
    return found;
  }

  deleteToken(token: string): void {
    const hash = sha256(token);
    if (this.state.tokens[hash]) {
      delete this.state.tokens[hash];
      this.write();
      log.info({ op: 'auth.token.revoke', tokenFp: fingerprint(token) }, 'token revoked');
    }
  }

  /** Відкликає всі токени клієнта (напр. при видаленні конектора). */
  deleteClientTokens(clientId: string): number {
    let removed = 0;
    for (const [hash, token] of Object.entries(this.state.tokens)) {
      if (token.clientId === clientId) {
        delete this.state.tokens[hash];
        removed++;
      }
    }
    if (removed) this.write();
    return removed;
  }
}
