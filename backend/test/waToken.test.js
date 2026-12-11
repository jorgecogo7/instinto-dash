const test = require('node:test');
const assert = require('node:assert');
const config = require('../src/config');
config.meta.appSecret = 'segredo-app-teste';
const waToken = require('../src/lib/waToken');
const crmStore = require('../src/data/crmStore');
const crm = require('../src/services/crmService');

const db = {};
crmStore.getSettings = async (c) => (db[c] ? JSON.parse(JSON.stringify(db[c])) : null);
crmStore.saveSettings = async (c, s) => { db[c] = JSON.parse(JSON.stringify(s)); return s; };
crmStore.setPhoneNumber = async () => true;

const TOKEN = 'EAAGtokendeteste1234567890abcdef';

test('cifra e decifra o token', () => {
  const blob = waToken.encrypt(TOKEN);
  assert.ok(!blob.includes(TOKEN));
  assert.strictEqual(waToken.decrypt(blob), TOKEN);
  assert.strictEqual(waToken.decrypt('v1:lixo:lixo:lixo'), null);
});

test('salva token próprio cifrado, a tela só vê tokenSaved e o envio usa ele', async () => {
  const view = await crm.saveWhatsappConfig('demo', { phoneNumberId: '952095867998430', wabaId: '931365849788799', displayPhone: '+1 555 674 4840', accessToken: TOKEN });
  assert.strictEqual(view.tokenSaved, true);
  assert.ok(!JSON.stringify(view).includes(TOKEN));
  assert.ok(!JSON.stringify(db.demo).includes(TOKEN));
  assert.strictEqual(waToken.tokenFor(db.demo.whatsapp), TOKEN);
  assert.strictEqual(crm.whatsappView(db.demo, 'client').tokenSaved, undefined);
  // Salvar de novo sem token mantém o mesmo token para o mesmo número.
  await crm.saveWhatsappConfig('demo', { phoneNumberId: '952095867998430', wabaId: '931365849788799', displayPhone: '+1 555 674 4840' });
  assert.strictEqual(waToken.tokenFor(db.demo.whatsapp), TOKEN);
  // Trocar de número descarta o token antigo.
  config.whatsapp.token = 'servidor-token';
  await crm.saveWhatsappConfig('demo', { phoneNumberId: '111', wabaId: '222' });
  assert.strictEqual(waToken.tokenFor(db.demo.whatsapp), 'servidor-token');
  assert.strictEqual(waToken.sourceOf(db.demo.whatsapp), 'servidor');
  config.whatsapp.token = '';
});

test('recusa token com formato estranho', async () => {
  await assert.rejects(() => crm.saveWhatsappConfig('demo', { phoneNumberId: '952', accessToken: 'abc def' }), /não parece válido/);
});

test('modelos usam o token próprio do cliente', async () => {
  const tpl = require('../src/services/waTemplates');
  const oldMock = config.useMockData;
  config.useMockData = false;
  await crm.saveWhatsappConfig('demo2', { phoneNumberId: '952095867998430', wabaId: '931365849788799', accessToken: TOKEN });
  const realFetch = global.fetch;
  let auth = null;
  global.fetch = async (url, opt) => { auth = opt.headers.Authorization; return { ok: true, status: 200, json: async () => ({ data: [] }) }; };
  try {
    await tpl.listTemplates('demo2');
    assert.strictEqual(auth, `Bearer ${TOKEN}`);
  } finally { global.fetch = realFetch; config.useMockData = oldMock; }
});
