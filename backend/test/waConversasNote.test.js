// node --test test/waConversasNote.test.js — texto do aviso de WhatsApp em Conversas.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const src = fs.readFileSync(path.join(__dirname, '../../index.html'), 'utf8');
const start = src.indexOf('function ccWaMessage(');
const end = src.indexOf('\n  }', start);
const ccWaMessage = new Function(`${src.slice(start, end + 4)}; return ccWaMessage;`)();

const QR_PHONE = '+55 11 96433-1403';

test('aviso de Conversas reconhece QR conectado e esconde o modo no login do cliente', () => {
  assert.match(ccWaMessage({ connected: false, disconnected: false }, false, false), /ainda não está conectado/);
  assert.match(ccWaMessage({ connected: true, mode: 'qr', displayPhone: QR_PHONE, disconnected: false }, false, false), /WhatsApp conectado por QR code: \+55 11 96433-1403/);
  assert.match(ccWaMessage({ connected: true, mode: 'qr', displayPhone: QR_PHONE, disconnected: false }, false, false), /conversas recentes/);
  assert.match(ccWaMessage({ connected: true, mode: 'qr', displayPhone: QR_PHONE, disconnected: false }, false, false), /escaneie o QR de novo/);
  assert.doesNotMatch(ccWaMessage({ connected: true, mode: 'qr', displayPhone: QR_PHONE, disconnected: false }, false, true), /QR code/);
  assert.doesNotMatch(ccWaMessage({ connected: true, mode: 'qr', displayPhone: QR_PHONE, disconnected: false }, false, true), /escaneie/);
  assert.match(ccWaMessage({ connected: true, mode: 'qr', displayPhone: QR_PHONE }, false, true), /WhatsApp conectado: \+55 11 96433-1403/);
  assert.match(ccWaMessage({ connected: true, mode: 'cloud', displayPhone: '+55 11 90000-0000' }, false, false), /WhatsApp conectado: \+55 11 90000-0000/);
  assert.doesNotMatch(ccWaMessage({ connected: true, mode: 'cloud', displayPhone: '+55 11 90000-0000' }, false, false), /QR code/);
  assert.match(ccWaMessage({ connected: false, disconnected: true, disconnectEvent: 'qr_logged_out' }, false, false), /desconectado no celular/);
  assert.match(ccWaMessage({ connected: false, disconnected: true, disconnectEvent: 'PARTNER_REMOVED' }, false, false), /desconectado na Meta/);
  assert.match(ccWaMessage({}, true, false), /Modo de teste/);
  assert.equal(ccWaMessage({ connected: true, mode: 'qr', displayPhone: null }, false, false), '');
});

test('Conversas atualiza o status quando o QR conecta e quando o modal fecha', () => {
  assert.match(src, /function ccMarkQrConnected\(phone\)/);
  assert.match(src, /function ccAfterWaModal\(\)/);
  assert.match(src, /if \(id === 'ccWaModal'\) ccAfterWaModal\(\)/);
  assert.match(src, /ccMarkQrConnected\(st\.phone\)/);
  assert.match(src, /ccConv\.detail\.windowOpen = true/);
  assert.match(src, /if \(!ccState\.mock && !wa\.connected\)/);
  assert.match(src, /As conversas recentes do celular entram aqui sozinhas/);
  assert.match(src, /desconecte e escaneie o QR de novo para puxar o histórico/);
  assert.match(src, /cerca de 30 dias/);
});
