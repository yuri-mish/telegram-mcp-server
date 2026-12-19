import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Api, errors } from 'telegram';
import { ExpectedError } from '../src/errors.js';
import { asChatNotFound } from '../src/telegram/service.js';

const TEXT = 'Чат "@no_such_chat_zz9q" не знайдено. Передайте @username, числовий id або точну назву з list_dialogs.';
const request = new Api.contacts.ResolveUsername({ username: 'no_such_chat_zz9q' });

function isChatNotFound(err: unknown): boolean {
  return err instanceof ExpectedError && err.code === 'chat_not_found' && err.message === TEXT;
}

test('"No user has ... as username" -> ExpectedError chat_not_found', () => {
  const raw = new Error('No user has "no_such_chat_zz9q" as username');
  const out = asChatNotFound(raw, '@no_such_chat_zz9q');
  assert.ok(isChatNotFound(out));
  assert.equal((out as Error).cause, raw);
});

for (const code of ['USERNAME_NOT_OCCUPIED', 'USERNAME_INVALID', 'PEER_ID_INVALID', 'CHANNEL_PRIVATE', 'CHANNEL_INVALID']) {
  test(`RPC ${code} -> ExpectedError chat_not_found`, () => {
    assert.ok(isChatNotFound(asChatNotFound(new errors.RPCError(code, request, 400), '@no_such_chat_zz9q')));
  });
}

test('інші помилки GramJS лишаються як є (Error, не ExpectedError)', () => {
  for (const raw of [
    new errors.RPCError('FLOOD_WAIT_30', request, 420),
    new errors.RPCError('AUTH_KEY_UNREGISTERED', request, 401),
    new Error('Could not find the input entity for {"userId":"1"}'),
    new Error('Not connected')
  ]) {
    const out = asChatNotFound(raw, '@x');
    assert.equal(out, raw);
    assert.ok(!(out instanceof ExpectedError));
  }
});
