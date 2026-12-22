// node --test test/whatsappQr.test.js — WhatsApp por QR code com o Baileys simulado.
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const express = require('express');

const config = require('../src/config');
const crmStore = require('../src/data/crmStore');
const accountsStore = require('../src/data/accountsStore');
const crm = require('../src/services/crmService');
const wa = require('../src/services/whatsappService');
const qr = require('../src/services/whatsappQr');
const crmRoutes = require('../src/routes/crm');
const { createSessionToken } = require('../src/lib/auth');
const { requireAdminAuth } = require('../src/middleware/adminAuth');

const CLIENT = 'instinto-digital';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sid-qr-'));
qr._setAuthBase(tmp);
qr._setDelay(async () => {});
qr._setQrLib(() => ({ toDataURL: async (s) => `data:image/png;base64,${Buffer.from(s).toString('base64')}` }));

/* ---- banco em memória ---- */
const db = { contacts: [], convs: [], messages: [], deals: [], settings: {}, numbers: new Map(), wa: new Set() };
const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));
Object.assign(crmStore, {
  getPipeline: async () => null,
  savePipeline: async (_c, p) => p,
  listDeals: async (c) => db.deals.filter((d) => d.clientId === c).map(clone),
  addDeal: async (c, d) => { db.deals.push(clone({ ...d, clientId: c })); return d; },
  getSettings: async (c) => clone(db.settings[c] || null),
  saveSettings: async (c, s) => { db.settings[c] = clone(s); return s; },
  findContactByPhone: async (c, phone) => clone(db.contacts.find((x) => x.clientId === c && String(x.phone || '').replace(/\D/g, '') === String(phone).replace(/\D/g, ''))) || null,
  findContactByUserId: async (c, u) => clone(db.contacts.find((x) => x.clientId === c && x.userId === u)) || null,
  addContact: async (c, contact) => { db.contacts.push(clone({ ...contact, clientId: c })); return contact; },
  saveContact: async (c, contact) => { const i = db.contacts.findIndex((x) => x.id === contact.id); db.contacts[i] = clone({ ...contact, clientId: c }); return contact; },
  getContact: async (c, id) => clone(db.contacts.find((x) => x.clientId === c && x.id === id)) || null,
  getConversationByContact: async (c, id) => clone(db.convs.find((x) => x.clientId === c && x.contactId === id)) || null,
  getConversation: async (c, id) => clone(db.convs.find((x) => x.clientId === c && x.id === id)) || null,
  saveConversation: async (c, conv) => { const row = clone({ ...conv, clientId: c }); const i = db.convs.findIndex((x) => x.id === conv.id); if (i < 0) db.convs.push(row); else db.convs[i] = row; return conv; },
  listConversations: async (c) => db.convs.filter((x) => x.clientId === c).map(clone),
  listContacts: async (c) => db.contacts.filter((x) => x.clientId === c).map(clone),
  addMessage: async (c, m) => { if (m.waId && db.wa.has(m.waId)) return false; if (m.waId) db.wa.add(m.waId); db.messages.push(clone({ ...m, clientId: c })); return true; },
  listMessages: async (c, convId) => db.messages.filter((m) => m.clientId === c && m.conversationId === convId).map(clone),
  getMessage: async (c, id) => clone(db.messages.find((m) => m.clientId === c && m.id === id)) || null,
  saveMessage: async (c, m) => { const i = db.messages.findIndex((x) => x.id === m.id); if (i >= 0) db.messages[i] = clone({ ...m, clientId: c }); return m; },
  setPhoneNumber: async (c, id) => { for (const [k, o] of db.numbers) if (o === c) db.numbers.delete(k); if (id) db.numbers.set(String(id), c); return true; },
});
accountsStore.getById = async (id) => (id === CLIENT ? { id: CLIENT, name: 'Instinto Digital' } : null);

/* ---- Baileys simulado ---- */
const fake = { sockets: [], sent: [], presence: [], pairing: [], loggedOut: 0, audioBuf: null, avatars: {} };
function makeFakeBaileys() {
  return {
    DisconnectReason: { loggedOut: 401, restartRequired: 515, connectionReplaced: 440, timedOut: 408 },
    Browsers: { windows: (b) => ['Windows', b, '10.0.22631'] },
    isJidGroup: (j) => j.endsWith('@g.us'),
    isJidBroadcast: (j) => j.endsWith('@broadcast'),
    generateMessageIDV2: () => `3EB0${fake.sent.length + 1}`,
    makeCacheableSignalKeyStore: (k) => k,
    useMultiFileAuthState: async (dir) => {
      const file = path.join(dir, 'creds.json');
      const creds = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { registered: false };
      return { state: { creds, keys: {} }, saveCreds: async () => fs.writeFileSync(file, JSON.stringify(creds)) };
    },
    makeWASocket: (opts) => {
      const ev = new EventEmitter();
      const sock = {
        opts, ev, user: null,
        requestPairingCode: async (phone) => { fake.pairing.push(phone); return 'ABCD1234'; },
        sendPresenceUpdate: async (p, jid) => { fake.presence.push([p, jid]); },
        sendMessage: async (jid, content, o) => { fake.sent.push({ jid, content, o }); return { key: { id: o.messageId, remoteJid: jid, fromMe: true }, message: content.audio ? { audioMessage: { ptt: !!content.ptt, mimetype: content.mimetype } } : { conversation: content.text } }; },
        downloadMediaMessage: async () => fake.audioBuf || Buffer.from('OggSfake-audio-bytes-for-test-padding'),
        profilePictureUrl: async (jid) => fake.avatars[jid] || null,
        logout: async () => { fake.loggedOut += 1; },
        end: () => {},
        // helpers do teste
        scan(phone) {
          opts.auth.creds.registered = true; opts.auth.creds.me = { id: `${phone}:1@s.whatsapp.net` };
          ev.emit('creds.update', {});
          sock.user = { id: `${phone}:1@s.whatsapp.net`, name: 'Jorge' };
          ev.emit('connection.update', { connection: 'open' });
        },
      };
      fake.sockets.push(sock);
      setImmediate(() => { if (!opts.auth.creds.registered) ev.emit('connection.update', { qr: `QR-${fake.sockets.length}` }); });
      return sock;
    },
  };
}
const fakeB = makeFakeBaileys();
qr._setBaileysLoader(async () => fakeB);

const tick = () => new Promise((r) => setTimeout(r, 20));
const last = () => fake.sockets[fake.sockets.length - 1];

function listen(app) { return new Promise((r) => { const s = app.listen(0, () => r(s)); }); }
function request(port, method, p, { token, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({ port, method, path: p, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) } }, (res) => {
      let raw = ''; res.on('data', (c) => { raw += c; }); res.on('end', () => resolve({ status: res.statusCode, json: raw ? JSON.parse(raw) : null }));
    });
    req.on('error', reject); if (data) req.write(data); req.end();
  });
}

test('textos do Baileys e telefone do JID', () => {
  assert.deepStrictEqual(qr._textOfBaileys({ conversation: 'oi' }), { type: 'text', text: 'oi' });
  assert.deepStrictEqual(qr._textOfBaileys({ ephemeralMessage: { message: { extendedTextMessage: { text: 'tudo bem?' } } } }), { type: 'text', text: 'tudo bem?' });
  assert.equal(qr._textOfBaileys({ imageMessage: {} }).text, '📷 Imagem');
  assert.equal(qr._textOfBaileys({ reactionMessage: { text: '👍' } }), null);
  assert.equal(qr._textOfBaileys({ protocolMessage: {} }), null);
  assert.equal(qr._phoneFromJid('5511964331403:12@s.whatsapp.net'), '5511964331403');
  assert.equal(qr._phoneFromJid('123@lid'), '');
});

test('rotas QR: login da agência, QR, conexão, mensagens, envio e logout', async () => {
  const prevMock = config.useMockData;
  config.useMockData = false;
  const app = express();
  app.use(express.json());
  app.use('/api/crm/:clientId', requireAdminAuth, crmRoutes.adminRouter);
  const server = await listen(app);
  const port = server.address().port;
  const admin = createSessionToken('jc');
  const client = createSessionToken(CLIENT, { role: 'client', clientId: CLIENT, v: 'x' });
  try {
    assert.equal((await request(port, 'POST', `/api/crm/${CLIENT}/whatsapp/qr/start`)).status, 401);
    assert.equal((await request(port, 'POST', `/api/crm/${CLIENT}/whatsapp/qr/start`, { token: client })).status, 403);

    const idle = await request(port, 'GET', `/api/crm/${CLIENT}/whatsapp/qr`, { token: admin });
    assert.equal(idle.json.status, 'idle');

    const started = await request(port, 'POST', `/api/crm/${CLIENT}/whatsapp/qr/start`, { token: admin, body: {} });
    assert.equal(started.status, 200);
    assert.equal(started.json.status, 'qr');
    assert.match(started.json.qr, /^data:image\/png;base64,/);
    // configuração conservadora do socket
    const o = last().opts;
    assert.equal(o.syncFullHistory, false);
    assert.equal(o.markOnlineOnConnect, false);
    assert.equal(o.shouldSyncHistoryMessage({ syncType: 0 }), true);
    assert.equal(o.shouldSyncHistoryMessage({ syncType: 3 }), true);
    assert.equal(o.shouldSyncHistoryMessage({ syncType: 2 }), false);
    assert.equal(o.shouldSyncHistoryMessage({ syncType: 1 }), false);
    assert.equal(o.shouldSyncHistoryMessage({ syncType: 3, fileLength: 9 * 1024 * 1024 }), false);
    assert.equal(o.shouldSyncHistoryMessage(), false);
    assert.deepStrictEqual(o.browser.slice(0, 2), ['Windows', 'Chrome']);
    assert.ok(fs.existsSync(path.join(tmp, `c_${CLIENT}`)));

    last().scan('5511964331403');
    await tick();
    const st = await request(port, 'GET', `/api/crm/${CLIENT}/whatsapp/qr`, { token: admin });
    assert.equal(st.json.status, 'connected');
    assert.equal(st.json.phone, '+55 11 96433-1403');
    assert.equal(st.json.qr, null);
    const settings = await crm.getSettings(CLIENT);
    assert.equal(settings.whatsapp.mode, 'qr');
    assert.deepStrictEqual(crm.whatsappView(settings, 'client'), { connected: true, displayPhone: '+55 11 96433-1403', disconnected: false });
    assert.equal(crm.whatsappView(settings, 'admin').mode, 'qr');

    // A lista de Conversas e o funil devolvem o mesmo "conectado" do QR.
    const convs = await request(port, 'GET', `/api/crm/${CLIENT}/conversations`, { token: admin });
    assert.equal(convs.status, 200);
    assert.equal(convs.json.whatsapp.connected, true);
    assert.equal(convs.json.whatsapp.disconnected, false);
    assert.equal(convs.json.whatsapp.mode, 'qr');
    assert.equal(convs.json.whatsapp.displayPhone, '+55 11 96433-1403');
    assert.equal(convs.json.whatsapp.phoneNumberId, null);
    const board = await request(port, 'GET', `/api/crm/${CLIENT}`, { token: admin });
    assert.equal(board.status, 200);
    assert.equal(board.json.whatsapp.connected, true);
    assert.equal(board.json.whatsapp.mode, 'qr');
    const clientView = await wa.connectionView(CLIENT, 'client');
    assert.deepStrictEqual(clientView, { connected: true, displayPhone: '+55 11 96433-1403', disconnected: false });
    // Salvar o formulário da API oficial sem ID não pode apagar o QR.
    const kept = await crm.saveWhatsappConfig(CLIENT, { phoneNumberId: '', wabaId: '', displayPhone: '' });
    assert.equal(kept.connected, true);
    assert.equal(kept.mode, 'qr');
    assert.equal((await crm.getSettings(CLIENT)).whatsapp.mode, 'qr');
    assert.equal(qr.getStatus(CLIENT).status, 'connected');

    // mensagem recebida entra no CRM com channel 'qr'; grupo, reação e 'append' não
    last().ev.emit('messages.upsert', { type: 'notify', messages: [
      { key: { id: 'A1', remoteJid: '5511988887777@s.whatsapp.net', fromMe: false }, pushName: 'Maria', messageTimestamp: 1765400000, message: { conversation: 'Oi, quero orçamento' } },
      { key: { id: 'G1', remoteJid: '1203630@g.us', fromMe: false }, message: { conversation: 'grupo' } },
      { key: { id: 'R1', remoteJid: '5511988887777@s.whatsapp.net', fromMe: false }, message: { reactionMessage: { text: '👍' } } },
    ] });
    last().ev.emit('messages.upsert', { type: 'append', messages: [
      { key: { id: 'H1', remoteJid: '5511977776666@s.whatsapp.net', fromMe: false }, message: { conversation: 'antiga' } },
    ] });
    await tick();
    assert.equal(db.messages.length, 1);
    assert.equal(db.messages[0].channel, 'qr');
    assert.equal(db.messages[0].waId, 'qr:A1');
    assert.equal(db.contacts[0].name, 'Maria');
    assert.equal(db.deals.length, 1);
    const convId = db.convs[0].id;

    // contato com LID: usa o telefone alternativo
    last().ev.emit('messages.upsert', { type: 'notify', messages: [
      { key: { id: 'L1', remoteJid: '99887766@lid', remoteJidAlt: '5511955554444@s.whatsapp.net' }, message: { conversation: 'oi pelo lid' } },
    ] });
    await tick();
    assert.ok(db.contacts.some((c) => c.phone === '+5511955554444'));

    // envio pela tela de Conversas vai pela sessão QR (sem janela de 24h)
    db.convs[0].lastInboundAt = new Date(Date.now() - 3 * 86400000).toISOString();
    const conv = await request(port, 'GET', `/api/crm/${CLIENT}/conversations/${convId}`, { token: admin });
    assert.equal(conv.json.windowOpen, true);
    const sent = await request(port, 'POST', `/api/crm/${CLIENT}/conversations/${convId}/messages`, { token: admin, body: { text: 'Olá Maria!' } });
    assert.equal(sent.status, 201);
    assert.equal(sent.json.channel, 'qr');
    assert.equal(sent.json.status, 'sent');
    assert.equal(fake.sent[0].jid, '5511988887777@s.whatsapp.net');
    assert.deepStrictEqual(fake.presence.map((p) => p[0]), ['composing', 'paused']);
    // eco da própria mensagem não duplica
    last().ev.emit('messages.upsert', { type: 'notify', messages: [
      { key: { id: fake.sent[0].o.messageId, remoteJid: '5511988887777@s.whatsapp.net', fromMe: true }, message: { conversation: 'Olá Maria!' } },
    ] });
    // mensagem que o Jorge mandou pelo celular entra como saída
    last().ev.emit('messages.upsert', { type: 'notify', messages: [
      { key: { id: 'P1', remoteJid: '5511988887777@s.whatsapp.net', fromMe: true }, message: { conversation: 'mandei do celular' } },
    ] });
    await tick();
    const convMsgs = db.messages.filter((m) => m.conversationId === convId);
    assert.equal(convMsgs.length, 3);
    assert.equal(convMsgs[2].direction, 'out');

    // limite por minuto (sem envio em massa)
    for (let i = 1; i < qr.LIMITS.perMinute; i++) {
      const r = await request(port, 'POST', `/api/crm/${CLIENT}/conversations/${convId}/messages`, { token: admin, body: { text: `msg ${i}` } });
      assert.equal(r.status, 201);
    }
    const blocked = await request(port, 'POST', `/api/crm/${CLIENT}/conversations/${convId}/messages`, { token: admin, body: { text: 'mais uma' } });
    assert.equal(blocked.status, 429);

    // logout: apaga a sessão do disco e a configuração
    const out = await request(port, 'POST', `/api/crm/${CLIENT}/whatsapp/qr/logout`, { token: admin });
    assert.equal(out.status, 200);
    assert.equal(fake.loggedOut, 1);
    assert.equal(fs.existsSync(path.join(tmp, `c_${CLIENT}`)), false);
    assert.equal((await crm.getSettings(CLIENT)).whatsapp, null);
    assert.equal((await request(port, 'GET', `/api/crm/${CLIENT}/whatsapp/qr`, { token: admin })).json.status, 'idle');
  } finally {
    config.useMockData = prevMock;
    qr._reset();
    server.close();
  }
});

test('código de pareamento, recusa sem trocar da API oficial e restauração', async () => {
  db.settings[CLIENT] = { whatsapp: { phoneNumberId: '111', wabaId: '222', displayPhone: '+55 11 90000-0000' } };
  await assert.rejects(qr.start(CLIENT, {}), (e) => e.status === 409);

  const r = await qr.start(CLIENT, { phone: '55 (11) 96433-1403', replace: true });
  assert.equal(r.status, 'qr');
  assert.equal(r.pairingCode, 'ABCD-1234');
  assert.equal(fake.pairing.at(-1), '5511964331403');
  last().scan('5511964331403');
  await tick();
  assert.equal(db.settings[CLIENT].whatsapp.mode, 'qr');
  assert.equal(db.numbers.size, 0); // número da API oficial desligado deste cliente

  // simula reinício do servidor: sessão some da memória e volta do disco
  qr._reset();
  const before = fake.sockets.length;
  const restored = await qr.restoreAll();
  assert.deepStrictEqual(restored, [CLIENT]);
  assert.equal(fake.sockets.length, before + 1);
  assert.equal(last().opts.auth.creds.registered, true);

  // celular desconectou o aparelho: apaga a sessão e marca desconectado
  last().ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 401 } } } });
  await tick();
  assert.equal(qr.getStatus(CLIENT).status, 'idle');
  assert.equal(db.settings[CLIENT].whatsapp.disconnected, true);
  assert.equal(fs.existsSync(path.join(tmp, `c_${CLIENT}`, 'creds.json')), false);
  qr._reset();
});

test('QR expirado sem escanear para a sessão', async () => {
  db.settings[CLIENT] = null;
  const r = await qr.start(CLIENT, {});
  assert.equal(r.status, 'qr');
  last().ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 408 } } } });
  await tick();
  assert.equal(qr.getStatus(CLIENT).status, 'idle');
  qr._reset();
});

test('server.js liga a restauração e a versão nova', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/server.js'), 'utf8');
  assert.match(src, /whatsappQr'\)\.restoreAll\(\)/);
  assert.match(src, /2026-12-22-crm-audio-avatars/);
});

test('Conversas mostra conectado quando a sessão QR está no ar e o cadastro foi apagado', async () => {
  db.settings[CLIENT] = null;
  db.contacts = []; db.convs = []; db.messages = []; db.deals = []; db.wa.clear();
  const prevMock = config.useMockData;
  config.useMockData = false;
  try {
    await qr.start(CLIENT, {});
    last().scan('5511964331403');
    await tick();
    assert.equal((await crm.getSettings(CLIENT)).whatsapp.mode, 'qr');
    db.settings[CLIENT] = { tags: [{ id: 'tag_keep', name: 'Manter' }] };
    const view = await wa.connectionView(CLIENT, 'admin');
    assert.equal(view.connected, true);
    assert.equal(view.mode, 'qr');
    assert.equal(view.displayPhone, '+55 11 96433-1403');
    assert.equal(view.phoneNumberId, null);
    assert.equal(view.wabaId, null);
    assert.equal(view.tokenSaved, false);
    assert.equal(view.disconnectEvent, undefined);
    const saved = await crm.getSettings(CLIENT);
    assert.equal(saved.whatsapp.mode, 'qr');
    assert.equal(saved.tags.some((t) => t.id === 'tag_keep'), true);
    const hidden = await wa.connectionView(CLIENT, 'client');
    assert.deepStrictEqual(hidden, { connected: true, displayPhone: '+55 11 96433-1403', disconnected: false });
    assert.equal(JSON.stringify(hidden).includes('qr'), false);

    // A conversa aberta não fica presa na janela de 24h da API oficial.
    const contact = { id: 'ct1', name: 'Maria', phone: '+5511988887777', createdAt: new Date().toISOString() };
    await crmStore.addContact(CLIENT, contact);
    const opened = { id: 'cv1', contactId: 'ct1', assignee: null, unread: 0, status: 'open', createdAt: contact.createdAt, lastAt: contact.createdAt, lastText: '', lastDirection: null, lastInboundAt: new Date(Date.now() - 3 * 86400000).toISOString() };
    await crmStore.saveConversation(CLIENT, opened);
    db.settings[CLIENT] = { tags: [] };
    const detail = await wa.getConversation(CLIENT, opened.id);
    assert.equal(detail.windowOpen, true);
    assert.equal((await crm.getSettings(CLIENT)).whatsapp.mode, 'qr');

    const cloud = await crm.saveWhatsappConfig(CLIENT, { phoneNumberId: '333', wabaId: '444', displayPhone: '+55 11 90000-1111' });
    assert.equal(cloud.mode, 'cloud');
    assert.equal(cloud.connected, true);
    assert.equal(cloud.phoneNumberId, '333');
    assert.equal(qr.getStatus(CLIENT).status, 'idle');
    const after = await wa.connectionView(CLIENT, 'admin');
    assert.equal(after.mode, 'cloud');
    assert.equal(after.connected, true);
    assert.equal(after.displayPhone, '+55 11 90000-1111');
    assert.equal(after.phoneNumberId, '333');
  } finally {
    config.useMockData = prevMock;
    qr._reset();
  }
});

async function connectFresh() {
  db.contacts = [];
  db.convs = [];
  db.messages = [];
  db.deals = [];
  db.wa.clear();
  db.settings[CLIENT] = null;
  db.numbers.clear();
  qr._reset();
  fs.rmSync(path.join(tmp, `c_${CLIENT}`), { recursive: true, force: true });
  const started = await qr.start(CLIENT, {});
  assert.equal(started.status, 'qr');
  last().scan('5511964331403');
  await qr._sessions.get(CLIENT).crmChain;
  await tick();
  assert.equal(qr.getStatus(CLIENT).status, 'connected');
}

test('messaging-history.set importa 1:1 recente, preserva data e não duplica', async () => {
  assert.equal(qr._shouldSyncHistoryMessage({ syncType: 3, fileLength: { low: 100, high: 0 } }), true);
  assert.equal(qr._shouldSyncHistoryMessage({ syncType: 3, fileLength: { low: 0, high: 1 } }), false);
  assert.equal(qr._shouldSyncHistoryMessage({ syncType: 4 }), true);
  assert.equal(qr._shouldSyncHistoryMessage({ syncType: 1 }), false);

  await connectFresh();
  const now = Math.floor(Date.now() / 1000);
  const iso = (sec) => new Date(sec * 1000).toISOString();
  const tMariaIn = now - 7200;
  const tMariaOut = now - 3600;
  const tJoao = now - 1800;
  const tPedro = now - 900;
  const tLia = now - 5000;
  const tOld = now - 40 * 24 * 60 * 60;
  const payload = {
    syncType: 3,
    contacts: [
      { id: '5511988887777@s.whatsapp.net', name: 'Maria Souza', notify: 'Mari' },
      { id: '5511977776666@s.whatsapp.net', notify: 'João' },
      { id: '99887766@lid', name: 'Lia', phoneNumber: '5511955554444@s.whatsapp.net' },
    ],
    chats: [{ id: '5511911112222@s.whatsapp.net', name: 'Pedro' }],
    lidPnMappings: [{ lid: '99887766@lid', pn: '5511955554444@s.whatsapp.net' }],
    messages: [
      { key: { id: 'H-A-IN', remoteJid: '5511988887777@s.whatsapp.net', fromMe: false }, pushName: 'Mari', messageTimestamp: { low: tMariaIn, high: 0 }, message: { conversation: 'Oi, quero orçamento' } },
      { key: { id: 'H-A-IN', remoteJid: '5511988887777@s.whatsapp.net', fromMe: false }, messageTimestamp: tMariaIn, message: { conversation: 'Oi, quero orçamento' } },
      { key: { id: 'H-A-OUT', remoteJid: '5511988887777@s.whatsapp.net', fromMe: true }, messageTimestamp: tMariaOut, status: 4, message: { conversation: 'Segue o orçamento' } },
      { key: { id: 'H-A-IMG', remoteJid: '5511988887777@s.whatsapp.net', fromMe: false }, messageTimestamp: tMariaIn + 10, message: { imageMessage: { caption: 'foto do orçamento' } } },
      { key: { id: 'H-B', remoteJid: '5511977776666@s.whatsapp.net', fromMe: false }, pushName: 'João', messageTimestamp: tJoao, message: { conversation: 'Tem horário?' } },
      { key: { id: 'H-C', remoteJid: '5511911112222@s.whatsapp.net', fromMe: true }, pushName: 'Jorge', messageTimestamp: tPedro, message: { conversation: 'Falo amanhã' } },
      { key: { id: 'H-LID', remoteJid: '99887766@lid', fromMe: false }, pushName: 'Lia push', messageTimestamp: tLia, message: { conversation: 'oi lid' } },
      { key: { id: 'H-OLD', remoteJid: '5511966665555@s.whatsapp.net', fromMe: false }, messageTimestamp: tOld, message: { conversation: 'muito antiga' } },
      { key: { id: 'H-G', remoteJid: '1203630@g.us', fromMe: false }, messageTimestamp: now - 100, message: { conversation: 'grupo' } },
      { key: { id: 'H-S', remoteJid: 'status@broadcast', fromMe: false }, messageTimestamp: now - 100, message: { conversation: 'status' } },
      { key: { id: 'H-N', remoteJid: '123@newsletter', fromMe: false }, messageTimestamp: now - 100, message: { conversation: 'canal' } },
      { key: { id: 'H-ME', remoteJid: '5511964331403@s.whatsapp.net', fromMe: false }, messageTimestamp: now - 100, message: { conversation: 'eu mesmo' } },
      { key: { id: 'H-R', remoteJid: '5511988887777@s.whatsapp.net', fromMe: false }, messageTimestamp: now - 100, message: { reactionMessage: { text: '👍' } } },
    ],
  };
  last().ev.emit('messaging-history.set', payload);
  await qr._sessions.get(CLIENT).crmChain;

  const ids = db.messages.map((m) => m.waId).sort();
  assert.deepStrictEqual(ids, ['qr:H-A-IMG', 'qr:H-A-IN', 'qr:H-A-OUT', 'qr:H-B', 'qr:H-C', 'qr:H-LID']);
  assert.equal(db.deals.length, 0);
  assert.ok(db.convs.every((c) => c.unread === 0));
  assert.ok(db.messages.every((m) => m.channel === 'qr'));

  const maria = db.contacts.find((c) => c.phone === '+5511988887777');
  assert.equal(maria.name, 'Maria Souza');
  const joao = db.contacts.find((c) => c.phone === '+5511977776666');
  assert.equal(joao.name, 'João');
  const pedro = db.contacts.find((c) => c.phone === '+5511911112222');
  assert.equal(pedro.name, 'Pedro');
  const lia = db.contacts.find((c) => c.phone === '+5511955554444');
  assert.equal(lia.name, 'Lia');

  const convOf = (contact) => db.convs.find((c) => c.contactId === contact.id);
  const mariaConv = convOf(maria);
  const mariaMsgs = db.messages.filter((m) => m.conversationId === mariaConv.id).sort((a, b) => a.at.localeCompare(b.at));
  assert.deepStrictEqual(mariaMsgs.map((m) => m.text), ['Oi, quero orçamento', 'foto do orçamento', 'Segue o orçamento']);
  assert.deepStrictEqual(mariaMsgs.map((m) => m.direction), ['in', 'in', 'out']);
  assert.equal(mariaMsgs[0].at, iso(tMariaIn));
  assert.equal(mariaMsgs[1].at, iso(tMariaIn + 10));
  assert.equal(mariaMsgs[1].type, 'image');
  assert.equal(mariaMsgs[2].at, iso(tMariaOut));
  assert.equal(mariaMsgs[2].status, 'read');
  assert.equal(mariaMsgs[2].by.name, 'App do WhatsApp');
  assert.equal(mariaConv.lastAt, iso(tMariaOut));
  assert.equal(mariaConv.lastText, 'Segue o orçamento');
  assert.equal(mariaConv.lastDirection, 'out');
  assert.equal(mariaConv.lastInboundAt, iso(tMariaIn + 10));
  assert.equal(mariaConv.createdAt, iso(tMariaIn));

  const pedroConv = convOf(pedro);
  assert.equal(pedroConv.lastAt, iso(tPedro));
  assert.equal(pedroConv.lastDirection, 'out');
  assert.equal(pedroConv.lastInboundAt, null);
  const joaoConv = convOf(joao);
  assert.equal(joaoConv.lastAt, iso(tJoao));
  assert.equal(joaoConv.lastDirection, 'in');
  assert.equal(joaoConv.lastInboundAt, iso(tJoao));

  const ordered = [...db.convs].sort((a, b) => String(b.lastAt).localeCompare(String(a.lastAt)));
  assert.deepStrictEqual(ordered.map((c) => c.contactId), [pedro.id, joao.id, maria.id, lia.id]);

  last().ev.emit('messaging-history.set', payload);
  await qr._sessions.get(CLIENT).crmChain;
  assert.equal(db.messages.length, 6);
  assert.equal(db.contacts.length, 4);
  assert.equal(db.deals.length, 0);

  last().ev.emit('messaging-history.set', {
    syncType: 2,
    messages: [{ key: { id: 'H-FULL', remoteJid: '5511944443333@s.whatsapp.net', fromMe: false }, messageTimestamp: now - 60, message: { conversation: 'arquivo completo' } }],
  });
  last().ev.emit('messages.upsert', { type: 'append', messages: [
    { key: { id: 'H-APPEND', remoteJid: '5511944443333@s.whatsapp.net', fromMe: false }, messageTimestamp: now - 60, message: { conversation: 'append' } },
  ] });
  await qr._sessions.get(CLIENT).crmChain;
  await tick();
  assert.equal(db.messages.some((m) => m.waId === 'qr:H-FULL' || m.waId === 'qr:H-APPEND'), false);

  last().ev.emit('messages.upsert', { type: 'notify', messages: [
    { key: { id: 'LIVE1', remoteJid: '5511900001111@s.whatsapp.net', fromMe: false }, pushName: 'Nova', messageTimestamp: now, message: { conversation: 'acabei de chegar' } },
  ] });
  await qr._sessions.get(CLIENT).crmChain;
  assert.equal(db.deals.length, 1);
  const nova = db.contacts.find((c) => c.phone === '+5511900001111');
  assert.equal(convOf(nova).unread, 1);
  assert.ok(db.convs.filter((c) => c.contactId !== nova.id).every((c) => c.unread === 0));
  qr._reset();
});

test('messaging-history.set corta pelo teto e fica com o que é mais recente', async () => {
  const before = qr._setHistoryLimits({ maxChats: 1, maxPerChat: 2, maxMessages: 2 });
  try {
    await connectFresh();
    const now = Math.floor(Date.now() / 1000);
    const msg = (id, jid, sec, text) => ({ key: { id, remoteJid: jid, fromMe: false }, messageTimestamp: sec, message: { conversation: text } });
    last().ev.emit('messaging-history.set', {
      syncType: 0,
      messages: [
        msg('old1', '5511910000001@s.whatsapp.net', now - 5000, 'antiga 1'),
        msg('old2', '5511910000001@s.whatsapp.net', now - 4000, 'antiga 2'),
        msg('old3', '5511910000001@s.whatsapp.net', now - 3000, 'antiga 3'),
        msg('new1', '5511920000002@s.whatsapp.net', now - 50, 'nova 1'),
        msg('new2', '5511920000002@s.whatsapp.net', now - 40, 'nova 2'),
        msg('new3', '5511920000002@s.whatsapp.net', now - 30, 'nova 3'),
      ],
    });
    await qr._sessions.get(CLIENT).crmChain;
    assert.deepStrictEqual(db.messages.map((m) => m.text), ['nova 2', 'nova 3']);
    assert.equal(db.convs.length, 1);
    assert.equal(db.convs[0].lastText, 'nova 3');
    assert.equal(db.convs[0].lastAt, new Date((now - 30) * 1000).toISOString());
    assert.equal(db.convs[0].createdAt, new Date((now - 40) * 1000).toISOString());
    assert.equal(db.convs[0].unread, 0);
    assert.equal(db.deals.length, 0);

    last().ev.emit('messaging-history.set', {
      syncType: 3,
      messages: [msg('newer', '5511930000003@s.whatsapp.net', now - 10, 'mais nova')],
    });
    await qr._sessions.get(CLIENT).crmChain;
    assert.equal(db.messages.length, 2);
    assert.equal(db.convs.length, 1);
    assert.equal(db.messages.some((m) => m.text === 'mais nova'), false);
  } finally {
    qr._setHistoryLimits(before);
    qr._reset();
  }
});
