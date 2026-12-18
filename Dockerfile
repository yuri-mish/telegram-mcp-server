# Збірка: компілятор і dev-залежності лишаються в цій стадії.
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

# Робочий образ: лише скомпільований код і залежності. Секретів тут немає.
FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
# uid 1000 = користувач deploy на сервері, тому data/, logs/ і .env доступні без зміни прав.
USER node
# Номер версії вшиває хук розгортання; аргументи стоять у кінці, щоб не скидати кеш шарів.
ARG APP_VERSION=
ARG APP_COMMIT=
ENV APP_VERSION=$APP_VERSION APP_COMMIT=$APP_COMMIT
CMD ["node", "--env-file=/run/telegram-mcp.env", "dist/src/server.js"]
