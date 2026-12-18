import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

export const SERVICE_NAME = 'telegram-mcp';

/**
 * Версія рахується сама: <major.minor з package.json>.<кількість комітів>.
 * На сервері її вшиває в образ хук розгортання (APP_VERSION, APP_COMMIT),
 * тож після відкоту повертається й номер. Локально — з git, з позначкою -dev.
 * major.minor піднімають вручну в package.json лише для великих змін.
 */
function packageVersion(): string {
  for (const rel of ['../package.json', '../../package.json']) {
    try {
      const pkg = JSON.parse(readFileSync(new URL(rel, import.meta.url), 'utf8')) as { name?: string; version?: string };
      if (pkg.name === SERVICE_NAME && pkg.version) return pkg.version;
    } catch {
      /* наступний варіант */
    }
  }
  return '0.0.0';
}

function git(...args: string[]): string | undefined {
  try {
    return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).trim() || undefined;
  } catch {
    return undefined;
  }
}

function resolveVersion(): { version: string; commit: string } {
  const fromEnv = process.env.APP_VERSION?.trim();
  if (fromEnv) return { version: fromEnv, commit: process.env.APP_COMMIT?.trim() || 'unknown' };
  const [major = '0', minor = '0'] = packageVersion().split('.');
  const count = git('rev-list', '--count', 'HEAD');
  return {
    version: count ? `${major}.${minor}.${count}-dev` : `${major}.${minor}.0-dev`,
    commit: git('rev-parse', '--short=8', 'HEAD') ?? 'unknown'
  };
}

const resolved = resolveVersion();
export const SERVICE_VERSION = resolved.version;
export const SERVICE_COMMIT = resolved.commit;
