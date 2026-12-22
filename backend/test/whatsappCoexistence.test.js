// node --test test/whatsappCoexistence.test.js
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const express = require('express');

const crmStore = require('../src/data/crmStore');
const accountsStore = require('../src/data/accountsStore');
const config = require('../src/config');
const crm = require('../src/services/crmService');
const wa = require('../src/services/whatsappService');
const waRoutes = require('../src/routes/whatsapp');

function installMemory() {
  const db = { contacts: [], convs: [], messages: [], deals: [], settings: {}, numbers: new Map(), wa: new Set() };
  const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));
  crmStore.getPipeline = async () => null;
  crmStore.savePipeline = async (_c, p) => p;
  crmStore.listDeals = async () => db.deals.map(clone);
  crmStore.addDeal = async (_c, d) => { db.deals.push(clone(d)); return d; };
  crmStore.getSettings = async (c) => clone(db.settings[c] || null);
  crmStore.saveSettings = async (c, s) => { db.settings[c] = clone(s); return s; };
  crmStore.findContactByPhone = async (c, phone) => {
    const key = String(phone || '').replace(/\D/g, '');
    return clone(db.contacts.find((x) => x.clientId === c && String(x.phone || '').replace(/\D/g, '') === key)) || null;
  };
  crmStore.findContactByUserId = async (c, userId) => clone(db.contacts.find((x) => x.clientId === c && x.userId === userId)) || null;
  crmStore.addContact = async (c, contact) => { db.contacts.push(clone({ ...contact, clientId: c })); return contact; };
  crmStore.saveContact = async (c, contact) => {
    const i = db.contacts.findIndex((x) => x.id === contact.id && x.clientId === c);
    if (i < 0) return null;
    db.contacts[i] = clone({ ...contact, clientId: c });
    return contact;
  };
  crmStore.listContacts = async (c) => db.contacts.filter((x) => x.clientId === c).map(clone);
  crmStore.getConversationByContact = async (c, contactId) => clone(db.convs.find((x) => x.clientId === c && x.contactId === contactId)) || null;
  crmStore.saveConversation = async (c, conv) => {
    const row = clone({ ...conv, clientId: c });
    const i = db.convs.findIndex((x) => x.id === conv.id);
    if (i < 0) db.convs.push(row); else db.convs[i] = row;
    return conv;
  };
  crmStore.addMessage = async (c, msg) => {
    if (msg.waId && db.wa.has(msg.waId)) return false;
    if (msg.waId) db.wa.add(msg.waId);
    db.messages.push(clone({ ...msg, clientId: c }));
    return true;
  };
  crmStore.listMessages = async (c) => db.messages.filter((m) => m.clientId === c).map(clone);
  crmStore.getMessage = async (c, id) => clone(db.messages.find((m) => m.clientId === c && m.id === id)) || null;
  crmStore.saveMessage = async (c, msg) => { const i = db.messages.findIndex((x) => x.id === msg.id); if (i >= 0) db.messages[i] = clone({ ...msg, clientId: c }); return msg; };
  crmStore.updateMessageStatusByWaId = async () => false;
  crmStore.clientIdForPhoneNumber = async (id) => db.numbers.get(String(id)) || null;
  crmStore.setPhoneNumber = async (c, id) => {
    for (const [k, owner] of db.numbers) if (owner === c) db.numbers.delete(k);
    if (id) db.numbers.set(String(id), c);
    return true;
  };
  crmStore.clientIdForWhatsappAccount = async ({ wabaId, displayPhone } = {}) => {
    const want = String(wabaId || '');
    const phone = String(displayPhone || '').replace(/\D/g, '');
    for (const [cid, settings] of Object.entries(db.settings)) {
      const current = settings && settings.whatsapp;
      if (!current) continue;
      if (want && String(current.wabaId || '') === want) return cid;
      const saved = String(current.displayPhone || '').replace(/\D/g, '');
      if (phone && saved && (saved === phone || saved.endsWith(phone) || phone.endsWith(saved))) return cid;
    }
    return null;
  };
  return db;
}

const PHONE_ID = '106540352242922';
const CLIENT = 'cli1';

function envelope(field, value, entryId = 'waba-1') {
  return { object: 'whatsapp_business_account', entry: [{ id: entryId, changes: [{ field, value }] }] };
}

const steps = [];
function serial(name, fn) { steps.push([name, fn]); }
test('whatsapp coexistência', async () => {
  for (const [name, fn] of steps) {
    try { await fn(); }
    catch (err) {
      err.message = `${name}: ${err.message}`;
      throw err;
    }
  }
});

serial('eco do app fica como saída e não mexe na janela de 24h', async () => {
  const db = installMemory();
  db.numbers.set(PHONE_ID, CLIENT);
  const inboundAt = Math.floor(Date.now() / 1000) - 3600;
  const first = await wa.handleWebhook(envelope('messages', {
    metadata: { phone_number_id: PHONE_ID, display_phone_number: '15550783881' },
    contacts: [{ wa_id: '16505551234', profile: { name: 'Ana' } }],
    messages: [{ from: '16505551234', id: 'wamid.in1', timestamp: String(inboundAt), type: 'text', text: { body: 'Oi' } }],
  }));
  assert.equal(first.messages, 1);
  const before = db.convs[0].lastInboundAt;
  assert.ok(before);

  const echo = {
    metadata: { phone_number_id: PHONE_ID, display_phone_number: '15550783881' },
    message_echoes: [{
      from: '15550783881', to: '16505551234', id: 'wamid.echo1', timestamp: String(inboundAt + 30),
      type: 'text', text: { body: 'Resposta do celular' },
    }],
  };
  const once = await wa.handleWebhook(envelope('smb_message_echoes', echo));
  assert.equal(once.echoes, 1);
  assert.equal(db.convs[0].lastInboundAt, before);
  assert.equal(db.convs[0].lastDirection, 'out');
  const outs = db.messages.filter((m) => m.direction === 'out');
  assert.equal(outs.length, 1);
  assert.equal(outs[0].text, 'Resposta do celular');

  const twice = await wa.handleWebhook(envelope('smb_message_echoes', echo));
  assert.equal(twice.echoes, 0);
  assert.equal(db.messages.filter((m) => m.direction === 'out').length, 1);
  assert.equal(db.convs[0].lastInboundAt, before);
});

serial('histórico importa entrada e saída, deduplica e aceita 2593109', async () => {
  const db = installMemory();
  db.numbers.set(PHONE_ID, CLIENT);
  const history = {
    metadata: { phone_number_id: PHONE_ID, display_phone_number: '15550783881' },
    history: [{
      metadata: { phase: 0, chunk_order: 1, progress: 50 },
      threads: [{
        id: '16505551234',
        messages: [
          { from: '15550783881', to: '16505551234', id: 'wamid.h-out', timestamp: '1739237024', type: 'text', text: { body: 'Do celular' }, history_context: { status: 'READ' } },
          { from: '16505551234', id: 'wamid.h-in', timestamp: '1739237025', type: 'text', text: { body: 'Do cliente' }, history_context: { status: 'delivered' } },
        ],
      }],
    }],
  };
  const once = await wa.handleWebhook(envelope('history', history));
  assert.equal(once.history, 2);
  assert.equal(db.contacts.length, 1);
  assert.equal(db.contacts[0].phone, '+16505551234');
  assert.equal(db.deals.length, 0);
  const dirs = db.messages.map((m) => m.direction).sort();
  assert.deepEqual(dirs, ['in', 'out']);
  const inbound = db.messages.find((m) => m.direction === 'in');
  assert.equal(db.convs[0].lastInboundAt, inbound.at);

  const twice = await wa.handleWebhook(envelope('history', history));
  assert.equal(twice.history, 0);
  assert.equal(db.messages.length, 2);
  assert.equal(db.contacts.length, 1);

  const declined = await wa.handleWebhook(envelope('history', {
    metadata: { phone_number_id: PHONE_ID, display_phone_number: '15550783881' },
    history: [{ errors: [{ code: 2593109, title: 'History sync is turned off by the business from the WhatsApp Business App' }] }],
  }));
  assert.equal(declined.historyDeclined, 1);
  assert.equal(declined.history, 0);
  assert.equal(db.messages.length, 2);
});

serial('contato só com BSUID não é descartado e casa na mensagem seguinte', async () => {
  const db = installMemory();
  db.numbers.set(PHONE_ID, CLIENT);
  const userId = 'US.13491208655302741918';
  const base = {
    metadata: { phone_number_id: PHONE_ID, display_phone_number: '15550783881' },
    contacts: [{ user_id: userId, profile: { name: 'Bia' } }],
  };
  const first = await wa.handleWebhook(envelope('messages', {
    ...base,
    messages: [{ from_user_id: userId, id: 'wamid.bsu1', timestamp: '1739237100', type: 'text', text: { body: 'sem telefone' } }],
  }));
  assert.equal(first.messages, 1);
  assert.equal(db.contacts.length, 1);
  assert.equal(db.contacts[0].phone, null);
  assert.equal(db.contacts[0].userId, userId);
  assert.equal(db.contacts[0].name, 'Bia');
  assert.equal(await wa.receiveInbound(CLIENT, { text: 'nada' }), null);

  const second = await wa.handleWebhook(envelope('messages', {
    ...base,
    messages: [{ user_id: userId, id: 'wamid.bsu2', timestamp: '1739237200', type: 'text', text: { body: 'de novo' } }],
  }));
  assert.equal(second.messages, 1);
  assert.equal(db.contacts.length, 1);
  assert.equal(db.messages.length, 2);
  assert.equal(db.deals.length, 1);
});

serial('PARTNER_REMOVED e ACCOUNT_OFFBOARDED marcam o WhatsApp como desconectado', async () => {
  const db = installMemory();
  db.settings[CLIENT] = { whatsapp: { phoneNumberId: PHONE_ID, wabaId: '999', displayPhone: '+1 555 078 3881' } };
  db.numbers.set(PHONE_ID, CLIENT);
  const removed = await wa.handleWebhook(envelope('account_update', {
    event: 'PARTNER_REMOVED',
    waba_info: { waba_id: '999', owner_business_id: '1' },
  }, '999'));
  assert.equal(removed.disconnected, 1);
  assert.equal(db.settings[CLIENT].whatsapp.disconnected, true);
  assert.equal(db.settings[CLIENT].whatsapp.disconnectEvent, 'PARTNER_REMOVED');
  assert.equal(db.settings[CLIENT].whatsapp.phoneNumberId, PHONE_ID);
  let view = crm.whatsappView(db.settings[CLIENT], 'admin');
  assert.equal(view.connected, false);
  assert.equal(view.disconnected, true);

  const off = await wa.handleWebhook(envelope('account_update', {
    event: 'ACCOUNT_OFFBOARDED',
    phone_number: '15550783881',
  }, 'outro'));
  assert.equal(off.disconnected, 1);
  assert.equal(db.settings[CLIENT].whatsapp.disconnectEvent, 'ACCOUNT_OFFBOARDED');
});

serial('embedded signup não chama /register e não guarda o token de 60 dias', async () => {
  const db = installMemory();
  const prev = {
    appId: config.meta.appId, appSecret: config.meta.appSecret, es: config.whatsapp.esConfigId, getById: accountsStore.getById,
  };
  const calls = [];
  const origFetch = global.fetch;
  config.meta.appId = 'app-test';
  config.meta.appSecret = 'secret-test';
  accountsStore.getById = async (id) => (id === CLIENT ? { id: CLIENT, name: 'Cliente' } : null);
  global.fetch = async (url, opts = {}) => {
    const u = String(url);
    calls.push({ url: u, method: opts.method || 'GET', body: opts.body ? String(opts.body) : '' });
    const json = (data, status = 200) => ({ ok: status < 300, status, json: async () => data });
    if (u.includes('/oauth/access_token')) return json({ access_token: 'biz-token-test' });
    if (u.includes('/subscribed_apps')) return json({ success: true });
    if (u.includes('display_phone_number')) return json({ display_phone_number: '+55 11 98888-0000' });
    if (u.includes('/smb_app_data')) return json({ request_id: 'req-1' });
    return json({ error: { message: 'inesperado', code: 1 } }, 500);
  };
  try {
    assert.equal(wa.embeddedSignupPublic().configured, !!config.whatsapp.esConfigId);
    config.whatsapp.esConfigId = '';
    assert.deepEqual(wa.embeddedSignupPublic(), { configured: false, configId: null, appId: null, version: config.whatsapp.apiVersion });
    const out = await wa.completeEmbeddedSignup({
      accountId: CLIENT, code: 'code-test', wabaId: '999', phoneNumberId: PHONE_ID,
    });
    assert.equal(out.whatsapp.connected, true);
    assert.equal(out.whatsapp.displayPhone, '+55 11 98888-0000');
    assert.equal(out.sync.contacts.syncType, 'smb_app_state_sync');
    assert.equal(out.sync.history.syncType, 'history');
    assert.equal(calls.some((c) => c.url.includes('/register')), false);
    const syncs = calls.filter((c) => c.url.includes('/smb_app_data')).map((c) => JSON.parse(c.body).sync_type);
    assert.deepEqual(syncs, ['smb_app_state_sync', 'history']);
    const saved = JSON.stringify(db.settings[CLIENT]);
    assert.equal(saved.includes('biz-token-test'), false);
    assert.equal(saved.includes('secret-test'), false);
    assert.equal(saved.includes('code-test'), false);
    assert.equal(JSON.stringify(out).includes('biz-token-test'), false);
    assert.equal(db.numbers.get(PHONE_ID), CLIENT);
  } finally {
    config.meta.appId = prev.appId;
    config.meta.appSecret = prev.appSecret;
    config.whatsapp.esConfigId = prev.es;
    accountsStore.getById = prev.getById;
    global.fetch = origFetch;
  }
});

serial('coexistência só com waba_id: busca o número da conta, não chama /register e o front manda version v4', async () => {
  const db = installMemory();
  const prev = { appId: config.meta.appId, appSecret: config.meta.appSecret, getById: accountsStore.getById };
  const calls = [];
  const origFetch = global.fetch;
  let numbers = [
    { id: '111', display_phone_number: '+55 11 90000-0001', is_on_biz_app: false, platform_type: 'CLOUD_API' },
    { id: PHONE_ID, display_phone_number: '+55 11 96433-1403', is_on_biz_app: true, platform_type: 'CLOUD_API' },
  ];
  config.meta.appId = 'app-test';
  config.meta.appSecret = 'secret-test';
  accountsStore.getById = async (id) => (id === CLIENT ? { id: CLIENT, name: 'Cliente' } : null);
  global.fetch = async (url, opts = {}) => {
    const u = String(url);
    calls.push({ url: u, method: opts.method || 'GET', body: opts.body ? String(opts.body) : '' });
    const json = (data, status = 200) => ({ ok: status < 300, status, json: async () => data });
    if (u.includes('/oauth/access_token')) return json({ access_token: 'biz-token-test' });
    if (u.includes('/subscribed_apps')) return json({ success: true });
    if (u.includes('/phone_numbers')) return json({ data: numbers });
    if (u.includes('/smb_app_data')) return json({ request_id: 'req-2' });
    return json({ error: { message: 'inesperado', code: 1 } }, 500);
  };
  try {
    const out = await wa.completeEmbeddedSignup({ accountId: CLIENT, code: 'code-test', wabaId: '999' });
    assert.equal(out.whatsapp.phoneNumberId, PHONE_ID);
    assert.equal(out.whatsapp.displayPhone, '+55 11 96433-1403');
    assert.equal(out.sync.history.ok, true);
    assert.equal(calls.some((c) => c.url.includes('/register')), false);
    assert.ok(calls.some((c) => c.method === 'GET' && c.url.includes('/999/phone_numbers')));
    assert.ok(calls.filter((c) => c.url.includes('/smb_app_data')).every((c) => c.url.includes(`/${PHONE_ID}/`)));
    assert.equal(db.numbers.get(PHONE_ID), CLIENT);

    // Mais de um número no app Business: não adivinha.
    numbers = numbers.map((n) => ({ ...n, is_on_biz_app: true }));
    await assert.rejects(() => wa.completeEmbeddedSignup({ accountId: CLIENT, code: 'c2', wabaId: '999' }), /mais de um número/);
    // Conta sem números ainda.
    numbers = [];
    await assert.rejects(() => wa.completeEmbeddedSignup({ accountId: CLIENT, code: 'c3', wabaId: '999' }), /nenhum número/);
    // Sem waba_id continua sendo erro.
    await assert.rejects(() => wa.completeEmbeddedSignup({ accountId: CLIENT, code: 'c4' }), /Faltou/);
  } finally {
    config.meta.appId = prev.appId;
    config.meta.appSecret = prev.appSecret;
    accountsStore.getById = prev.getById;
    global.fetch = origFetch;
  }
  const fs = require('node:fs');
  const html = fs.readFileSync(require('node:path').join(__dirname, '..', '..', 'index.html'), 'utf8');
  assert.match(html, /extras: \{ setup: \{\}, version: 'v4', featureType: 'whatsapp_business_app_onboarding', sessionInfoVersion: '3' \}/);
  assert.match(html, /FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING/);
  assert.match(html, /if \(ccEs\.wabaId\) return true;/);
});

serial('sincronização de contatos do app grava nome e telefone', async () => {
  const db = installMemory();
  db.numbers.set(PHONE_ID, CLIENT);
  const once = await wa.handleWebhook(envelope('smb_app_state_sync', {
    metadata: { phone_number_id: PHONE_ID, display_phone_number: '15550783881' },
    state_sync: [{
      type: 'contact',
      action: 'add',
      contact: { full_name: 'Caio', phone_number: '16505559999' },
    }],
  }));
  assert.equal(once.contacts, 1);
  assert.equal(db.contacts[0].name, 'Caio');
  assert.equal(db.contacts[0].phone, '+16505559999');
  assert.equal(db.deals.length, 0);
  const again = await wa.handleWebhook(envelope('smb_app_state_sync', {
    metadata: { phone_number_id: PHONE_ID, display_phone_number: '15550783881' },
    state_sync: [{ type: 'contact', action: 'add', contact: { full_name: 'Caio', phone_number: '16505559999' } }],
  }));
  assert.equal(again.contacts, 1);
  assert.equal(db.contacts.length, 1);
});

serial('o webhook responde 200 antes de terminar o processamento', async () => {
  const origSig = wa.signatureOk;
  const origHandle = wa.handleWebhook;
  let called = false;
  let release;
  const gate = new Promise((r) => { release = r; });
  wa.signatureOk = () => true;
  wa.handleWebhook = () => { called = true; return gate; };
  const app = express();
  app.use(express.json({ limit: '10mb' }));
  app.use('/api/whatsapp', waRoutes);
  app.use((req, res, next) => { res.set('X-Cors', '1'); next(); });
  app.get('/api/whatsapp/embedded-signup', waRoutes.publicEsConfig);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const res = await Promise.race([
      new Promise((resolve, reject) => {
        const req = http.request({
          hostname: '127.0.0.1', port: server.address().port, method: 'POST', path: '/api/whatsapp/webhook',
          headers: { 'Content-Type': 'application/json' },
        }, (response) => {
          response.resume();
          response.on('end', () => resolve(response.statusCode));
        });
        req.on('error', reject);
        req.write(JSON.stringify({ object: 'whatsapp_business_account', entry: [] }));
        req.end();
      }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('o webhook segurou a resposta')), 1000)),
    ]);
    assert.equal(res, 200);
    await new Promise((r) => setImmediate(r));
    assert.equal(called, true);
    const pub = await new Promise((resolve, reject) => {
      http.get({ hostname: '127.0.0.1', port: server.address().port, path: '/api/whatsapp/embedded-signup' }, (response) => {
        const chunks = [];
        response.on('data', (c) => chunks.push(c));
        response.on('end', () => resolve({ status: response.statusCode, cors: response.headers['x-cors'], body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
      }).on('error', reject);
    });
    assert.equal(pub.status, 200);
    assert.equal(pub.cors, '1');
    assert.equal(typeof pub.body.configured, 'boolean');
    release({ messages: 0, statuses: 0, echoes: 0, history: 0, contacts: 0, disconnected: 0 });
  } finally {
    server.close();
    wa.signatureOk = origSig;
    wa.handleWebhook = origHandle;
  }
});
