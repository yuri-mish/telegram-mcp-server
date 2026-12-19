import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Api } from 'telegram';
import bigInt from 'big-integer';
import { ExpectedError } from '../src/errors.js';
import { describeMedia, ensureMediaFits, fallbackFileName, pickPhotoSize, pickThumb, sniffImageMime } from '../src/telegram/media.js';
import { normalizeMessage } from '../src/telegram/normalize.js';

const size = (type: string, w: number, h: number, bytes: number): Api.PhotoSize => new Api.PhotoSize({ type, w, h, size: bytes });

function photo(sizes: Api.TypePhotoSize[]): Api.Photo {
  return new Api.Photo({
    id: bigInt(1),
    accessHash: bigInt(2),
    fileReference: Buffer.alloc(0),
    date: 0,
    sizes,
    dcId: 2
  });
}

function document(mimeType: string, bytes: number, attributes: Api.TypeDocumentAttribute[], thumbs?: Api.TypePhotoSize[]): Api.Document {
  return new Api.Document({
    id: bigInt(10),
    accessHash: bigInt(20),
    fileReference: Buffer.alloc(0),
    date: 0,
    mimeType,
    size: bigInt(bytes),
    dcId: 2,
    attributes,
    ...(thumbs ? { thumbs } : {})
  });
}

test('pickPhotoSize: найбільший розмір не більший за 1280', () => {
  const sizes = [size('s', 90, 67, 1_000), size('m', 320, 240, 10_000), size('x', 800, 600, 60_000), size('y', 1280, 960, 120_000), size('w', 2560, 1920, 400_000)];
  assert.equal(pickPhotoSize(sizes)?.type, 'y');
});

test('pickPhotoSize: прогресивний JPEG — за найбільшим розміром байтів', () => {
  const sizes = [
    new Api.PhotoStrippedSize({ type: 'i', bytes: Buffer.from([1, 2, 3]) }),
    size('m', 320, 240, 10_000),
    new Api.PhotoSizeProgressive({ type: 'y', w: 1280, h: 720, sizes: [5_000, 40_000, 90_000] })
  ];
  assert.deepEqual(pickPhotoSize(sizes), { type: 'y', width: 1280, height: 720, bytes: 90_000 });
});

test('pickPhotoSize: вертикальне фото міряється довшою стороною', () => {
  const sizes = [size('x', 600, 800, 50_000), size('y', 960, 1280, 100_000), size('w', 1440, 1920, 300_000)];
  assert.equal(pickPhotoSize(sizes)?.type, 'y');
});

test('pickPhotoSize: усі більші за ліміт — запасний варіант, найбільший доступний', () => {
  const sizes = [size('w', 2560, 1920, 400_000), size('z', 1600, 1200, 200_000)];
  assert.equal(pickPhotoSize(sizes)?.type, 'w');
});

test('pickPhotoSize: лише stripped і порожні розміри — нічого', () => {
  const sizes = [new Api.PhotoStrippedSize({ type: 'i', bytes: Buffer.from([1]) }), new Api.PhotoSizeEmpty({ type: 's' })];
  assert.equal(pickPhotoSize(sizes), undefined);
  assert.equal(pickPhotoSize(undefined), undefined);
});

test('pickThumb: найбільше прев\'ю без stripped', () => {
  const thumbs = [new Api.PhotoStrippedSize({ type: 'i', bytes: Buffer.from([1]) }), size('s', 90, 90, 2_000), size('m', 320, 320, 15_000)];
  assert.equal(pickThumb(thumbs)?.type, 'm');
  assert.equal(pickThumb([]), undefined);
});

test('describeMedia: фото — розмір найбільшої версії, groupedId рядком', () => {
  const media = new Api.MessageMediaPhoto({ photo: photo([size('m', 320, 240, 1), size('w', 2560, 1920, 2)]) });
  assert.deepEqual(describeMedia(media, bigInt('13600000000000001')), {
    kind: 'photo',
    width: 2560,
    height: 1920,
    groupedId: '13600000000000001'
  });
});

test('describeMedia: документ з іменем і розміром картинки', () => {
  const doc = document('image/png', 2_345_678, [
    new Api.DocumentAttributeImageSize({ w: 3000, h: 2000 }),
    new Api.DocumentAttributeFilename({ fileName: 'scheme.png' })
  ]);
  assert.deepEqual(describeMedia(new Api.MessageMediaDocument({ document: doc })), {
    kind: 'document',
    mimeType: 'image/png',
    size: 2_345_678,
    width: 3000,
    height: 2000,
    fileName: 'scheme.png'
  });
});

test('describeMedia: голосове, відео, кружечок, GIF і стікери', () => {
  const kind = (mime: string, attrs: Api.TypeDocumentAttribute[]) => describeMedia(new Api.MessageMediaDocument({ document: document(mime, 100, attrs) }));

  assert.deepEqual(kind('audio/ogg', [new Api.DocumentAttributeAudio({ voice: true, duration: 7 })]), {
    kind: 'voice',
    mimeType: 'audio/ogg',
    size: 100,
    duration: 7
  });
  assert.equal(kind('audio/mpeg', [new Api.DocumentAttributeAudio({ duration: 180 })])?.kind, 'audio');

  const video = kind('video/mp4', [new Api.DocumentAttributeVideo({ duration: 12.5, w: 1920, h: 1080 })]);
  assert.deepEqual(video, { kind: 'video', mimeType: 'video/mp4', size: 100, width: 1920, height: 1080, duration: 12.5 });

  assert.equal(kind('video/mp4', [new Api.DocumentAttributeVideo({ roundMessage: true, duration: 5, w: 384, h: 384 })])?.kind, 'videoNote');
  assert.equal(
    kind('video/mp4', [new Api.DocumentAttributeAnimated(), new Api.DocumentAttributeVideo({ duration: 3, w: 320, h: 240 })])?.kind,
    'gif'
  );

  const sticker = (mime: string, extra: Api.TypeDocumentAttribute[] = []) =>
    kind(mime, [new Api.DocumentAttributeSticker({ alt: '🙂', stickerset: new Api.InputStickerSetEmpty() }), ...extra]);
  assert.equal(sticker('image/webp')?.kind, 'sticker');
  assert.equal(sticker('application/x-tgsticker')?.mimeType, 'application/x-tgsticker');
  // Відеостікер має і Video, але лишається стікером.
  assert.equal(sticker('video/webm', [new Api.DocumentAttributeVideo({ duration: 2, w: 512, h: 512 })])?.kind, 'sticker');
});

test('describeMedia: не файли — нічого', () => {
  assert.equal(describeMedia(undefined), undefined);
  assert.equal(describeMedia(new Api.MessageMediaGeo({ geo: new Api.GeoPointEmpty() })), undefined);
  assert.equal(describeMedia(new Api.MessageMediaPhoto({})), undefined);
});

test('normalizeMessage: media лишається, mediaInfo додається', () => {
  const message = new Api.Message({
    id: 42,
    peerId: new Api.PeerUser({ userId: bigInt(7) }),
    date: 1_766_000_000,
    message: 'підпис',
    media: new Api.MessageMediaDocument({ document: document('application/pdf', 5000, [new Api.DocumentAttributeFilename({ fileName: 'a.pdf' })]) }),
    groupedId: bigInt(99)
  });
  const out = normalizeMessage(message, new Map());
  assert.equal(out?.media, 'document');
  assert.deepEqual(out?.mediaInfo, { kind: 'document', mimeType: 'application/pdf', size: 5000, fileName: 'a.pdf', groupedId: '99' });

  const plain = normalizeMessage(new Api.Message({ id: 1, peerId: new Api.PeerUser({ userId: bigInt(7) }), date: 0, message: 'x' }), new Map());
  assert.equal(plain?.mediaInfo, undefined);
});

test('sniffImageMime за сигнатурою', () => {
  assert.equal(sniffImageMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
  assert.equal(sniffImageMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0])), 'image/png');
  assert.equal(sniffImageMime(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')])), 'image/webp');
  assert.equal(sniffImageMime(Buffer.from('%PDF-1.7')), undefined);
});

test('fallbackFileName', () => {
  assert.equal(fallbackFileName('voice', 'audio/ogg', '123', 5), 'voice-123-5.ogg');
  assert.equal(fallbackFileName('document', 'application/x-unknown', '1', 2), 'document-1-2.bin');
});

test('ensureMediaFits: файл понад ліміт — саме ExpectedError, текст як раніше', () => {
  const max = 20 * 1024 * 1024;
  assert.doesNotThrow(() => ensureMediaFits(max, max));
  assert.throws(
    () => ensureMediaFits(Math.round(22.5 * 1024 * 1024), max),
    (err: unknown) =>
      err instanceof ExpectedError &&
      err.code === 'too_large' &&
      err.message === 'Вкладення завелике: 22.5 МБ при ліміті сервера 20.0 МБ. Не завантажено.'
  );
});
