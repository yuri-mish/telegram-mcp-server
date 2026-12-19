import { test } from 'node:test';
import assert from 'node:assert/strict';
import pino from 'pino';
import { ExpectedError } from '../src/errors.js';
import { serializeErr, withOperation } from '../src/logging/logger.js';

type Line = { level: number; msg: string; op?: string; outcome?: string; errType?: string; err?: Record<string, unknown> };

/** Логер, що складає рядки в масив: так видно рівно те, що пішло б у stdout. Серіалізатор — той самий, що в продакшені. */
function capture(): { log: pino.Logger; lines: Line[] } {
  const lines: Line[] = [];
  const log = pino({ level: 'debug', serializers: { err: serializeErr, error: serializeErr } }, { write: (s: string) => void lines.push(JSON.parse(s) as Line) });
  return { log, lines };
}

const ends = (lines: Line[]) => lines.filter((l) => l.msg.endsWith(' rejected') || l.msg.endsWith(' failed'));
const WARN = 40;
const ERROR = 50;
const DEBUG = 20;

test('ExpectedError — один рядок warn без стеку', async () => {
  const { log, lines } = capture();
  await assert.rejects(
    withOperation(log, 'media.get', { messageId: 1 }, async () => {
      throw new ExpectedError('Вкладення завелике', 'too_large');
    }),
    (err: unknown) => err instanceof ExpectedError && err.message === 'Вкладення завелике'
  );
  const [end, ...rest] = ends(lines);
  assert.equal(rest.length, 0);
  assert.equal(end?.level, WARN);
  assert.equal(end?.outcome, 'rejected');
  assert.equal(end?.msg, 'media.get rejected');
  assert.deepEqual(end?.err, { type: 'ExpectedError', code: 'too_large', message: 'Вкладення завелике' });
  assert.equal(lines.filter((l) => l.level >= WARN).length, 1);
});

test('звичайна Error — error зі стеком', async () => {
  const { log, lines } = capture();
  await assert.rejects(withOperation(log, 'files.store', {}, async () => {
    throw new Error('Сховище файлів недоступне');
  }));
  const [end, ...rest] = ends(lines);
  assert.equal(rest.length, 0);
  assert.equal(end?.level, ERROR);
  assert.equal(end?.outcome, 'error');
  assert.equal(end?.msg, 'files.store failed');
  assert.match(String(end?.err?.stack), /Сховище файлів недоступне/);
});

test('вкладені операції з ExpectedError — рівно один warn, зовнішня на debug', async () => {
  const { log, lines } = capture();
  await assert.rejects(
    withOperation(log, 'tool.get_media', {}, () =>
      withOperation(log, 'media.get', {}, async () => {
        throw new ExpectedError('Повідомлення 5 у цьому чаті не знайдено.', 'message_not_found');
      })
    )
  );
  const loud = lines.filter((l) => l.level >= WARN);
  assert.equal(loud.length, 1);
  assert.equal(loud[0]?.level, WARN);
  assert.equal(loud[0]?.op, 'media.get');
  const outer = lines.find((l) => l.op === 'tool.get_media' && l.msg === 'tool.get_media rejected');
  assert.equal(outer?.level, DEBUG);
  assert.equal(outer?.outcome, 'rejected');
  assert.equal(outer?.errType, 'ExpectedError');
  assert.equal(outer?.err, undefined);
});

test('вкладені операції зі звичайною Error — рівно один error', async () => {
  const { log, lines } = capture();
  await assert.rejects(
    withOperation(log, 'tool.send_file', {}, () =>
      withOperation(log, 'tg.sendFile', {}, () =>
        withOperation(log, 'files.download', {}, async () => {
          throw new Error('Не вдалося завантажити файл зі сховища.');
        })
      )
    )
  );
  const loud = lines.filter((l) => l.level >= WARN);
  assert.equal(loud.length, 1);
  assert.equal(loud[0]?.level, ERROR);
  assert.equal(loud[0]?.op, 'files.download');
  for (const op of ['tg.sendFile', 'tool.send_file']) {
    const end = lines.find((l) => l.op === op && l.msg === `${op} failed`);
    assert.equal(end?.level, DEBUG);
    assert.equal(end?.outcome, 'error');
    assert.equal(end?.errType, 'Error');
  }
});

test('обгортка з cause над уже залогованою відмовою не дає другого рядка', async () => {
  const { log, lines } = capture();
  await assert.rejects(
    withOperation(log, 'tg.sendFile', {}, async () => {
      try {
        await withOperation(log, 'files.download', {}, async () => {
          throw new ExpectedError('Файл порожній.', 'empty_file');
        });
      } catch (err) {
        throw new ExpectedError('Файл ще не залитий у сховище.', 'not_uploaded', { cause: err });
      }
    })
  );
  assert.equal(lines.filter((l) => l.level >= WARN).length, 1);
});

test('успіх логується як і раніше: info, outcome ok, durationMs', async () => {
  const { log, lines } = capture();
  assert.equal(await withOperation(log, 'tg.whoami', { a: 1 }, async () => 42), 42);
  const end = lines.find((l) => l.msg === 'tg.whoami ok') as (Line & { durationMs?: number; a?: number }) | undefined;
  assert.equal(end?.level, 30);
  assert.equal(end?.outcome, 'ok');
  assert.equal(end?.a, 1);
  assert.equal(typeof end?.durationMs, 'number');
});
