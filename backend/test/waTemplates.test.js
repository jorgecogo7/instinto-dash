// node --test test/waTemplates.test.js
const test = require('node:test');
const assert = require('node:assert');

const crmStore = require('../src/data/crmStore');
const config = require('../src/config');
const tpl = require('../src/services/waTemplates');

const db = {};
crmStore.getSettings = async (c) => (db[c] ? JSON.parse(JSON.stringify(db[c])) : null);
crmStore.saveSettings = async (c, s) => { db[c] = JSON.parse(JSON.stringify(s)); return s; };

const good = { name: 'boas_vindas', category: 'utility', language: 'pt_BR', header: 'Olá', body: 'Oi {{1}}, recebemos seu contato sobre {{2}}.', footer: 'Instinto Digital', examples: ['Ana', 'tráfego pago'] };

test('validate monta os componentes no formato da Meta', () => {
  const t = tpl.validate(good);
  assert.strictEqual(t.name, 'boas_vindas');
  assert.strictEqual(t.category, 'UTILITY');
  assert.deepStrictEqual(t.components[0], { type: 'HEADER', format: 'TEXT', text: 'Olá' });
  assert.deepStrictEqual(t.components[1].example, { body_text: [['Ana', 'tráfego pago']] });
  assert.strictEqual(t.components[2].type, 'FOOTER');
});

test('validate recusa nome inválido, variáveis fora de ordem e falta de exemplo', () => {
  assert.throws(() => tpl.validate({ ...good, name: 'Boas Vindas!' }), /minúsculas/);
  assert.throws(() => tpl.validate({ ...good, category: 'AUTH' }), /categoria/);
  assert.throws(() => tpl.validate({ ...good, body: 'Oi {{2}}' }), /ordem/);
  assert.throws(() => tpl.validate({ ...good, examples: ['Ana'] }), /exemplo/);
  assert.throws(() => tpl.validate({ ...good, header: 'Oi {{1}}' }), /só no texto/);
  assert.doesNotThrow(() => tpl.validate({ name: 'aviso', category: 'MARKETING', language: 'pt_BR', body: 'Sem variável' }));
});

test('modo de teste: cria e lista sem chamar a Meta', async () => {
  config.useMockData = true;
  const realFetch = global.fetch;
  global.fetch = async () => { throw new Error('não deveria chamar a Meta'); };
  try {
    const t = await tpl.createTemplate('c1', good);
    assert.strictEqual(t.status, 'PENDING');
    assert.strictEqual(t.body, good.body);
    await assert.rejects(() => tpl.createTemplate('c1', good), /Já existe/);
    const list = await tpl.listTemplates('c1');
    assert.strictEqual(list.length, 1);
    assert.strictEqual(list[0].name, 'boas_vindas');
    assert.deepStrictEqual(await tpl.listTemplates('outro'), []);
  } finally { global.fetch = realFetch; }
});

test('produção: usa o WABA do cliente e POST /<waba>/message_templates', async () => {
  config.useMockData = false;
  const oldToken = config.whatsapp.token;
  config.whatsapp.token = 'tok_teste';
  db.c2 = { whatsapp: { phoneNumberId: '111', wabaId: '999' } };
  const calls = [];
  const realFetch = global.fetch;
  global.fetch = async (url, opts) => {
    calls.push({ url, opts });
    if (opts.method === 'POST') return { ok: true, status: 200, json: async () => ({ id: 'tpl_1', status: 'PENDING', category: 'UTILITY' }) };
    return { ok: true, status: 200, json: async () => ({ data: [{ id: 'tpl_1', name: 'boas_vindas', status: 'APPROVED', category: 'UTILITY', language: 'pt_BR', components: [{ type: 'BODY', text: 'Oi {{1}}' }] }] }) };
  };
  try {
    const t = await tpl.createTemplate('c2', good);
    assert.strictEqual(t.id, 'tpl_1');
    assert.match(calls[0].url, /\/999\/message_templates$/);
    assert.strictEqual(calls[0].opts.headers.Authorization, 'Bearer tok_teste');
    const sent = JSON.parse(calls[0].opts.body);
    assert.strictEqual(sent.name, 'boas_vindas');
    assert.strictEqual(sent.components.length, 3);
    const list = await tpl.listTemplates('c2');
    assert.match(calls[1].url, /\/999\/message_templates\?fields=/);
    assert.strictEqual(list[0].status, 'APPROVED');
    assert.strictEqual(list[0].body, 'Oi {{1}}');

    global.fetch = async () => ({ ok: false, status: 400, json: async () => ({ error: { code: 100, error_user_msg: 'Nome já usado' } }) });
    await assert.rejects(() => tpl.createTemplate('c2', good), /A Meta recusou: Nome já usado/);
    await assert.rejects(() => tpl.listTemplates('sem-wa'), /Conecte o WhatsApp/);
  } finally {
    global.fetch = realFetch;
    config.whatsapp.token = oldToken;
    config.useMockData = true;
  }
});
