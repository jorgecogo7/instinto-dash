// node --test test/crmUiAudio.test.js — helpers de avatar, player e gravador no index.html.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const src = fs.readFileSync(path.join(__dirname, '../../index.html'), 'utf8');

function extract(name) {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, name);
  let i = src.indexOf('{', start);
  let depth = 0;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(name);
}

const escapeHtml = (s) => String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const escapeAttr = escapeHtml;
const ccConv = { detail: { conversation: { id: 'cv1' } } };
const ccInitials = (n) => String(n || '?').trim().split(/\s+/).slice(0, 2).map((p) => p[0] || '').join('').toUpperCase() || '?';
const ccAvatarHtml = new Function('escapeHtml', 'escapeAttr', 'ccInitials', `${extract('ccAvatarHtml')}; return ccAvatarHtml;`)(escapeHtml, escapeAttr, ccInitials);
const ccAudioSecs = new Function(`${extract('ccAudioSecs')}; return ccAudioSecs;`)();
const ccAudioHtml = new Function('escapeHtml', 'escapeAttr', 'ccAudioSecs', 'ccConv', `${extract('ccAudioHtml')}; return ccAudioHtml;`)(escapeHtml, escapeAttr, ccAudioSecs, ccConv);

test('avatar usa foto quando há contato e iniciais quando não há', () => {
  assert.match(ccAvatarHtml('Maria Souza', 'ct1'), /data-av="ct1"/);
  assert.match(ccAvatarHtml('Maria Souza', 'ct1'), />MS</);
  assert.equal(ccAvatarHtml('Maria Souza', null).includes('data-av'), false);
  assert.match(ccAvatarHtml('', null), />\?</);
});

test('player de áudio mostra duração, velocidade e fallback de indisponível', () => {
  assert.equal(ccAudioSecs(75), '1:15');
  const html = ccAudioHtml({ id: 'm1', conversationId: 'cv1', type: 'audio', media: { kind: 'audio', seconds: 8, available: true } });
  assert.match(html, /cc-audio-play/);
  assert.match(html, /cc-audio-bar/);
  assert.match(html, /1x/);
  assert.match(html, /0:08/);
  assert.match(ccAudioHtml({ id: 'm2', type: 'audio', media: { kind: 'audio', available: false } }), /indisponível/);
});

test('Conversas tem microfone, gravador e o visual novo do CRM', () => {
  assert.match(src, /id="ccMicBtn"/);
  assert.match(src, /function ccStartRec\(/);
  assert.match(src, /function ccCancelRec\(/);
  assert.match(src, /function ccSendRec\(/);
  assert.match(src, /MediaRecorder/);
  assert.match(src, /\/audio`/);
  assert.match(src, /ccHydrateAvatars/);
  assert.match(src, /--flame: #F97316/);
  assert.match(src, /Repaginação SID/);
  assert.match(src, /id="ccCompose"/);
  assert.match(src, /id="ccMsgText"/);
  assert.match(src, /id="ccSendBtn"/);
});
