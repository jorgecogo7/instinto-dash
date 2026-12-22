// node --test test/crmAudioAvatar.test.js — áudio, player e foto no CRM.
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
const wa = require('../src/services/whatsappService');
const qr = require('../src/services/whatsappQr');
const media = require('../src/services/crmMedia');
const crmRoutes = require('../src/routes/crm');
const { createSessionToken } = require('../src/lib/auth');
const { requireAdminAuth } = require('../src/middleware/adminAuth');

const CLIENT = 'instinto-digital';
const tmpAuth = fs.mkdtempSync(path.join(os.tmpdir(), 'sid-qr-av-'));
const tmpMedia = fs.mkdtempSync(path.join(os.tmpdir(), 'sid-media-av-'));
qr._setAuthBase(tmpAuth);
qr._setDelay(async () => {});
qr._setQrLib(() => ({ toDataURL: async (s) => `data:image/png;base64,${Buffer.from(s).toString('base64')}` }));
media._setBase(tmpMedia);

const db = { contacts: [], convs: [], messages: [], deals: [], settings: {}, numbers: new Map(), wa: new Set() };
const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));
Object.assign(crmStore, {
  getPipeline: async () => null,
  savePipeline: async (_c, p) => p,
  listDeals: async (c) => db.deals.filter((d) => d.clientId === c).map(clone),
  addDeal: async (c, d) => { db.deals.push(clone({ ...d, clientId: c })); return d; },
  getDeal: async (c, id) => clone(db.deals.find((d) => d.clientId === c && d.id === id)) || null,
  getSettings: async (c) => clone(db.settings[c] || null),
  saveSettings: async (c, s) => { db.settings[c] = clone(s); return s; },
  findContactByPhone: async (c, phone) => clone(db.contacts.find((x) => x.clientId === c && String(x.phone || '').replace(/\D/g, '') === String(phone).replace(/\D/g, ''))) || null,
  findContactByUserId: async (c, u) => clone(db.contacts.find((x) => x.clientId === c && x.userId === u)) || null,
  addContact: async (c, contact) => { db.contacts.push(clone({ ...contact, clientId: c })); return contact; },
  saveContact: async (c, contact) => { const i = db.contacts.findIndex((x) => x.id === contact.id); db.contacts[i] = clone({ ...contact, clientId: c }); return contact; },
  getContact: async (c, id) => clone(db.contacts.find((x) => x.clientId === c && x.id === id)) || null,
  listContacts: async (c) => db.contacts.filter((x) => x.clientId === c).map(clone),
  getConversationByContact: async (c, id) => clone(db.convs.find((x) => x.clientId === c && x.contactId === id)) || null,
  getConversation: async (c, id) => clone(db.convs.find((x) => x.clientId === c && x.id === id)) || null,
  saveConversation: async (c, conv) => { const row = clone({ ...conv, clientId: c }); const i = db.convs.findIndex((x) => x.id === conv.id); if (i < 0) db.convs.push(row); else db.convs[i] = row; return conv; },
  listConversations: async (c) => db.convs.filter((x) => x.clientId === c).map(clone),
  addMessage: async (c, m) => { if (m.waId && db.wa.has(m.waId)) return false; if (m.waId) db.wa.add(m.waId); db.messages.push(clone({ ...m, clientId: c })); return true; },
  listMessages: async (c, convId) => db.messages.filter((m) => m.clientId === c && m.conversationId === convId).map(clone),
  getMessage: async (c, id) => clone(db.messages.find((m) => m.clientId === c && m.id === id)) || null,
  saveMessage: async (c, m) => { const i = db.messages.findIndex((x) => x.id === m.id); if (i >= 0) db.messages[i] = clone({ ...m, clientId: c }); return m; },
  setPhoneNumber: async (c, id) => { for (const [k, o] of db.numbers) if (o === c) db.numbers.delete(k); if (id) db.numbers.set(String(id), c); return true; },
});
accountsStore.getById = async (id) => (id === CLIENT ? { id: CLIENT, name: 'Instinto Digital' } : null);

const fake = { sockets: [], sent: [], audioBuf: Buffer.from('OggS' + 'a'.repeat(80)), avatars: {}, picCalls: 0 };
function makeFakeBaileys() {
  return {
    DisconnectReason: { loggedOut: 401, restartRequired: 515, connectionReplaced: 440, timedOut: 408 },
    Browsers: { windows: (b) => ['Windows', b, '10.0.22631'] },
    isJidGroup: (j) => j.endsWith('@g.us'),
    generateMessageIDV2: () => `AUD${Date.now()}${fake.sent.length + 1}`,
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
        sendPresenceUpdate: async () => {},
        sendMessage: async (jid, content, o) => {
          fake.sent.push({ jid, content, o });
          return { key: { id: o.messageId, remoteJid: jid, fromMe: true }, message: content.audio ? { audioMessage: { ptt: true } } : { conversation: content.text } };
        },
        downloadMediaMessage: async () => fake.audioBuf,
        profilePictureUrl: async (jid) => { fake.picCalls += 1; return fake.avatars[jid] || null; },
        logout: async () => {},
        end: () => {},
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
qr._setBaileysLoader(async () => makeFakeBaileys());

const tick = () => new Promise((r) => setTimeout(r, 30));
const last = () => fake.sockets[fake.sockets.length - 1];
function listen(app) { return new Promise((r) => { const s = app.listen(0, () => r(s)); }); }
function request(port, method, p, { token, body, raw, type } = {}) {
  return new Promise((resolve, reject) => {
    const data = raw || (body ? JSON.stringify(body) : null);
    const headers = { ...(token ? { Authorization: `Bearer ${token}` } : {}) };
    if (raw) headers['Content-Type'] = type || 'audio/ogg';
    else headers['Content-Type'] = 'application/json';
    const req = http.request({ port, method, path: p, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        const ct = res.headers['content-type'] || '';
        resolve({ status: res.statusCode, buf, json: ct.includes('json') && buf.length ? JSON.parse(buf.toString()) : null, type: ct });
      });
    });
    req.on('error', reject); if (data) req.write(data); req.end();
  });
}

async function connect() {
  db.contacts = []; db.convs = []; db.messages = []; db.deals = []; db.wa.clear();
  db.settings[CLIENT] = null;
  qr._reset();
  fs.rmSync(path.join(tmpAuth, `c_${CLIENT}`), { recursive: true, force: true });
  fake.sent = [];
  const started = await qr.start(CLIENT, {});
  assert.equal(started.status, 'qr');
  last().scan('5511964331403');
  await qr._sessions.get(CLIENT).crmChain;
  await tick();
}

test('áudio do Baileys guarda tipo, ptt e chave sem baixar no histórico', () => {
  const mediaInfo = qr._mediaOfBaileys({
    audioMessage: { ptt: true, seconds: 6, mimetype: 'audio/ogg; codecs=opus', mediaKey: Buffer.from('abc'), url: 'https://mmg.whatsapp.net/a' },
  }, { id: 'A1', remoteJid: '5511988887777@s.whatsapp.net', fromMe: false });
  assert.equal(mediaInfo.kind, 'audio');
  assert.equal(mediaInfo.ptt, true);
  assert.equal(mediaInfo.seconds, 6);
  assert.equal(mediaInfo.available, false);
  assert.ok(mediaInfo.ref.mediaKey);
  assert.equal(qr._textOfBaileys({ audioMessage: { ptt: true } }).text, '🎤 Áudio');
});

test('áudio ao vivo baixa, a API entrega o arquivo e a tela não vê a chave', async () => {
  const prevMock = config.useMockData;
  config.useMockData = false;
  const app = express();
  app.use((req, res, next) => {
    if (req.method === 'POST' && /\/audio\/?$/.test(req.path)) {
      return requireAdminAuth(req, res, () => express.raw({ type: () => true, limit: '3mb' })(req, res, next));
    }
    express.json()(req, res, next);
  });
  app.use('/api/crm/:clientId', requireAdminAuth, crmRoutes.adminRouter);
  const server = await listen(app);
  const port = server.address().port;
  const admin = createSessionToken('jc');
  try {
    await connect();
    last().ev.emit('messages.upsert', { type: 'notify', messages: [{
      key: { id: 'AUD1', remoteJid: '5511988887777@s.whatsapp.net', fromMe: false },
      pushName: 'Maria',
      messageTimestamp: Math.floor(Date.now() / 1000),
      message: { audioMessage: { ptt: true, seconds: 5, mimetype: 'audio/ogg; codecs=opus', mediaKey: Buffer.from('k'), url: 'https://example.com/a' } },
    }] });
    await qr._sessions.get(CLIENT).crmChain;
    await tick();
    await tick();
    assert.equal(db.messages.length, 1);
    assert.equal(db.messages[0].type, 'audio');
    assert.ok(db.messages[0].media && db.messages[0].media.ref && db.messages[0].media.ref.mediaKey);

    const convId = db.convs[0].id;
    const detail = await request(port, 'GET', `/api/crm/${CLIENT}/conversations/${convId}`, { token: admin });
    assert.equal(detail.status, 200);
    const shown = detail.json.messages[0];
    assert.equal(shown.type, 'audio');
    assert.equal(shown.media.kind, 'audio');
    assert.equal(shown.media.ptt, true);
    assert.equal(JSON.stringify(shown).includes('mediaKey'), false);
    assert.equal(JSON.stringify(detail.json).includes('mmg.whatsapp'), false);

    const file = await request(port, 'GET', `/api/crm/${CLIENT}/conversations/${convId}/messages/${shown.id}/media`, { token: admin });
    assert.equal(file.status, 200);
    assert.ok(file.buf.length > 10);

    const noAuth = await request(port, 'GET', `/api/crm/${CLIENT}/conversations/${convId}/messages/${shown.id}/media`);
    assert.equal(noAuth.status, 401);

    const ogg = Buffer.alloc(80, 9); ogg.write('OggS');
    const sent = await request(port, 'POST', `/api/crm/${CLIENT}/conversations/${convId}/audio`, { token: admin, raw: ogg, type: 'audio/ogg' });
    assert.equal(sent.status, 201);
    assert.equal(sent.json.type, 'audio');
    assert.equal(sent.json.media.kind, 'audio');
    assert.equal(fake.sent.at(-1).content.ptt, true);
    assert.ok(Buffer.isBuffer(fake.sent.at(-1).content.audio));

    const playSent = await request(port, 'GET', `/api/crm/${CLIENT}/conversations/${convId}/messages/${sent.json.id}/media`, { token: admin });
    assert.equal(playSent.status, 200);
  } finally {
    config.useMockData = prevMock;
    qr._reset();
    server.close();
  }
});

test('foto de perfil cai nas iniciais quando o WhatsApp recusa ou não há sessão', async () => {
  const prevMock = config.useMockData;
  config.useMockData = false;
  const app = express();
  app.use(express.json());
  app.use('/api/crm/:clientId', requireAdminAuth, crmRoutes.adminRouter);
  const server = await listen(app);
  const port = server.address().port;
  const admin = createSessionToken('jc');
  const jpeg = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xFF, 0xD9]);
  const imgServer = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'image/jpeg' }); res.end(jpeg); });
  await new Promise((r) => imgServer.listen(0, r));
  const imgPort = imgServer.address().port;
  try {
    await connect();
    last().ev.emit('messages.upsert', { type: 'notify', messages: [{
      key: { id: 'T1', remoteJid: '5511988887777@s.whatsapp.net', fromMe: false },
      pushName: 'Maria', messageTimestamp: Math.floor(Date.now() / 1000), message: { conversation: 'oi' },
    }] });
    await qr._sessions.get(CLIENT).crmChain;
    await tick();
    const contactId = db.contacts[0].id;
    fake.avatars['5511988887777@s.whatsapp.net'] = `http://127.0.0.1:${imgPort}/p.jpg`;
    // fetch do backend exige https; a URL http cai no fallback sem quebrar a lista.
    const miss = await request(port, 'GET', `/api/crm/${CLIENT}/contacts/${contactId}/avatar`, { token: admin });
    assert.equal(miss.status, 404);

    fake.avatars = {};
    media.saveAvatar(CLIENT, contactId, null);
    const again = await request(port, 'GET', `/api/crm/${CLIENT}/contacts/${contactId}/avatar`, { token: admin });
    assert.equal(again.status, 404);

    const list = await request(port, 'GET', `/api/crm/${CLIENT}/conversations`, { token: admin });
    assert.equal(list.status, 200);
    assert.equal(list.json.conversations[0].contact.avatar, true);

    media.saveAvatar(CLIENT, contactId, jpeg, 'image/jpeg');
    const hit = await request(port, 'GET', `/api/crm/${CLIENT}/contacts/${contactId}/avatar`, { token: admin });
    assert.equal(hit.status, 200);
    assert.match(hit.type, /image\/jpeg/);
    assert.equal(hit.buf[0], 0xFF);
  } finally {
    config.useMockData = prevMock;
    qr._reset();
    server.close();
    imgServer.close();
  }
});

test('mensagem antiga sem arquivo de áudio responde 404 em vez de quebrar', async () => {
  const conv = { id: 'cv-old', contactId: 'ct-old', unread: 0, status: 'open', createdAt: new Date().toISOString(), lastAt: new Date().toISOString() };
  db.convs = [conv];
  db.messages = [{ id: 'old-aud', clientId: CLIENT, conversationId: 'cv-old', type: 'audio', text: '🎤 Áudio', at: conv.lastAt, media: { kind: 'audio', available: false } }];
  await assert.rejects(() => wa.getMessageMedia(CLIENT, 'cv-old', 'old-aud'), (e) => e.status === 404);
});
