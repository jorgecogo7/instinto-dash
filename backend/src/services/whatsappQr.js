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
 *   por hora, navegador de desktop comum (Windows/Chrome, não o perfil
 *   Desktop que pede arquivo gigante), sem histórico completo e sem ficar
 *   "online" o tempo todo (o celular continua recebendo notificação).
 * - Ao escanear o QR, o WhatsApp manda o histórico recente
 *   (messaging-history.set). Importamos só conversas individuais, com teto
 *   de idade, de conversas e de mensagens, sem baixar mídia e sem abrir
 *   negócio nem somar não lidas. O arquivo completo (syncFullHistory /
 *   HistorySync FULL) continua desligado. Quem já estava pareado antes
 *   desta versão precisa desconectar e escanear de novo: o servidor só
 *   manda esse pacote na hora do pareamento.
 */

const { CrmError, nowIso } = crm;

const LIMITS = {
  minGapMs: 2500, // intervalo mínimo entre dois envios do mesmo cliente
  perMinute: 12,
  perHour: 120,
};

// Teto do histórico recente (Baileys 7: syncFullHistory pede o arquivo
// inteiro na hora do pareamento; aqui ele fica false). Os números abaixo
// limitam o que entra no CRM mesmo que o celular mande um pacote grande.
// Não baixamos mídia: só texto, legenda ou um marcador leve.
const HISTORY_SYNC = {
  INITIAL_BOOTSTRAP: 0,
  INITIAL_STATUS_V3: 1,
  FULL: 2,
  RECENT: 3,
  PUSH_NAME: 4,
  NON_BLOCKING_DATA: 5,
  ON_DEMAND: 6,
};
const historyLimits = {
  maxAgeMs: 30 * 24 * 60 * 60 * 1000,
  maxChats: 80,
  maxPerChat: 40,
  maxMessages: 1200,
  maxChunkBytes: 4 * 1024 * 1024,
  maxScan: 20000,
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
  if (m.audioMessage) return { type: 'audio', text: m.audioMessage.ptt ? '🎤 Áudio' : '🎵 Áudio' };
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

function bufB64(v) {
  if (!v) return null;
  if (Buffer.isBuffer(v)) return v.toString('base64');
  if (v instanceof Uint8Array) return Buffer.from(v).toString('base64');
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return Buffer.from(v).toString('base64');
  if (v.data) {
    try { return Buffer.from(v.data).toString('base64'); } catch { return null; }
  }
  return null;
}

function fromB64(v) {
  if (!v) return undefined;
  if (Buffer.isBuffer(v)) return v;
  try { return Buffer.from(String(v), 'base64'); } catch { return undefined; }
}

// Guarda só o necessário para baixar o áudio depois. A chave não vai para a tela.
function mediaOfBaileys(message, key) {
  const m = unwrap(message);
  const audio = m && m.audioMessage;
  if (!audio) return null;
  return {
    kind: 'audio',
    ptt: !!audio.ptt,
    seconds: asNumber(audio.seconds) || 0,
    mime: audio.mimetype || 'audio/ogg; codecs=opus',
    available: false,
    ref: {
      source: 'qr',
      key: key ? { id: key.id || null, remoteJid: key.remoteJid || null, fromMe: !!key.fromMe, participant: key.participant || null } : null,
      url: audio.url || null,
      directPath: audio.directPath || null,
      mediaKey: bufB64(audio.mediaKey),
      fileEncSha256: bufB64(audio.fileEncSha256),
      fileSha256: bufB64(audio.fileSha256),
      mediaKeyTimestamp: audio.mediaKeyTimestamp != null ? asNumber(audio.mediaKeyTimestamp) : null,
      mimetype: audio.mimetype || null,
      fileLength: audio.fileLength != null ? asNumber(audio.fileLength) : null,
    },
  };
}

function waMessageFromMedia(media) {
  const ref = media && media.ref;
  if (!ref || ref.source !== 'qr' || !ref.mediaKey) return null;
  return {
    key: ref.key || {},
    message: {
      audioMessage: {
        url: ref.url || undefined,
        directPath: ref.directPath || undefined,
        mediaKey: fromB64(ref.mediaKey),
        fileEncSha256: fromB64(ref.fileEncSha256),
        fileSha256: fromB64(ref.fileSha256),
        mediaKeyTimestamp: ref.mediaKeyTimestamp || undefined,
        mimetype: ref.mimetype || media.mime || 'audio/ogg; codecs=opus',
        ptt: !!media.ptt,
        seconds: media.seconds || 0,
        fileLength: ref.fileLength || undefined,
      },
    },
  };
}

function asNumber(raw) {
  if (raw == null || raw === '') return 0;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : 0;
  if (typeof raw === 'bigint') {
    const n = Number(raw);
    return Number.isFinite(n) ? n : 0;
  }
  if (typeof raw === 'object') {
    if (typeof raw.toNumber === 'function') {
      try {
        const n = raw.toNumber();
        if (Number.isFinite(n)) return n;
      } catch { /* Long grande demais para o teto de chunk */ }
    }
    if (raw.low != null || raw.high != null) {
      const low = Number(raw.low) >>> 0;
      const high = Number(raw.high) || 0;
      return high * 4294967296 + low;
    }
  }
  const n = Number(raw);
  return Number.isFinite(n) ? n : 0;
}

function epochSec(raw) {
  const n = asNumber(raw);
  return n > 0 ? n : 0;
}

// Aceita o pacote recente que o WhatsApp manda ao parear. Recusa o arquivo
// completo, o histórico de status e um chunk grande demais para a memória.
function shouldSyncHistoryMessage(msg) {
  if (!msg || msg.syncType == null || msg.syncType === '') return false;
  const type = asNumber(msg.syncType);
  if (type === HISTORY_SYNC.FULL || type === HISTORY_SYNC.INITIAL_STATUS_V3) return false;
  const len = msg.fileLength == null || msg.fileLength === '' ? 0 : asNumber(msg.fileLength);
  if (len > historyLimits.maxChunkBytes) return false;
  return type === HISTORY_SYNC.INITIAL_BOOTSTRAP
    || type === HISTORY_SYNC.RECENT
    || type === HISTORY_SYNC.PUSH_NAME
    || type === HISTORY_SYNC.NON_BLOCKING_DATA
    || type === HISTORY_SYNC.ON_DEMAND;
}

function skippedJid(jid, B) {
  if (!jid || typeof jid !== 'string') return true;
  if ((B && B.isJidGroup && B.isJidGroup(jid)) || jid.endsWith('@g.us')) return true;
  if ((B && B.isJidBroadcast && B.isJidBroadcast(jid)) || jid.endsWith('@broadcast')) return true;
  if ((B && B.isJidNewsletter && B.isJidNewsletter(jid)) || jid.endsWith('@newsletter')) return true;
  return false;
}

function phoneOf(value) {
  if (value == null || value === '') return '';
  const s = String(value);
  if (s.includes('@')) return phoneFromJid(s);
  const digits = onlyDigits(s);
  return digits.length >= 8 ? digits : '';
}

function statusOfWa(m, out) {
  const raw = m && m.status;
  if (raw == null || raw === '') return out ? 'sent' : 'received';
  if (typeof raw === 'string') {
    const s = raw.toLowerCase();
    if (s === 'played' || s === 'read') return 'read';
    if (s === 'delivered' || s === 'delivery_ack') return 'delivered';
    if (s === 'server_ack' || s === 'pending' || s === 'sent') return 'sent';
    if (s === 'error' || s === 'failed') return 'failed';
  }
  const n = asNumber(raw);
  if (n === 5 || n === 4) return 'read';
  if (n === 3) return 'delivered';
  if (n === 2 || n === 1) return 'sent';
  if (n === 0) return 'failed';
  return out ? 'sent' : 'received';
}

function ensureHistory(s) {
  if (!s.historyCounts) s.historyCounts = new Map();
  if (s.historyTotal == null) s.historyTotal = 0;
  if (!s.historyNames) s.historyNames = new Map();
  if (!s.historyLids) s.historyLids = new Map();
  return s;
}

function resetHistoryBudget(s) {
  s.historyCounts = new Map();
  s.historyTotal = 0;
}

function rememberHistoryIdentities(s, payload) {
  ensureHistory(s);
  const names = s.historyNames;
  const lids = s.historyLids;
  const putName = (id, name) => {
    if (!id || !name || names.has(id) || names.size >= 4000) return;
    names.set(String(id), String(name).slice(0, 120));
  };
  const putLid = (lid, pn) => {
    if (!lid || !pn || lids.has(lid) || lids.size >= 4000) return;
    lids.set(String(lid), pn);
  };
  for (const c of (payload && payload.contacts) || []) {
    if (!c) continue;
    const id = c.id || c.jid;
    putName(id, c.name || c.notify || c.verifiedName);
    const pn = c.phoneNumber || c.pnJid;
    if (id && pn) putLid(id, pn);
    if (c.lid && pn) putLid(c.lid, pn);
  }
  for (const chat of (payload && payload.chats) || []) {
    if (!chat) continue;
    putName(chat.id, chat.name || chat.displayName);
    if (chat.id && (chat.pnJid || chat.phoneNumber)) putLid(chat.id, chat.pnJid || chat.phoneNumber);
    if (chat.lidJid && chat.pnJid) putLid(chat.lidJid, chat.pnJid);
  }
  for (const row of (payload && payload.lidPnMappings) || []) {
    if (row) putLid(row.lid, row.pn);
  }
}

function historyProfileName(s, jid, m, out) {
  const saved = s.historyNames && s.historyNames.get(jid);
  if (saved) return saved;
  if (!out && m && m.pushName) return m.pushName;
  return null;
}

function enqueueCrm(s, fn) {
  const run = (s.crmChain || Promise.resolve()).then(fn, fn);
  s.crmChain = run.then(() => {}, () => {});
  return run;
}

function eligibleHistoryMessage(s, m, B, nowMs, seen) {
  if (!m || !m.message) return null;
  const key = m.key || {};
  const jid = String(key.remoteJid || '');
  if (!jid || skippedJid(jid, B)) return null;
  const id = key.id ? String(key.id) : '';
  if (id && seen.has(id)) return null;
  if (!textOfBaileys(m.message)) return null;
  const sec = epochSec(m.messageTimestamp);
  if (!sec || sec * 1000 < nowMs - historyLimits.maxAgeMs) return null;
  const phone = phoneOf(jid) || phoneOf(key.remoteJidAlt) || phoneOf(key.senderPn)
    || (s.historyLids && phoneOf(s.historyLids.get(jid)));
  if (phone && s.phone && phone === s.phone) return null;
  if (id) seen.add(id);
  return { m, jid, sec };
}

// Fica com as mensagens mais novas que ainda cabem no teto. A ordem em que
// o Baileys entrega o pacote não importa: o corte é pelo messageTimestamp.
function pickHistoryBatch(s, messages, B, nowMs) {
  ensureHistory(s);
  const list = Array.isArray(messages) ? messages : [];
  const scanCap = Math.min(list.length, historyLimits.maxScan);
  const seen = new Set();
  const newest = new Map();
  const rows = [];
  for (let i = 0; i < scanCap; i++) {
    const row = eligibleHistoryMessage(s, list[i], B, nowMs, seen);
    if (!row) continue;
    rows.push(row);
    if (row.sec > (newest.get(row.jid) || 0)) newest.set(row.jid, row.sec);
  }
  const ranked = [...newest.keys()].sort((a, b) => newest.get(b) - newest.get(a));
  const allowed = new Set();
  let fresh = 0;
  const freshRoom = Math.max(0, historyLimits.maxChats - s.historyCounts.size);
  for (const jid of ranked) {
    if (s.historyCounts.has(jid)) allowed.add(jid);
    else if (fresh < freshRoom) { allowed.add(jid); fresh += 1; }
  }
  const perJid = new Map();
  const roomOf = (jid) => Math.max(0, historyLimits.maxPerChat - (s.historyCounts.get(jid) || 0));
  for (const row of rows) {
    if (!allowed.has(row.jid)) continue;
    const room = roomOf(row.jid);
    if (room <= 0) continue;
    let bucket = perJid.get(row.jid);
    if (!bucket) { bucket = []; perJid.set(row.jid, bucket); }
    if (bucket.length < room) bucket.push(row);
    else {
      let oldestI = 0;
      for (let k = 1; k < bucket.length; k++) if (bucket[k].sec < bucket[oldestI].sec) oldestI = k;
      if (row.sec > bucket[oldestI].sec) bucket[oldestI] = row;
    }
  }
  let flat = [];
  for (const bucket of perJid.values()) flat.push(...bucket);
  flat.sort((a, b) => b.sec - a.sec);
  const roomTotal = Math.max(0, historyLimits.maxMessages - s.historyTotal);
  flat = flat.slice(0, roomTotal);
  flat.sort((a, b) => a.sec - b.sec);
  return flat;
}

async function resolveQrPeer(s, key) {
  const jid = key.remoteJid || '';
  let phone = phoneOf(jid) || phoneOf(key.remoteJidAlt) || phoneOf(key.senderPn);
  if (!phone && s.historyLids && s.historyLids.has(jid)) phone = phoneOf(s.historyLids.get(jid));
  let userId = null;
  if (!phone && jid.endsWith('@lid')) {
    try {
      const map = s.sock && s.sock.signalRepository && s.sock.signalRepository.lidMapping;
      const pn = map && map.getPNForLID ? await map.getPNForLID(jid) : null;
      phone = phoneOf(pn);
    } catch { /* sem mapeamento */ }
    if (!phone) userId = `lid:${onlyDigits(jid.split('@')[0])}`;
  }
  return { phone, userId };
}

// history: true grava o que já estava no celular. Não abre negócio, não soma
// não lida e não trata a data como "agora". A mídia não é baixada.
async function storeQrMessage(s, m, B, opts) {
  const history = !!(opts && opts.history);
  const key = (m && m.key) || {};
  const jid = key.remoteJid || '';
  if (!m || !m.message || !jid) return 'skip';
  if (skippedJid(jid, B)) return 'skip';
  if (key.fromMe && s.pendingIds.has(key.id)) return 'skip';
  const content = textOfBaileys(m.message);
  if (!content) return 'skip';
  const peer = await resolveQrPeer(s, key);
  if (!peer.phone && !peer.userId) return 'skip';
  if (peer.phone && s.phone && peer.phone === s.phone) return 'skip';
  const sec = epochSec(m.messageTimestamp);
  if (history && (!sec || sec * 1000 < Date.now() - historyLimits.maxAgeMs)) return 'skip';
  const out = !!key.fromMe;
  const at = sec ? new Date(sec * 1000).toISOString() : (history ? null : nowIso());
  const wa = require('./whatsappService');
  const r = await wa.receiveInbound(s.clientId, {
    from: peer.phone || null,
    userId: peer.userId,
    profileName: history ? historyProfileName(s, jid, m, out) : (out ? null : (m.pushName || null)),
    text: content.text,
    type: content.type,
    media: mediaOfBaileys(m.message, key),
    waId: key.id ? `qr:${key.id}` : null,
    at,
    channel: 'qr',
    ...(history ? {
      history: true,
      direction: out ? 'out' : 'in',
      touchWindow: !out,
      createDeal: false,
      countUnread: false,
      status: statusOfWa(m, out),
      ...(out ? { by: { role: 'system', name: 'App do WhatsApp' } } : {}),
    } : (out ? { direction: 'out', touchWindow: false, createDeal: false, countUnread: false, status: 'sent', by: { role: 'system', name: 'App do WhatsApp' } } : {})),
  });
  if (r && r.duplicate) return 'duplicate';
  if (!r || !r.message) return 'skip';
  if (!history && r.message.type === 'audio' && r.message.media) {
    const waSvc = require('./whatsappService');
    waSvc.ensureMessageMedia(s.clientId, r.message.id).catch((err) => {
      console.warn('WhatsApp QR: áudio não baixado:', err && err.message);
    });
  }
  return 'stored';
}

async function importHistoryPayload(s, payload, B) {
  if (s.stopping || s.status === 'logged_out' || s.status === 'expired') return 0;
  const live = s.status === 'connected' || s.status === 'connecting';
  if (!live && !(await isQrMode(s.clientId))) return 0;
  const type = payload && payload.syncType != null && payload.syncType !== '' ? asNumber(payload.syncType) : null;
  if (type === HISTORY_SYNC.FULL || type === HISTORY_SYNC.INITIAL_STATUS_V3) return 0;
  rememberHistoryIdentities(s, payload);
  const picked = pickHistoryBatch(s, payload && payload.messages, B, Date.now());
  let stored = 0;
  for (const row of picked) {
    const result = await storeQrMessage(s, row.m, B, { history: true });
    if (result !== 'stored') continue;
    s.historyCounts.set(row.jid, (s.historyCounts.get(row.jid) || 0) + 1);
    s.historyTotal += 1;
    stored += 1;
  }
  if (stored) console.log(`WhatsApp QR: ${stored} mensagem(ns) recente(s) importada(s) para ${s.clientId}.`);
  return stored;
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
    crmChain: Promise.resolve(), historyCounts: new Map(), historyTotal: 0, historyNames: new Map(), historyLids: new Map(),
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
    // false = não pede o arquivo completo (requireFullSync) no pareamento.
    // O histórico recente ainda chega se shouldSyncHistoryMessage aceitar.
    syncFullHistory: false,
    shouldSyncHistoryMessage,
    generateHighQualityLinkPreview: false,
    getMessage: async (key) => (key && s.sent.get(key.id)) || undefined,
  });
  s.sock = sock;
  s.saveCreds = saveCreds;
  s.registered = !!(state.creds && state.creds.registered);

  sock.ev.on('creds.update', () => { Promise.resolve(saveCreds()).catch((e) => console.error('WhatsApp QR: não salvei a sessão:', e && e.message)); });
  sock.ev.on('connection.update', (u) => { onConnectionUpdate(s, sock, u, B).catch((e) => console.error('WhatsApp QR: conexão:', e && e.message)); });
  sock.ev.on('messages.upsert', (ev) => { onMessages(s, ev, B).catch((e) => console.error('WhatsApp QR: mensagem não guardada:', e && e.message)); });
  sock.ev.on('messaging-history.set', (ev) => {
    if (s.sock !== sock) return;
    onHistory(s, ev, B).catch((e) => console.error('WhatsApp QR: histórico não guardado:', e && e.message));
  });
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
    // Primeira abertura deste ciclo: o teto recomeça. Se o 515 do pareamento
    // reconectar no meio da importação, não zera o que já entrou.
    enqueueCrm(s, async () => { if (!s.historyTotal) resetHistoryBudget(s); });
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
  // 'append' é histórico/eco de sincronização. O histórico entra só por
  // messaging-history.set, já com teto. Aqui ficam as mensagens ao vivo.
  if (!ev || ev.type !== 'notify') return;
  const list = ev.messages || [];
  if (!list.length) return;
  // Enfileira já, antes de qualquer await, para a gravação não correr em
  // paralelo com a importação do histórico (as duas mexem na mesma conversa).
  await enqueueCrm(s, async () => {
    if (!(await isQrMode(s.clientId))) return;
    for (const m of list) {
      try {
        await storeQrMessage(s, m, B, { history: false });
      } catch (err) {
        console.error('WhatsApp QR: mensagem não guardada:', err && err.message);
      }
    }
  });
}

async function onHistory(s, payload, B) {
  await enqueueCrm(s, () => importHistoryPayload(s, payload, B));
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

function jidOfTarget(to) {
  if (/^lid:\d{5,}$/.test(String(to))) return `${String(to).slice(4)}@lid`;
  const digits = onlyDigits(to);
  if (digits.length < 10 || digits.length > 15) throw new CrmError(400, 'Telefone do contato inválido.');
  return `${digits}@s.whatsapp.net`;
}

async function sendAudio(clientId, to, buffer, mime, { ptt = true } = {}) {
  const id = safeId(clientId);
  const s = sessions.get(id);
  if (!s || !s.sock || s.status !== 'connected') {
    throw new CrmError(503, 'O WhatsApp por QR code está reconectando ou desconectado. Tente de novo em instantes ou conecte em "⚙ WhatsApp".');
  }
  const jid = jidOfTarget(to);
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw new CrmError(400, 'Grave um áudio para enviar.');
  checkRate(s, Date.now());
  s.sendTimes.push(Date.now());
  const run = async () => {
    const wait = s.lastSendAt + LIMITS.minGapMs - Date.now();
    if (wait > 0) await delay(wait);
    const sock = s.sock;
    if (!sock || s.status !== 'connected') throw new CrmError(503, 'O WhatsApp por QR code caiu no meio do envio. Tente de novo.');
    try { await sock.sendPresenceUpdate('recording', jid); } catch { /* opcional */ }
    await delay(600);
    try { await sock.sendPresenceUpdate('paused', jid); } catch { /* opcional */ }
    const B = await baileysLoader();
    const messageId = B.generateMessageIDV2 ? B.generateMessageIDV2(sock.user && sock.user.id) : undefined;
    if (messageId) s.pendingIds.add(messageId);
    let sent;
    try {
      sent = await sock.sendMessage(jid, {
        audio: buffer,
        mimetype: mime || 'audio/ogg; codecs=opus',
        ptt: !!ptt,
      }, messageId ? { messageId } : undefined);
    } catch (err) {
      if (messageId) s.pendingIds.delete(messageId);
      console.warn('WhatsApp QR: envio de áudio falhou:', err && err.message);
      throw new CrmError(502, 'O WhatsApp não aceitou o áudio agora. Tente de novo.');
    } finally {
      s.lastSendAt = Date.now();
    }
    const waId = (sent && sent.key && sent.key.id) || messageId || null;
    if (waId) {
      s.pendingIds.add(waId);
      s.sent.set(waId, sent && sent.message ? sent.message : { audioMessage: { ptt: !!ptt } });
      if (s.sent.size > 500) s.sent.delete(s.sent.keys().next().value);
      if (s.pendingIds.size > 500) s.pendingIds.delete(s.pendingIds.values().next().value);
    }
    return { waId: waId ? `qr:${waId}` : null };
  };
  const p = s.sendChain.then(run, run);
  s.sendChain = p.catch(() => {});
  return p;
}

async function downloadAudio(clientId, media) {
  const id = safeId(clientId);
  const s = sessions.get(id);
  if (!s || !s.sock || s.status !== 'connected') return null;
  const waMsg = waMessageFromMedia(media);
  if (!waMsg) return null;
  const sock = s.sock;
  try {
    if (typeof sock.downloadMediaMessage === 'function') {
      const buf = await sock.downloadMediaMessage(waMsg, 'buffer', {});
      return Buffer.isBuffer(buf) ? buf : (buf ? Buffer.from(buf) : null);
    }
    const B = await baileysLoader();
    if (typeof B.downloadMediaMessage === 'function') {
      const buf = await B.downloadMediaMessage(waMsg, 'buffer', {}, {
        logger: quietLogger,
        reuploadRequest: sock.updateMediaMessage ? sock.updateMediaMessage.bind(sock) : undefined,
      });
      return Buffer.isBuffer(buf) ? buf : (buf ? Buffer.from(buf) : null);
    }
  } catch (err) {
    console.warn('WhatsApp QR: download de áudio falhou:', err && err.message);
  }
  return null;
}

async function profilePictureUrl(clientId, target) {
  const id = safeId(clientId);
  const s = sessions.get(id);
  if (!s || !s.sock || s.status !== 'connected') return null;
  let jid;
  try { jid = jidOfTarget(target); } catch { return null; }
  try {
    const url = await s.sock.profilePictureUrl(jid, 'image', 4000);
    return url || null;
  } catch {
    return null;
  }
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
  start, stop, logout, getStatus, sendText, sendAudio, restoreAll, persistConnected: markConnected, LIMITS,
  downloadAudio, profilePictureUrl,
  // Para os testes.
  _textOfBaileys: textOfBaileys,
  _mediaOfBaileys: mediaOfBaileys,
  _phoneFromJid: phoneFromJid,
  _shouldSyncHistoryMessage: shouldSyncHistoryMessage,
  _pickHistoryBatch: pickHistoryBatch,
  _historyLimits() { return { ...historyLimits }; },
  _setHistoryLimits(patch) {
    const before = { ...historyLimits };
    if (patch) Object.assign(historyLimits, patch);
    return before;
  },
  _setBaileysLoader(fn) { baileysLoader = fn; },
  _setQrLib(fn) { qrLib = fn; },
  _setAuthBase(dir) { authBaseOverride = dir; },
  _setDelay(fn) { delay = fn; },
  _sessions: sessions,
  _reset() { for (const id of [...sessions.keys()]) { const s = sessions.get(id); s.stopping = true; clearTimeout(s.reconnectTimer); } sessions.clear(); },
};
