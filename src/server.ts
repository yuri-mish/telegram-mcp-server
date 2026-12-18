import express from 'express';
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { loadConfig } from './config.js';
import { getLogger } from './logging/logger.js';
import { errorMiddleware, requestLogMiddleware, traceMiddleware } from './logging/http.js';
import { loginRouter } from './auth/loginRouter.js';
import { OwnerPasswordProvider, SCOPE_READ, supportedScopes } from './auth/provider.js';
import { AuthStore } from './auth/store.js';
import { mcpMethodNotAllowed, mcpPostHandler, SERVER_INFO } from './mcp/server.js';
import { disconnectClient, getClient } from './telegram/client.js';
import { SERVICE_COMMIT, SERVICE_NAME, SERVICE_VERSION } from './version.js';

const config = loadConfig();


const log = getLogger('boot');

const store = new AuthStore(config.OAUTH_DATA_DIR);
const provider = new OwnerPasswordProvider(config, store);

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', config.TRUST_PROXY);

// Трасування має стояти першим, щоб traceId був у кожному наступному рядку логу.
app.use(traceMiddleware());
app.use(requestLogMiddleware());

// Перевірка живості — без авторизації, щоб nginx і Docker могли її смикати.
app.get('/healthz', (_req, res) => {
  res.json({ ok: true, service: SERVICE_NAME, version: SERVICE_VERSION, commit: SERVICE_COMMIT });
});

// Сторінка підтвердження входу власником.
app.use(loginRouter(provider));

// Метадані OAuth, динамічна реєстрація клієнта, /authorize, /token, /revoke.
app.use(
  mcpAuthRouter({
    provider,
    issuerUrl: config.publicUrl,
    baseUrl: config.publicUrl,
    resourceServerUrl: config.mcpResourceUrl,
    resourceName: SERVER_INFO.title,
    scopesSupported: supportedScopes(config),
    // 0 = client_secret не протермінується. За замовчуванням SDK дає 30 днів,
    // після чого конектор мовчки перестав би працювати. Доступ і так обмежений
    // паролем власника на /login та PKCE; відкликати клієнта можна, видаливши
    // його запис із data/oauth-state.json.
    clientRegistrationOptions: { clientIdGeneration: true, clientSecretExpirySeconds: 0 }
  })
);

const bearer = requireBearerAuth({
  verifier: provider,
  requiredScopes: [SCOPE_READ],
  resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(config.mcpResourceUrl),
  expectedResource: config.mcpResourceUrl
});

app.post('/mcp', bearer, express.json({ limit: '4mb' }), mcpPostHandler(config));
app.get('/mcp', bearer, mcpMethodNotAllowed);
app.delete('/mcp', bearer, mcpMethodNotAllowed);

app.use((_req, res) => res.status(404).json({ error: 'not_found' }));
app.use(errorMiddleware());

const server = app.listen(config.PORT, config.HOST, () => {
  log.info(
    {
      op: 'boot.listen',
      bindHost: config.HOST,
      port: config.PORT,
      publicUrl: config.publicUrl.href,
      resource: config.mcpResourceUrl.href,
      logLevel: config.LOG_LEVEL,
      sendEnabled: config.TELEGRAM_SEND_ENABLED,
      clients: store.listClients().length
    },
    'telegram-mcp listening'
  );

  // Підключаємось до Telegram одразу, щоб перша відповідь конектора не чекала на логін.
  void getClient(config).catch((err) => {
    log.error({ op: 'boot.telegram', err }, 'telegram connection failed at startup');
  });
});

async function shutdown(signal: string): Promise<void> {
  log.info({ op: 'boot.shutdown', signal }, 'shutting down');
  server.close();
  await disconnectClient();
  process.exit(0);
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('unhandledRejection', (reason) => {
  log.error({ op: 'process.unhandledRejection', err: reason }, 'unhandled rejection');
});
process.on('uncaughtException', (err) => {
  log.fatal({ op: 'process.uncaughtException', err }, 'uncaught exception');
  process.exit(1);
});
