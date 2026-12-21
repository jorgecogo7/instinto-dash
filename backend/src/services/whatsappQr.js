const fs = require('fs');
const os = require('os');
const path = require('path');
const config = require('../config');
const crmStore = require('../data/crmStore');
const crm = require('./crmService');

/**
 * WhatsApp por QR code (caminho NÃO oficial, protocolo do WhatsApp Web, Baileys).
 *
 * - Uma sessão por cliente. O celular escaneia o QR (ou digita o código de
 *   pareamento) e o servidor vira um "aparelho conectado", como o WhatsApp Web.
 * - A sessão fica gravada em disco FORA da pasta do deploy (a Hostinger troca
 *   hbuilds/current a cada deploy). Padrão: ~/sid-data/whatsapp-qr/<cliente>.
 *   Pode trocar com WHATSAPP_QR_DIR. Esses arquivos são a chave da sessão:
 *   nunca vão para o repositório nem para a resposta da API.
 * - Mensagens recebidas entram no mesmo CRM do webhook da Cloud API, com
 *   channel 'qr'. O caminho oficial não muda; o cliente usa um modo por vez.
 * - Cuidado com bloqueio: sem envio em massa, limite de envio por minuto e
 *   por hora, navegador de desktop comum, sem baixar o histórico completo e
 *   sem ficar "online" o tempo todo (o celular continua recebendo notificação).
 */

const { CrmError, nowIso } = crm;

const LIMITS = {
  minGapMs: 2500, // intervalo mínimo entre dois envios do mesmo cliente
  perMinute: 12,
  perHour: 120,
};
const QR_WAIT_MS = 20000;
const RECONNECT_BASE_MS = 5000;
const RECONNECT_MAX_MS = 5 * 60 * 1000;
const MAX_REPLACED_RETRIES = 3;

let baileysLoader = () => import('@whiskeysockets/baileys');
let qrLib = () => require('qrcode');
let authBaseOverride = null;
let delay = (ms) => new Promise((r) => setTimeout(r, ms));

const sessions = new Map(); // clientId -> sessão

/* ---------- Pastas ---------- */

function authBase() {
  return authBaseOverride || config.whatsapp.qrDir || path.join(os.homedir(), 'sid-data', 'whatsapp-qr');
}

function safeId(clientId) {
  const id = String(clientId || '');
  if (!/^[A-Za-z0-9_-]{1,120}$/.test(id)) throw new CrmError(400, 'Cliente inválido.');
  return id;
}

function authDir(clientId) {
  return path.join(authBase(), `c_${safeId(clientId)}`);
}

function wipeAuth(clientId) {
  try { fs.rmSync(authDir(clientId), { recursive: true, force: true }); } catch (err) {
    console.error('WhatsApp QR: não apaguei a sessão antiga:', err && err.message);
  }
}

function hasSavedLogin(clientId) {
  try {
    const raw = fs.readFileSync(path.join(authDir(clientId), 'creds.json'), 'utf8');
    const creds = JSON.parse(raw);
    return !!(creds && (creds.registered || creds.me));
  } catch { return false; }
}

/* ---------- Logger quieto (Baileys fala muito) ---------- */

let lastErrLog = 0;
const quietLogger = {
  level: 'silent',
  child() { return quietLogger; },
  trace() {}, debug() {}, info() {}, warn() {},
  error(obj, msg) {
    const now = Date.now();
    if (now - lastErrLog < 10000) return;
    lastErrLog = now;
    const text = typeof obj === 'string' ? obj : (msg || (obj && (obj.msg || (obj.err && obj.err.message))) || 'erro');
    console.error('WhatsApp QR (Baileys):', String(text).slice(0, 200));
  },
};

/* ---------- Helpers ---------- */

function onlyDigits(v) { return String(v || '').replace(/\D/g, ''); }

function phoneFromJid(jid) {
  if (!jid || typeof jid !== 'string') return '';
  const [user, server] = jid.split('@');
  if (server !== 's.whatsapp.net' && server !== 'c.us') return '';
  return onlyDigits(user.split(':')[0]);
}

function formatBr(digits) {
  const d = onlyDigits(digits);
  const m = /^55(\d{2})(\d{4,5})(\d{4})$/.exec(d);
  return m ? `+55 ${m[1]} ${m[2]}-${m[3]}` : (d ? `+${d}` : null);
}

function unwrap(message) {
  let m = message;
  for (let i = 0; i < 5 && m; i++) {
    const inner = (m.ephemeralMessage && m.ephemeralMessage.message)
      || (m.viewOnceMessage && m.viewOnceMessage.message)
      || (m.viewOnceMessageV2 && m.viewOnceMessageV2.message)
      || (m.viewOnceMessageV2Extension && m.viewOnceMessageV2Extension.message)
      || (m.documentWithCaptionMessage && m.documentWithCaptionMessage.message)
      || null;
    if (!inner) break;
    m = inner;
  }
  return m;
}

// Texto da mensagem para o CRM. null = não vira mensagem (reação, protocolo, etc.).
function textOfBaileys(message) {
  const m = unwrap(message);
  if (!m) return null;
  if (m.conversation) return { type: 'text', text: m.conversation };
  if (m.extendedTextMessage) return { type: 'text', text: m.extendedTextMessage.text || '' };
  if (m.imageMessage) return { type: 'image', text: m.imageMessage.caption || '📷 Imagem' };
  if (m.videoMessage) return { type: 'video', text: m.videoMessage.caption || '🎥 Vídeo' };
  if (m.audioMessage) return { type: 'audio', text: '🎤 Áudio' };
  if (m.documentMessage) return { type: 'document', text: `📄 ${m.documentMessage.fileName || 'Documento'}` };
  if (m.stickerMessage) return { type: 'sticker', text: 'Figurinha' };
  if (m.locationMessage || m.liveLocationMessage) return { type: 'location', text: '📍 Localização' };
  if (m.contactMessage || m.contactsArrayMessage) return { type: 'contacts', text: '👤 Contato' };
  if (m.buttonsResponseMessage) return { type: 'button', text: m.buttonsResponseMessage.selectedDisplayText || '[resposta]' };
  if (m.listResponseMessage) return { type: 'interactive', text: m.listResponseMessage.title || '[resposta]' };
  if (m.templateButtonReplyMessage) return { type: 'button', text: m.templateButtonReplyMessage.selectedDisplayText || '[resposta]' };
  if (m.pollCreationMessage || m.pollCreationMessageV3) return { type: 'poll', text: '📊 Enquete' };
  return null;
}

function publicStatus(s) {
  if (!s) return { status: 'idle', qr: null, pairingCode: null, phone: null, name: null, error: null };
  return {
    status: s.status,
    qr: s.status === 'qr' ? s.qrDataUrl : null,
    qrAt: s.status === 'qr' ? s.qrAt : null,
    pairingCode: s.status === 'qr' || s.status === 'pairing' ? s.pairingCode : null,
    phone: s.phone ? formatBr(s.phone) : null,
    name: s.name || null,
    error: s.error || null,
    updatedAt: s.updatedAt,
  };
}

function touch(s, patch) {
  Object.assign(s, patch, { updatedAt: nowIso() });
}

/* ---------- Configuração do cliente (modo QR) ---------- */

async function markConnected(clientId, phone) {
  const saved = (await crmStore.getSettings(clientId)) || {};
  const prev = saved.whatsapp || {};
  if (prev.phoneNumberId) await crmStore.setPhoneNumber(clientId, null); // um modo por vez
  saved.whatsapp = {
    mode: 'qr', phoneNumberId: null, wabaId: null,
    displayPhone: formatBr(phone), connectedAt: nowIso(), updatedAt: nowIso(),
  };
  await crmStore.saveSettings(clientId, saved);
}

async function markDisconnected(clientId, reason) {
  const saved = (await crmStore.getSettings(clientId)) || {};
  if (!saved.whatsapp || saved.whatsapp.mode !== 'qr') return;
  saved.whatsapp = reason === 'logout'
    ? null
    : { ...saved.whatsapp, disconnected: true, disconnectEvent: reason, updatedAt: nowIso() };
  await crmStore.saveSettings(clientId, saved);
}

async function isQrMode(clientId) {
  const saved = (await crmStore.getSettings(clientId)) || {};
  return !!(saved.whatsapp && saved.whatsapp.mode === 'qr');
}

/* ---------- Sessão ---------- */

function newSession(clientId) {
  return {
    clientId, sock: null, status: 'connecting', qrDataUrl: null, qrAt: null, pairingCode: null,
    pairingPhone: null, phone: null, name: null, error: null, updatedAt: nowIso(),
    stopping: false, retries: 0, replaced: 0, reconnectTimer: null, waiters: [],
    sent: new Map(), pendingIds: new Set(), sendTimes: [], lastSendAt: 0, sendChain: Promise.resolve(),
  };
}

function notify(s) {
  const list = s.waiters.splice(0);
  list.forEach((fn) => fn());
}

function waitForChange(s, ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    s.waiters.push(() => { clearTimeout(t); resolve(); });
  });
}

async function openSocket(s) {
  const B = await baileysLoader();
  const makeWASocket = B.makeWASocket || B.default;
  const dir = authDir(s.clientId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const { state, saveCreds } = await B.useMultiFileAuthState(dir);
  const keys = B.makeCacheableSignalKeyStore ? B.makeCacheableSignalKeyStore(state.keys, quietLogger) : state.keys;
  const sock = makeWASocket({
    auth: { creds: state.creds, keys },
    logger: quietLogger,
    browser: B.Browsers ? B.Browsers.windows('Chrome') : ['Windows', 'Chrome', '10.0'],
    printQRInTerminal: false,
    markOnlineOnConnect: false,
    syncFullHistory: false,
    shouldSyncHistoryMessage: () => false,
    generateHighQualityLinkPreview: false,
    getMessage: async (key) => (key && s.sent.get(key.id)) || undefined,
  });
  s.sock = sock;
  s.saveCreds = saveCreds;
  s.registered = !!(state.creds && state.creds.registered);

  sock.ev.on('creds.update', () => { Promise.resolve(saveCreds()).catch((e) => console.error('WhatsApp QR: não salvei a sessão:', e && e.message)); });
  sock.ev.on('connection.update', (u) => { onConnectionUpdate(s, sock, u, B).catch((e) => console.error('WhatsApp QR: conexão:', e && e.message)); });
  sock.ev.on('messages.upsert', (ev) => { onMessages(s, ev, B).catch((e) => console.error('WhatsApp QR: mensagem não guardada:', e && e.message)); });
  return sock;
}

async function onConnectionUpdate(s, sock, u, B) {
  if (s.sock !== sock) return; // socket antigo
  if (u.qr) {
    const dataUrl = await qrLib().toDataURL(u.qr, { margin: 1, width: 320 });
    touch(s, { status: 'qr', qrDataUrl: dataUrl, qrAt: nowIso(), error: null });
    if (s.pairingPhone && !s.pairingCode && !s.registered) {
      try {
        const code = await sock.requestPairingCode(s.pairingPhone);
        touch(s, { pairingCode: String(code).replace(/^(.{4})(.{4})$/, '$1-$2') });
      } catch (err) {
        touch(s, { error: 'O WhatsApp não gerou o código de pareamento. Tente o QR code.' });
        console.warn('WhatsApp QR: código de pareamento falhou:', err && err.message);
      }
    }
    notify(s);
  }
  if (u.connection === 'open') {
    const me = sock.user || {};
    const phone = phoneFromJid(me.id) || onlyDigits(String(me.id || '').split(':')[0].split('@')[0]);
    touch(s, { status: 'connected', phone, name: me.name || me.verifiedName || null, qrDataUrl: null, pairingCode: null, error: null, retries: 0, replaced: 0 });
    s.registered = true;
    await markConnected(s.clientId, phone);
    console.log(`WhatsApp QR: cliente ${s.clientId} conectado.`);
    notify(s);
  }
  if (u.connection === 'close') {
    const err = u.lastDisconnect && u.lastDisconnect.error;
    const code = err && err.output && err.output.statusCode;
    const R = B.DisconnectReason || {};
    s.sock = null;
    if (s.stopping) { notify(s); return; }
    if (code === R.loggedOut || code === 401) {
      wipeAuth(s.clientId);
      touch(s, { status: 'logged_out', error: 'O WhatsApp foi desconectado no celular. Conecte de novo pelo QR code.', qrDataUrl: null, pairingCode: null });
      sessions.delete(s.clientId);
      await markDisconnected(s.clientId, 'qr_logged_out');
      console.log(`WhatsApp QR: cliente ${s.clientId} saiu (desconectado no celular).`);
      notify(s);
      return;
    }
    if (code === R.restartRequired || code === 515) {
      // Normal logo depois de escanear: o WhatsApp pede para reabrir a conexão.
      touch(s, { status: 'connecting' });
      return scheduleReconnect(s, 0);
    }
    if (!s.registered && !hasSavedLogin(s.clientId)) {
      // QR expirou sem ninguém escanear: para e espera o "Gerar novo QR".
      touch(s, { status: 'expired', qrDataUrl: null, pairingCode: null, error: 'O QR code expirou. Toque em "Gerar novo QR code".' });
      sessions.delete(s.clientId);
      notify(s);
      return;
    }
    if (code === R.connectionReplaced || code === 440) {
      s.replaced += 1;
      if (s.replaced > MAX_REPLACED_RETRIES) {
        touch(s, { status: 'error', error: 'Esta sessão foi aberta em outro lugar. Toque em "Reconectar".' });
        notify(s);
        return;
      }
      touch(s, { status: 'connecting' });
      return scheduleReconnect(s, 20000);
    }
    s.retries += 1;
    const wait = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** Math.min(s.retries - 1, 6));
    touch(s, { status: 'connecting', error: null });
    scheduleReconnect(s, wait);
  }
}

function scheduleReconnect(s, ms) {
  clearTimeout(s.reconnectTimer);
  s.reconnectTimer = setTimeout(() => {
    if (s.stopping || sessions.get(s.clientId) !== s) return;
    openSocket(s).catch((err) => {
      console.error('WhatsApp QR: reconexão falhou:', err && err.message);
      touch(s, { status: 'error', error: 'Não consegui reconectar. Toque em "Reconectar".' });
    });
  }, ms);
  if (s.reconnectTimer.unref) s.reconnectTimer.unref();
}

async function onMessages(s, ev, B) {
  if (!ev || ev.type !== 'notify') return; // 'append' = histórico/sincronização: ignora
  if (!(await isQrMode(s.clientId))) return;
  const wa = require('./whatsappService');
  for (const m of ev.messages || []) {
    const key = (m && m.key) || {};
    const jid = key.remoteJid || '';
    if (!m.message || !jid) continue;
    if ((B.isJidGroup && B.isJidGroup(jid)) || jid.endsWith('@g.us')) continue;
    if ((B.isJidBroadcast && B.isJidBroadcast(jid)) || jid.endsWith('@broadcast')) continue;
    if (jid.endsWith('@newsletter')) continue;
    if (key.fromMe && s.pendingIds.has(key.id)) continue; // enviada pelo SID, já gravada
    const content = textOfBaileys(m.message);
    if (!content) continue;
    let phone = phoneFromJid(jid) || phoneFromJid(key.remoteJidAlt) || phoneFromJid(key.senderPn);
    let userId = null;
    if (!phone && jid.endsWith('@lid')) {
      try {
        const map = s.sock && s.sock.signalRepository && s.sock.signalRepository.lidMapping;
        const pn = map && map.getPNForLID ? await map.getPNForLID(jid) : null;
        phone = phoneFromJid(pn);
      } catch { /* sem mapeamento */ }
      if (!phone) userId = `lid:${onlyDigits(jid.split('@')[0])}`;
    }
    if (!phone && !userId) continue;
    if (phone && s.phone && phone === s.phone) continue; // conversa consigo mesmo
    const ts = Number(m.messageTimestamp && (m.messageTimestamp.low != null ? m.messageTimestamp.low : m.messageTimestamp));
    const at = Number.isFinite(ts) && ts > 0 ? new Date(ts * 1000).toISOString() : nowIso();
    const out = !!key.fromMe;
    await wa.receiveInbound(s.clientId, {
      from: phone || null,
      userId,
      profileName: out ? null : (m.pushName || null),
      text: content.text,
      type: content.type,
      waId: key.id ? `qr:${key.id}` : null,
      at,
      channel: 'qr',
      ...(out ? { direction: 'out', touchWindow: false, createDeal: false, countUnread: false, status: 'sent', by: { role: 'system', name: 'App do WhatsApp' } } : {}),
    });
  }
}

/* ---------- API do módulo ---------- */

function getStatus(clientId) {
  return publicStatus(sessions.get(safeId(clientId)));
}

async function start(clientId, opts = {}) {
  const id = safeId(clientId);
  let s = sessions.get(id);
  if (s && s.status === 'connected') return publicStatus(s);
  const pairingPhone = opts.phone ? onlyDigits(opts.phone) : null;
  if (pairingPhone && (pairingPhone.length < 10 || pairingPhone.length > 15)) throw new CrmError(400, 'Digite o número com DDI e DDD, por exemplo 55 11 96433-1403.');
  if (!opts.restore) {
    const saved = (await crmStore.getSettings(id)) || {};
    const wa = saved.whatsapp;
    if (wa && wa.phoneNumberId && !wa.disconnected && !opts.replace) {
      throw new CrmError(409, 'Este cliente já está conectado pela API oficial. Desconecte antes ou confirme a troca para QR code.');
    }
  }
  if (s && (opts.fresh || (pairingPhone && s.pairingPhone !== pairingPhone))) {
    await stop(id, { keepAuth: hasSavedLogin(id) });
    s = null;
  }
  if (!s) {
    s = newSession(id);
    s.pairingPhone = pairingPhone;
    sessions.set(id, s);
    try { await openSocket(s); } catch (err) {
      sessions.delete(id);
      console.error('WhatsApp QR: não abri a sessão:', err && err.message);
      throw new CrmError(502, 'Não consegui abrir a conexão com o WhatsApp agora. Tente de novo em instantes.');
    }
  }
  if (opts.restore) return publicStatus(s);
  const until = Date.now() + (opts.waitMs != null ? opts.waitMs : QR_WAIT_MS);
  while (Date.now() < until) {
    const ready = s.status === 'connected' || s.status === 'expired' || s.status === 'error' || s.status === 'logged_out'
      || (s.status === 'qr' && (!pairingPhone || s.pairingCode || s.error));
    if (ready) break;
    await waitForChange(s, Math.max(50, until - Date.now()));
  }
  return publicStatus(s);
}

async function stop(clientId, { keepAuth = true } = {}) {
  const id = safeId(clientId);
  const s = sessions.get(id);
  if (!s) return;
  s.stopping = true;
  clearTimeout(s.reconnectTimer);
  sessions.delete(id);
  try { if (s.sock) s.sock.end(undefined); } catch { /* já fechado */ }
  s.sock = null;
  if (!keepAuth) wipeAuth(id);
  notify(s);
}

async function logout(clientId) {
  const id = safeId(clientId);
  const s = sessions.get(id);
  if (s && s.sock && s.status === 'connected') {
    s.stopping = true;
    try { await s.sock.logout(); } catch (err) { console.warn('WhatsApp QR: logout no WhatsApp falhou:', err && err.message); }
  }
  await stop(id, { keepAuth: false });
  await markDisconnected(id, 'logout');
  return publicStatus(null);
}

function checkRate(s, now) {
  s.sendTimes = s.sendTimes.filter((t) => now - t < 60 * 60 * 1000);
  const lastMinute = s.sendTimes.filter((t) => now - t < 60 * 1000).length;
  if (lastMinute >= LIMITS.perMinute) throw new CrmError(429, 'Muitas mensagens em pouco tempo. Para proteger o número, espere um minuto.');
  if (s.sendTimes.length >= LIMITS.perHour) throw new CrmError(429, 'Limite de mensagens por hora atingido no WhatsApp por QR code. Espere um pouco para proteger o número.');
}

// Envia um texto pela sessão QR. Fila por cliente com intervalo mínimo e "digitando…".
async function sendText(clientId, to, text) {
  const id = safeId(clientId);
  const s = sessions.get(id);
  if (!s || !s.sock || s.status !== 'connected') {
    throw new CrmError(503, 'O WhatsApp por QR code está reconectando ou desconectado. Tente de novo em instantes ou conecte em "⚙ WhatsApp".');
  }
  let jid;
  if (/^lid:\d{5,}$/.test(String(to))) jid = `${String(to).slice(4)}@lid`;
  else {
    const digits = onlyDigits(to);
    if (digits.length < 10 || digits.length > 15) throw new CrmError(400, 'Telefone do contato inválido.');
    jid = `${digits}@s.whatsapp.net`;
  }
  checkRate(s, Date.now());
  s.sendTimes.push(Date.now()); // reserva a vaga já (evita rajada de requisições simultâneas)
  const run = async () => {
    const wait = s.lastSendAt + LIMITS.minGapMs - Date.now();
    if (wait > 0) await delay(wait);
    const sock = s.sock;
    if (!sock || s.status !== 'connected') throw new CrmError(503, 'O WhatsApp por QR code caiu no meio do envio. Tente de novo.');
    try { await sock.sendPresenceUpdate('composing', jid); } catch { /* opcional */ }
    await delay(Math.min(2500, 400 + String(text).length * 25));
    try { await sock.sendPresenceUpdate('paused', jid); } catch { /* opcional */ }
    const B = await baileysLoader();
    const messageId = B.generateMessageIDV2 ? B.generateMessageIDV2(sock.user && sock.user.id) : undefined;
    if (messageId) s.pendingIds.add(messageId);
    let sent;
    try {
      sent = await sock.sendMessage(jid, { text: String(text) }, messageId ? { messageId } : undefined);
    } catch (err) {
      if (messageId) s.pendingIds.delete(messageId);
      console.warn('WhatsApp QR: envio falhou:', err && err.message);
      throw new CrmError(502, 'O WhatsApp não aceitou o envio agora. Tente de novo.');
    } finally {
      s.lastSendAt = Date.now();
    }
    const waId = (sent && sent.key && sent.key.id) || messageId || null;
    if (waId) {
      s.pendingIds.add(waId);
      s.sent.set(waId, sent && sent.message ? sent.message : { conversation: String(text) });
      if (s.sent.size > 500) s.sent.delete(s.sent.keys().next().value);
      if (s.pendingIds.size > 500) s.pendingIds.delete(s.pendingIds.values().next().value);
    }
    return { waId: waId ? `qr:${waId}` : null };
  };
  const p = s.sendChain.then(run, run);
  s.sendChain = p.catch(() => {});
  return p;
}

// Na subida do servidor: reabre as sessões salvas de quem está no modo QR.
async function restoreAll() {
  let entries = [];
  try { entries = fs.readdirSync(authBase(), { withFileTypes: true }); } catch { return []; }
  const restored = [];
  for (const e of entries) {
    if (!e.isDirectory() || !e.name.startsWith('c_')) continue;
    const clientId = e.name.slice(2);
    try {
      safeId(clientId);
      if (!hasSavedLogin(clientId)) continue;
      const saved = (await crmStore.getSettings(clientId)) || {};
      const wa = saved.whatsapp;
      if (!wa || wa.mode !== 'qr' || wa.disconnected) continue;
      await start(clientId, { restore: true });
      restored.push(clientId);
    } catch (err) {
      console.error(`WhatsApp QR: não reabri a sessão de ${clientId}:`, err && err.message);
    }
  }
  if (restored.length) console.log(`WhatsApp QR: ${restored.length} sessão(ões) reaberta(s).`);
  return restored;
}

module.exports = {
  start, stop, logout, getStatus, sendText, restoreAll, persistConnected: markConnected, LIMITS,
  // Para os testes.
  _textOfBaileys: textOfBaileys,
  _phoneFromJid: phoneFromJid,
  _setBaileysLoader(fn) { baileysLoader = fn; },
  _setQrLib(fn) { qrLib = fn; },
  _setAuthBase(dir) { authBaseOverride = dir; },
  _setDelay(fn) { delay = fn; },
  _sessions: sessions,
  _reset() { for (const id of [...sessions.keys()]) { const s = sessions.get(id); s.stopping = true; clearTimeout(s.reconnectTimer); } sessions.clear(); },
};
