// node --test test/crmMedia.test.js — cache de áudio/avatar e conversão de nota de voz.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const media = require('../src/services/crmMedia');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sid-media-'));
media._setBase(tmp);

test('guarda e lê áudio e foto, e recusa arquivo grande demais', () => {
  const audio = Buffer.alloc(64, 7);
  audio.write('OggS');
  assert.ok(media.saveAudio('cli1', 'msg1', audio, 'audio/ogg'));
  const hit = media.readAudio('cli1', 'msg1');
  assert.equal(hit.mime, 'audio/ogg');
  assert.equal(hit.body.length, 64);

  const huge = Buffer.alloc(media.LIMITS.maxAudioBytes + 10, 1);
  assert.equal(media.saveAudio('cli1', 'msg2', huge, 'audio/ogg'), null);

  const jpg = Buffer.from([0xFF, 0xD8, 0xFF, 0x00, 0x01, 0x02]);
  assert.ok(media.saveAvatar('cli1', 'ct1', jpg, 'image/jpeg'));
  const av = media.readAvatar('cli1', 'ct1');
  assert.equal(av.status, 'hit');
  media.saveAvatar('cli1', 'ct2', null);
  assert.equal(media.readAvatar('cli1', 'ct2').status, 'miss');
});

test('publicAudio não vaza chave de mídia e toVoiceNote aceita ogg', async () => {
  const pub = media.publicAudio({
    kind: 'audio', ptt: true, seconds: 4, mime: 'audio/ogg', available: true,
    ref: { mediaKey: 'SECRET', url: 'https://mmg.whatsapp.net/x' },
  });
  assert.deepStrictEqual(pub, { kind: 'audio', ptt: true, seconds: 4, mime: 'audio/ogg', available: true });
  assert.equal(JSON.stringify(pub).includes('SECRET'), false);

  const ogg = Buffer.alloc(48, 3);
  ogg.write('OggS');
  const voice = await media.toVoiceNote(ogg, 'audio/ogg; codecs=opus');
  assert.equal(voice.ptt, true);
  assert.match(voice.mime, /ogg/);
});

test('o teto de arquivos apaga o cache mais antigo', () => {
  const before = media._setLimits({ maxFiles: 2, maxTotalBytes: 10 * 1024 * 1024 });
  try {
    media.saveAudio('cli2', 'a1', Buffer.alloc(20, 1), 'audio/ogg');
    media.saveAudio('cli2', 'a2', Buffer.alloc(20, 1), 'audio/ogg');
    media.saveAudio('cli2', 'a3', Buffer.alloc(20, 1), 'audio/ogg');
    const files = [];
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith('.bin')) files.push(p);
      }
    };
    walk(tmp);
    assert.ok(files.length <= 2);
  } finally {
    media._setLimits(before);
  }
});
