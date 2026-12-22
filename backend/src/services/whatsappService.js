const crypto = require('crypto');
const config = require('../config');
const crmStore = require('../data/crmStore');
const accountsStore = require('../data/accountsStore');
const crm = require('./crmService');
const attribution = require('../lib/attribution');
const waToken = require('../lib/waToken');
const crmMedia = require('./crmMedia');

/**
 * WhatsApp do CRM, pela API oficial da Meta (WhatsApp Cloud API).
 *
 * - Cada cliente liga o próprio número (phone_number_id). A tabela
 *   crm_wa_numbers diz de qual cliente é cada número, então uma mensagem
 *   que chega pelo webhook só entra no CRM do dono do número.
 * - Mensagem nova de um telefone desconhecido cria o contato e um negócio
 *   na primeira etapa do primeiro funil do cliente.
 * - Em modo de teste (USE_MOCK_DATA=true) nada é enviado para a Meta: a
 *   mensagem fica gravada como "simulada".
 *
 * Coexistência (app WhatsApp Business + Cloud API): o mesmo webhook também
 * recebe smb_message_echoes, history, smb_app_state_sync e account_update.
 * Sem WHATSAPP_ES_CONFIG_ID e sem esses campos, o caminho antigo (messages
 * e statuses) continua igual.
 *
 * Variáveis de ambiente (hPanel): WHATSAPP_TOKEN, WHATSAPP_VERIFY_TOKEN,
 * WHATSAPP_APP_SECRET (ou META_APP_SECRET), WHATSAPP_API_VERSION (opcional),
 * WHATSAPP_ES_CONFIG_ID (opcional, não é segredo).
 */

const { CrmError, uid, nowIso, str } = crm;
const WINDOW_MS = 24 * 60 * 60 * 1000; // janela de atendimento da Meta

const isMock = () => config.useMockData;

/* ---------- Webhook: verificação e assinatura ---------- */

// GET do webhook: a Meta manda hub.verify_token e espera receber hub.challenge de volta.
function verifyChallenge(query) {
  const mode = query['hub.mode'];
  const token = query['hub.verify_token'];
  const expected = config.whatsapp.verifyToken;
  if (mode === 'subscribe' && expected && typeof token === 'string' && safeEqual(token, expected)) {
    return String(query['hub.challenge'] || '');
  }
  return null;
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// POST do webhook: confere o cabeçalho X-Hub-Signature-256 com o segredo do app.
// Sem segredo configurado, só aceita em modo de teste.
function signatureOk(rawBody, header) {
  const secret = config.whatsapp.appSecret;
  if (!secret) return isMock();
  if (!rawBody || typeof header !== 'string' || !header.startsWith('sha256=')) return false;
  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  return safeEqual(header, expected);
}

/* ---------- Conversas ---------- */

function textOf(m) {
  if (!m) return '';
  switch (m.type) {
    case 'text': return m.text && m.text.body;
    case 'button': return m.button && m.button.text;
    case 'interactive': return (m.interactive && (m.interactive.button_reply || m.interactive.list_reply || {}).title) || '[resposta]';
    case 'image': return (m.image && m.image.caption) || '📷 Imagem';
    case 'video': return (m.video && m.video.caption) || '🎥 Vídeo';
    case 'audio': return (m.audio && m.audio.voice) ? '🎤 Áudio' : '🎵 Áudio';
    case 'document': return `📄 ${(m.document && m.document.filename) || 'Documento'}`;
    case 'sticker': return 'Figurinha';
    case 'location': return '📍 Localização';
    case 'contacts': return '👤 Contato';
    case 'reaction': return null; // reação não vira mensagem
    default: return `[${m.type || 'mensagem'}]`;
  }
}

async function dealForContact(clientId, contactId) {
  const deals = await crmStore.listDeals(clientId);
  return deals.find((d) => d.contactId === contactId) || null;
}

// BSUID (business-scoped user id): a Meta manda user_id quando o telefone não vem.
function cleanUserId(v) {
  const s = str(v, 128);
  if (!s || s.length < 3 || !/^[A-Za-z0-9._:-]+$/.test(s)) return null;
  return s;
}

function onlyDigits(v) {
  return String(v || '').replace(/\D/g, '');
}

function samePhone(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  return a.length >= 8 && b.length >= 8 && (a.endsWith(b) || b.endsWith(a));
}

function tsOf(m) {
  if (!m || m.timestamp == null || m.timestamp === '') return null;
  const n = Number(m.timestamp);
  if (!Number.isFinite(n) || n <= 0) return null;
  return new Date(n * 1000).toISOString();
}

// Mensagem recebida (do webhook ou simulada) ou gravada a partir do app / histórico.
// Sem telefone, casa pelo user_id. direction 'out' não mexe na janela de 24h.
async function receiveInbound(clientId, input) {
  const opts = input || {};
  const phone = str(opts.from, 40).replace(/\D/g, '');
  const userId = cleanUserId(opts.userId);
  if (!phone && !userId) return null;
  const direction = opts.direction === 'out' ? 'out' : 'in';
  const history = !!opts.history;
  const touchWindow = opts.touchWindow !== false && direction === 'in';
  const createDeal = opts.createDeal !== false && direction === 'in' && !history;
  const countUnread = opts.countUnread !== false && direction === 'in' && !history;
  const ts = opts.at || (history ? new Date(0).toISOString() : nowIso());
  let contact = phone ? await crmStore.findContactByPhone(clientId, phone) : null;
  if (!contact && userId) contact = await crmStore.findContactByUserId(clientId, userId);
  const created = !contact;
  let dirty = false;
  const profileName = opts.profileName;
  const phoneLabel = phone ? `+${phone}` : null;
  if (!contact) {
    contact = {
      id: uid(), clientId,
      name: str(profileName, 120) || phoneLabel || 'Contato WhatsApp',
      phone: phoneLabel, userId: userId || null, email: null, company: null,
      tags: [], notes: null, source: 'whatsapp', createdAt: ts, updatedAt: ts, attribution: null,
    };
  } else {
    if (userId && contact.userId !== userId) { contact.userId = userId; dirty = true; }
    if (phoneLabel && !contact.phone) { contact.phone = phoneLabel; dirty = true; }
    const placeholder = !contact.name || contact.name === contact.phone || contact.name === phoneLabel || contact.name === 'Contato WhatsApp';
    if (profileName && placeholder) {
      contact.name = str(profileName, 120);
      dirty = true;
    }
    if (dirty) contact.updatedAt = nowIso();
  }
  let touch = attribution.parseWhatsappReferral(opts.referral, ts);
  if (touch) touch = await crm.prepareTouch(clientId, touch);
  else if (!contact.attribution || !contact.attribution.first) touch = attribution.organicTouch('whatsapp', ts);
  if (touch && attribution.applyTouch(contact, touch)) dirty = true;
  if (created) await crmStore.addContact(clientId, contact);
  else if (dirty) await crmStore.saveContact(clientId, contact);

  let conv = await crmStore.getConversationByContact(clientId, contact.id);
  if (!conv) {
    conv = {
      id: uid(), contactId: contact.id, assignee: null, unread: 0, status: 'open', createdAt: ts,
      lastAt: null, lastText: '', lastDirection: null, lastInboundAt: null,
    };
  }
  const msg = {
    id: uid(), conversationId: conv.id, direction, type: opts.type || 'text', text: str(opts.text, 4096),
    at: ts, status: opts.status || (direction === 'out' ? 'sent' : 'received'), waId: opts.waId || null,
    by: opts.by || null,
  };
  if (opts.channel) msg.channel = opts.channel;
  if (opts.media && opts.media.kind === 'audio') msg.media = opts.media;
  const isNew = await crmStore.addMessage(clientId, msg);
  if (!isNew) return { duplicate: true, contact, conversation: conv };
  const nextMs = Date.parse(ts);
  const prevMs = conv.lastAt ? Date.parse(conv.lastAt) : 0;
  if (!history || !conv.lastAt || (Number.isFinite(nextMs) && nextMs >= prevMs)) {
    conv.lastAt = ts;
    conv.lastText = msg.text.slice(0, 160);
    conv.lastDirection = direction;
  }
  if (touchWindow) {
    if (!history) conv.lastInboundAt = ts;
    else if (!conv.lastInboundAt || (Number.isFinite(nextMs) && nextMs >= Date.parse(conv.lastInboundAt))) conv.lastInboundAt = ts;
  }
  if (countUnread) {
    conv.unread = (conv.unread || 0) + 1;
    conv.status = 'open';
  }
  await crmStore.saveConversation(clientId, conv);

  let deal = null;
  if (createDeal) {
    deal = await dealForContact(clientId, contact.id);
    if (!deal) {
      const pipeline = await crm.getPipeline(clientId);
      const funnel = pipeline.funnels[0];
      deal = {
        id: uid(), clientId, funnelId: funnel.id, contactId: contact.id,
        name: contact.name, phone: contact.phone, email: null, company: null,
        source: 'whatsapp', sourceDetail: 'WhatsApp', unseen: true, value: null, owner: null, tags: [], notes: null,
        attribution: contact.attribution || null,
        stageId: funnel.stages[0].id, stageChangedAt: ts, createdAt: ts, updatedAt: ts, history: [],
      };
      const adName = contact.attribution && contact.attribution.first && (contact.attribution.first.adName || contact.attribution.first.headline);
      crm.pushHistory(deal, {
        type: 'created', by: { role: 'system', name: 'WhatsApp' }, to: deal.stageId,
        text: adName ? `Chegou pelo WhatsApp, anúncio "${adName}"` : 'Chegou pelo WhatsApp',
      });
      await crmStore.addDeal(clientId, deal);
    }
  }
  return { contact, conversation: conv, message: msg, deal };
}

// Uma mensagem do webhook, pronta para o CRM. Reação não vira mensagem.
// O referral (Click-to-WhatsApp) segue junto para a origem do contato.
function cloudAudioMedia(m) {
  if (!m || m.type !== 'audio' || !m.audio) return null;
  return {
    kind: 'audio',
    ptt: !!m.audio.voice,
    seconds: 0,
    mime: m.audio.mime_type || 'audio/ogg',
    available: false,
    ref: { source: 'cloud', cloudId: m.audio.id || null, mime: m.audio.mime_type || null },
  };
}

function inboundFromMessage(m, profileName, userId) {
  const text = textOf(m);
  if (text === null || !m) return null;
  return {
    from: m.from,
    userId: userId || null,
    profileName: profileName || null,
    text,
    type: m.type,
    media: cloudAudioMedia(m),
    waId: m.id,
    at: m.timestamp ? new Date(Number(m.timestamp) * 1000).toISOString() : null,
    referral: m.referral || null,
  };
}

function publicMessage(msg) {
  if (!msg) return msg;
  const out = { ...msg };
  if (out.media) out.media = crmMedia.publicAudio(out.media);
  delete out.clientId;
  return out;
}

function contactMaps(contacts) {
  const names = new Map();
  const userByPhone = new Map();
  const namesByUser = new Map();
  for (const c of contacts || []) {
    const name = c && c.profile && c.profile.name;
    const userId = cleanUserId(c && (c.user_id || c.wa_user_id));
    if (c && c.wa_id) {
      names.set(c.wa_id, name);
      if (userId) userByPhone.set(String(c.wa_id), userId);
    }
    if (userId) namesByUser.set(userId, name);
  }
  return { names, userByPhone, namesByUser };
}

function historyDirection(m, threadId, businessPhone) {
  const from = onlyDigits(m && m.from);
  const biz = onlyDigits(businessPhone);
  if (samePhone(from, biz)) return 'out';
  const thread = onlyDigits(threadId);
  if (from && thread && !samePhone(from, thread)) return 'out';
  return 'in';
}

function historyStatus(m, direction) {
  const raw = m && m.history_context && String(m.history_context.status || '').toLowerCase();
  if (raw === 'played') return 'read';
  if (['sent', 'delivered', 'read', 'failed'].includes(raw)) return raw;
  return direction === 'out' ? 'sent' : 'received';
}

async function rememberMessage(clientId, item, bucket, result) {
  if (!item) return;
  try {
    const r = await receiveInbound(clientId, item);
    if (r && !r.duplicate) result[bucket] += 1;
  } catch (err) {
    result.errors += 1;
    console.error('WhatsApp: não guardei uma mensagem:', err && err.message);
  }
}

async function handleEchoes(clientId, value, result) {
  const echoes = (value && (value.message_echoes || value.echoes)) || [];
  for (const m of echoes) {
    const text = textOf(m);
    if (text === null || !m) continue;
    const userId = cleanUserId(m.to_user_id || m.recipient_user_id);
    await rememberMessage(clientId, {
      from: m.to || null,
      userId,
      text,
      type: m.type,
      media: cloudAudioMedia(m),
      waId: m.id,
      at: tsOf(m) || nowIso(),
      direction: 'out',
      touchWindow: false,
      createDeal: false,
      countUnread: false,
      status: 'sent',
      by: { role: 'system', name: 'App do WhatsApp' },
    }, 'echoes', result);
  }
}

async function handleHistory(clientId, value, result) {
  const chunks = Array.isArray(value && value.history) ? value.history : [];
  const topErrors = (value && value.errors) || [];
  const declined = [...topErrors, ...chunks.flatMap((c) => (c && c.errors) || [])]
    .some((e) => Number(e && e.code) === 2593109);
  if (declined) {
    result.historyDeclined += 1;
    console.log('WhatsApp: o cliente não compartilhou o histórico no app (2593109). Nada a importar.');
  }
  const biz = value && value.metadata && value.metadata.display_phone_number;
  for (const chunk of chunks) {
    for (const thread of (chunk && chunk.threads) || []) {
      const msgs = [...(thread.messages || [])].sort((a, b) => Number(a.timestamp || 0) - Number(b.timestamp || 0));
      for (const m of msgs) {
        const text = textOf(m);
        if (text === null || !m) continue;
        const direction = historyDirection(m, thread.id, biz);
        const customer = direction === 'out' ? (m.to || thread.id) : (m.from || thread.id);
        const userId = cleanUserId(direction === 'in' ? (m.from_user_id || m.user_id) : (m.to_user_id || m.user_id));
        await rememberMessage(clientId, {
          from: customer,
          userId,
          text,
          type: m.type,
          media: cloudAudioMedia(m),
          waId: m.id,
          at: tsOf(m),
          direction,
          history: true,
          touchWindow: direction === 'in',
          createDeal: false,
          countUnread: false,
          status: historyStatus(m, direction),
        }, 'history', result);
      }
    }
  }
}

async function upsertSyncedContact(clientId, { phone, name, userId, at }) {
  const digits = str(phone, 40).replace(/\D/g, '');
  const bsuid = cleanUserId(userId);
  if (!digits && !bsuid) return null;
  let contact = digits ? await crmStore.findContactByPhone(clientId, digits) : null;
  if (!contact && bsuid) contact = await crmStore.findContactByUserId(clientId, bsuid);
  const ts = at || nowIso();
  const display = str(name, 120);
  const phoneLabel = digits ? `+${digits}` : null;
  if (!contact) {
    contact = {
      id: uid(), clientId, name: display || phoneLabel || 'Contato WhatsApp',
      phone: phoneLabel, userId: bsuid, email: null, company: null,
      tags: [], notes: null, source: 'whatsapp', createdAt: ts, updatedAt: ts, attribution: null,
    };
    await crmStore.addContact(clientId, contact);
    return contact;
  }
  let dirty = false;
  if (bsuid && contact.userId !== bsuid) { contact.userId = bsuid; dirty = true; }
  if (phoneLabel && !contact.phone) { contact.phone = phoneLabel; dirty = true; }
  const placeholder = !contact.name || contact.name === contact.phone || contact.name === 'Contato WhatsApp';
  if (display && placeholder) { contact.name = display; dirty = true; }
  if (dirty) { contact.updatedAt = nowIso(); await crmStore.saveContact(clientId, contact); }
  return contact;
}

async function handleStateSync(clientId, value, result) {
  const items = (value && (value.state_sync || value.contacts)) || [];
  for (const item of items) {
    if (!item || (item.type && item.type !== 'contact')) continue;
    const action = String(item.action || 'add').toLowerCase();
    if (action === 'remove' || action === 'delete') { result.ignored += 1; continue; }
    const c = item.contact || item;
    const saved = await upsertSyncedContact(clientId, {
      phone: c.phone_number || c.wa_id || c.phone,
      name: c.full_name || c.first_name || c.name || (c.profile && c.profile.name),
      userId: c.user_id || c.wa_user_id,
      at: item.metadata && item.metadata.timestamp ? tsOf({ timestamp: item.metadata.timestamp }) : null,
    });
    if (saved) result.contacts += 1;
  }
}

async function markWhatsappDisconnected(clientId, event) {
  const saved = (await crmStore.getSettings(clientId)) || {};
  const wa = { ...(saved.whatsapp || {}) };
  wa.disconnected = true;
  wa.disconnectedAt = nowIso();
  wa.disconnectEvent = event;
  saved.whatsapp = wa;
  await crmStore.saveSettings(clientId, saved);
  return wa;
}

async function handleAccountUpdate(entry, value, result) {
  const event = String((value && value.event) || '').toUpperCase();
  if (event !== 'PARTNER_REMOVED' && event !== 'ACCOUNT_OFFBOARDED') return;
  const info = (value && value.waba_info) || {};
  const wabaId = info.waba_id || (value && value.waba_id) || (entry && entry.id);
  const displayPhone = (value && (value.phone_number || (value.metadata && value.metadata.display_phone_number))) || '';
  const phoneNumberId = (value && (value.phone_number_id || (value.metadata && value.metadata.phone_number_id))) || '';
  let clientId = phoneNumberId ? await crmStore.clientIdForPhoneNumber(phoneNumberId) : null;
  if (!clientId) clientId = await crmStore.clientIdForWhatsappAccount({ wabaId, displayPhone });
  if (!clientId) { result.ignored += 1; return; }
  await markWhatsappDisconnected(clientId, event);
  result.disconnected += 1;
  console.log(`WhatsApp: cliente ${clientId} desconectado (${event}).`);
}

// Corpo do webhook da Meta. O campo messages segue o caminho de sempre.
// Coexistência: smb_message_echoes, history, smb_app_state_sync, account_update.
async function handleWebhook(body) {
  const result = { messages: 0, statuses: 0, ignored: 0, echoes: 0, history: 0, contacts: 0, disconnected: 0, historyDeclined: 0, errors: 0 };
  if (!body || body.object !== 'whatsapp_business_account' || !Array.isArray(body.entry)) return result;
  for (const entry of body.entry) {
    for (const change of entry.changes || []) {
      const v = change && change.value;
      if (!v) continue;
      const field = (change && change.field) || ((v.messages || v.statuses) ? 'messages' : '');
      try {
        if (field === 'account_update') {
          await handleAccountUpdate(entry, v, result);
          continue;
        }
        if (!v.metadata || !v.metadata.phone_number_id) { result.ignored += 1; continue; }
        const clientId = await crmStore.clientIdForPhoneNumber(v.metadata.phone_number_id);
        if (!clientId) { result.ignored += 1; continue; }
        if (field === 'smb_message_echoes') {
          await handleEchoes(clientId, v, result);
          continue;
        }
        if (field === 'history') {
          await handleHistory(clientId, v, result);
          continue;
        }
        if (field === 'smb_app_state_sync') {
          await handleStateSync(clientId, v, result);
          continue;
        }
        if (field !== 'messages' && !v.messages && !v.statuses) { result.ignored += 1; continue; }
        const maps = contactMaps(v.contacts);
        for (const m of v.messages || []) {
          const userId = cleanUserId(m && (m.from_user_id || m.user_id || m.bsuid)) || (m && maps.userByPhone.get(String(m.from))) || null;
          const profileName = (m && maps.names.get(m.from)) || (userId && maps.namesByUser.get(userId)) || null;
          const item = inboundFromMessage(m, profileName, userId);
          if (!item) continue;
          const stored = await receiveInbound(clientId, { ...item, at: item.at || nowIso() });
          if (stored && !stored.duplicate) {
            result.messages += 1;
            if (stored.message && stored.message.type === 'audio') {
              ensureMessageMedia(clientId, stored.message.id).catch((err) => {
                console.warn('WhatsApp: áudio da Cloud API não baixado:', err && err.message);
              });
            }
          } else if (!stored) { /* ignorada */ }
        }
        for (const s of v.statuses || []) {
          if (s && s.id && ['sent', 'delivered', 'read', 'failed'].includes(s.status)) {
            if (await crmStore.updateMessageStatusByWaId(clientId, s.id, s.status)) result.statuses += 1;
          }
        }
      } catch (err) {
        result.errors += 1;
        console.error('WhatsApp: campo do webhook falhou:', field, err && err.message);
      }
    }
  }
  return result;
}

async function listConversations(clientId) {
  const [convs, contacts, board] = await Promise.all([
    crmStore.listConversations(clientId), crmStore.listContacts(clientId), crm.getBoard(clientId),
  ]);
  const byId = new Map(contacts.map((c) => [c.id, c]));
  const stageById = new Map(board.pipeline.funnels.flatMap((f) => f.stages.map((s) => [s.id, s])));
  const dealByContact = new Map();
  board.deals.forEach((d) => { if (d.contactId && !dealByContact.has(d.contactId)) dealByContact.set(d.contactId, d); });
  const rows = convs.map((c) => {
    const ct = byId.get(c.contactId) || {};
    const d = dealByContact.get(c.contactId);
    const s = d && stageById.get(d.stageId);
    return {
      ...c,
      contact: { id: ct.id, name: ct.name || ct.phone || 'Sem nome', phone: ct.phone || null, userId: ct.userId || null, tags: ct.tags || [], attribution: ct.attribution || null, avatar: !!ct.id },
      deal: d ? { id: d.id, stageId: d.stageId, stageName: s ? s.name : null, stageColor: s ? s.color : null, funnelId: d.funnelId } : null,
    };
  });
  const origins = await crm.originsFor(clientId, rows.map((c) => c.contact.attribution));
  rows.forEach((c, i) => {
    c.contact.origin = origins[i];
    delete c.contact.attribution;
  });
  return rows;
}

async function getConversation(clientId, id, { markRead } = {}) {
  const conv = await crmStore.getConversation(clientId, id);
  if (!conv) throw new CrmError(404, 'Conversa não encontrada.');
  if (markRead && conv.unread) { conv.unread = 0; await crmStore.saveConversation(clientId, conv); }
  const [messages, contact, deal] = await Promise.all([
    crmStore.listMessages(clientId, id), crmStore.getContact(clientId, conv.contactId), dealForContact(clientId, conv.contactId),
  ]);
  let windowOpen = !!conv.lastInboundAt && Date.now() - new Date(conv.lastInboundAt).getTime() < WINDOW_MS;
  // QR code (não oficial) não tem a janela de 24h da Meta.
  if (!windowOpen && (await isQrClient(clientId))) windowOpen = true;
  if (contact) contact.origin = (await crm.originsFor(clientId, [contact.attribution]))[0];
  return {
    conversation: conv,
    messages: messages.map(publicMessage),
    contact: contact ? { ...contact, avatar: true } : contact,
    deal: deal ? { id: deal.id, stageId: deal.stageId, funnelId: deal.funnelId || null, value: deal.value, name: deal.name } : null,
    windowOpen,
  };
}

async function updateConversation(clientId, id, input) {
  const conv = await crmStore.getConversation(clientId, id);
  if (!conv) throw new CrmError(404, 'Conversa não encontrada.');
  const b = input || {};
  if (b.assignee !== undefined) conv.assignee = str(b.assignee, 80) || null;
  if (b.status !== undefined) {
    if (!['open', 'closed'].includes(b.status)) throw new CrmError(400, 'Situação inválida.');
    conv.status = b.status;
  }
  await crmStore.saveConversation(clientId, conv);
  return conv;
}

function liveQrStatus(clientId) {
  try { return require('./whatsappQr').getStatus(clientId); } catch { return null; }
}

// Grava o modo QR se a sessão já está no ar e o cadastro ainda não diz isso
// (a conexão acabou de abrir, ou um salvamento vazio da API oficial apagou o modo).
async function healQrSettings(clientId, live) {
  if (!live || live.status !== 'connected') return null;
  const settings = await crm.getSettings(clientId);
  const wa = settings.whatsapp || {};
  const liveDigits = String(live.phone || '').replace(/\D/g, '');
  const savedDigits = String(wa.displayPhone || '').replace(/\D/g, '');
  const stale = wa.mode !== 'qr' || !!wa.disconnected || (liveDigits && liveDigits !== savedDigits);
  if (!stale) return settings;
  await require('./whatsappQr').persistConnected(clientId, live.phone);
  return crm.getSettings(clientId);
}

function viewWithLiveQr(view, live, role) {
  if (!live || live.status !== 'connected') return view;
  const out = { ...view, connected: true, disconnected: false };
  if (live.phone) out.displayPhone = live.phone;
  if (role === 'admin') {
    out.mode = 'qr';
    out.phoneNumberId = null;
    out.wabaId = null;
    out.tokenSaved = false;
    delete out.disconnectEvent;
  }
  return out;
}

// O que a tela de Conversas (e o funil) usa para wa.connected. Junta o que está
// salvo com a sessão QR que está aberta agora, e grava o modo se ainda não estava.
async function connectionView(clientId, role) {
  const live = liveQrStatus(clientId);
  let settings = await crm.getSettings(clientId);
  if (live && live.status === 'connected') {
    try { settings = (await healQrSettings(clientId, live)) || settings; } catch (err) {
      console.warn('WhatsApp QR: não gravei o status da sessão:', err && err.message);
    }
  }
  return viewWithLiveQr(crm.whatsappView(settings, role), live, role);
}

async function isQrClient(clientId) {
  const settings = await crm.getSettings(clientId);
  if (settings.whatsapp && settings.whatsapp.mode === 'qr' && !settings.whatsapp.disconnected) return true;
  const live = liveQrStatus(clientId);
  if (live && live.status === 'connected') {
    try { await healQrSettings(clientId, live); } catch { /* a sessão vale mesmo sem gravar */ }
    return true;
  }
  return false;
}

async function callGraph(phoneNumberId, payload, token) {
  const url = `https://graph.facebook.com/${config.whatsapp.apiVersion}/${encodeURIComponent(phoneNumberId)}/messages`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token || config.whatsapp.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = data && data.error;
    console.warn('WhatsApp: envio recusado pela Meta:', e && e.code, e && e.message);
    throw new CrmError(502, 'A Meta recusou o envio. Confira o número e tente de novo.');
  }
  return data;
}

async function sendMessage(clientId, convId, text, actor) {
  const body = str(text, 4096);
  if (!body) throw new CrmError(400, 'Escreva a mensagem.');
  const conv = await crmStore.getConversation(clientId, convId);
  if (!conv) throw new CrmError(404, 'Conversa não encontrada.');
  const contact = await crmStore.getContact(clientId, conv.contactId);
  const qrMode = await isQrClient(clientId);
  const lidTarget = qrMode && contact && !contact.phone && /^lid:\d+$/.test(String(contact.userId || '')) ? contact.userId : null;
  if (!contact || (!contact.phone && !lidTarget)) throw new CrmError(400, 'Este contato não tem telefone.');
  const ts = nowIso();
  const msg = { id: uid(), conversationId: conv.id, direction: 'out', type: 'text', text: body, at: ts, status: 'simulated', waId: null, by: { role: actor.role, name: actor.name } };

  if (qrMode && (!isMock() || require('./whatsappQr').getStatus(clientId).status === 'connected')) {
    // WhatsApp por QR code (não oficial). O caminho da Cloud API abaixo não muda.
    const out = await require('./whatsappQr').sendText(clientId, lidTarget || contact.phone, body);
    msg.waId = out.waId;
    msg.status = 'sent';
    msg.channel = 'qr';
  } else if (!isMock()) {
    const settings = await crm.getSettings(clientId);
    const wa = settings.whatsapp;
    if (!wa || !wa.phoneNumberId) throw new CrmError(400, 'O WhatsApp deste CRM ainda não foi conectado.');
    const token = waToken.tokenFor(wa);
    if (!token) throw new CrmError(503, 'O WhatsApp ainda não foi configurado no servidor.');
    const windowOpen = conv.lastInboundAt && Date.now() - new Date(conv.lastInboundAt).getTime() < WINDOW_MS;
    if (!windowOpen) throw new CrmError(400, 'Passaram mais de 24h desde a última mensagem do contato. A Meta só deixa responder com um modelo aprovado.');
    const to = String(contact.phone).replace(/\D/g, '');
    const data = await callGraph(wa.phoneNumberId, { messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'text', text: { preview_url: false, body } }, token);
    msg.waId = (data.messages && data.messages[0] && data.messages[0].id) || null;
    msg.status = 'sent';
  }
  await crmStore.addMessage(clientId, msg);
  Object.assign(conv, { lastAt: ts, lastText: body.slice(0, 160), lastDirection: 'out', unread: 0 });
  if (!conv.assignee) conv.assignee = actor.name;
  await crmStore.saveConversation(clientId, conv);
  return publicMessage(msg);
}

async function downloadCloudAudio(clientId, media) {
  const cloudId = media && media.ref && media.ref.cloudId;
  if (!cloudId) return null;
  const settings = await crm.getSettings(clientId);
  const wa = settings.whatsapp;
  const token = waToken.tokenFor(wa);
  if (!token) return null;
  const metaUrl = `https://graph.facebook.com/${config.whatsapp.apiVersion}/${encodeURIComponent(cloudId)}`;
  const metaRes = await fetch(metaUrl, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10000) });
  const meta = await metaRes.json().catch(() => ({}));
  if (!metaRes.ok || !meta.url) return null;
  const bin = await fetch(meta.url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15000) });
  if (!bin.ok) return null;
  const buf = Buffer.from(await bin.arrayBuffer());
  if (!buf.length || buf.length > crmMedia.LIMITS.maxAudioBytes) return null;
  return { buffer: buf, mime: meta.mime_type || media.mime || 'audio/ogg' };
}

async function ensureMessageMedia(clientId, messageId) {
  const msg = await crmStore.getMessage(clientId, messageId);
  if (!msg || !msg.media || msg.media.kind !== 'audio') return null;
  const cached = crmMedia.readAudio(clientId, messageId);
  if (cached) {
    if (!msg.media.available) {
      msg.media.available = true;
      await crmStore.saveMessage(clientId, msg);
    }
    return cached;
  }
  let downloaded = null;
  const source = msg.media.ref && msg.media.ref.source;
  try {
    if (source === 'qr' || msg.channel === 'qr') {
      const buf = await require('./whatsappQr').downloadAudio(clientId, msg.media);
      if (buf) downloaded = { buffer: buf, mime: msg.media.mime || crmMedia.sniffMime(buf, 'audio/ogg') };
    } else if (source === 'cloud' || (msg.media.ref && msg.media.ref.cloudId)) {
      downloaded = await downloadCloudAudio(clientId, msg.media);
    }
  } catch (err) {
    console.warn('WhatsApp: não baixei o áudio:', err && err.message);
  }
  if (!downloaded || !downloaded.buffer) {
    msg.media.available = false;
    await crmStore.saveMessage(clientId, msg);
    return null;
  }
  const saved = crmMedia.saveAudio(clientId, messageId, downloaded.buffer, downloaded.mime);
  msg.media.available = !!saved;
  if (saved) msg.media.mime = saved.mime;
  await crmStore.saveMessage(clientId, msg);
  return saved ? { body: downloaded.buffer, mime: saved.mime } : null;
}

async function getMessageMedia(clientId, convId, messageId) {
  const conv = await crmStore.getConversation(clientId, convId);
  if (!conv) throw new CrmError(404, 'Conversa não encontrada.');
  const msg = await crmStore.getMessage(clientId, messageId);
  if (!msg || msg.conversationId !== conv.id) throw new CrmError(404, 'Mensagem não encontrada.');
  if (!msg.media || msg.media.kind !== 'audio') throw new CrmError(404, 'Esta mensagem não tem áudio.');
  const file = await ensureMessageMedia(clientId, messageId);
  if (!file) throw new CrmError(404, 'Este áudio não está mais disponível para ouvir.');
  return file;
}

async function fetchAvatarBytes(url) {
  if (!url || typeof url !== 'string' || !/^https:\/\//i.test(url)) return null;
  const res = await fetch(url, { signal: AbortSignal.timeout(6000) });
  if (!res.ok) return null;
  const type = res.headers.get('content-type') || '';
  if (type && !type.startsWith('image/')) return null;
  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length || buf.length > crmMedia.LIMITS.maxAvatarBytes) return null;
  return { buffer: buf, mime: type.split(';')[0] || crmMedia.sniffMime(buf, 'image/jpeg') };
}

async function getContactAvatar(clientId, contactId) {
  const contact = await crmStore.getContact(clientId, contactId);
  if (!contact) throw new CrmError(404, 'Contato não encontrado.');
  const cached = crmMedia.readAvatar(clientId, contactId);
  if (cached.status === 'hit') return cached;
  if (cached.status === 'miss') throw new CrmError(404, 'Sem foto.');
  const qrMode = await isQrClient(clientId);
  if (!qrMode) {
    crmMedia.saveAvatar(clientId, contactId, null);
    throw new CrmError(404, 'Sem foto.');
  }
  const target = contact.phone || contact.userId;
  if (!target) {
    crmMedia.saveAvatar(clientId, contactId, null);
    throw new CrmError(404, 'Sem foto.');
  }
  let pic = null;
  try {
    const url = await require('./whatsappQr').profilePictureUrl(clientId, target);
    pic = url ? await fetchAvatarBytes(url) : null;
  } catch {
    pic = null;
  }
  if (!pic) {
    crmMedia.saveAvatar(clientId, contactId, null);
    throw new CrmError(404, 'Sem foto.');
  }
  crmMedia.saveAvatar(clientId, contactId, pic.buffer, pic.mime);
  return { status: 'hit', body: pic.buffer, mime: pic.mime };
}

async function sendAudioMessage(clientId, convId, buffer, mime, actor) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 32) throw new CrmError(400, 'Grave um áudio para enviar.');
  if (buffer.length > crmMedia.LIMITS.maxAudioBytes) throw new CrmError(413, 'O áudio é grande demais.');
  const conv = await crmStore.getConversation(clientId, convId);
  if (!conv) throw new CrmError(404, 'Conversa não encontrada.');
  const contact = await crmStore.getContact(clientId, conv.contactId);
  const qrMode = await isQrClient(clientId);
  const lidTarget = qrMode && contact && !contact.phone && /^lid:\d+$/.test(String(contact.userId || '')) ? contact.userId : null;
  if (!contact || (!contact.phone && !lidTarget)) throw new CrmError(400, 'Este contato não tem telefone.');
  const voice = await crmMedia.toVoiceNote(buffer, mime);
  if (!voice) throw new CrmError(400, 'Não consegui preparar o áudio.');
  const ts = nowIso();
  let msg = {
    id: uid(), conversationId: conv.id, direction: 'out', type: 'audio', text: '🎤 Áudio',
    at: ts, status: 'simulated', waId: null, by: { role: actor.role, name: actor.name },
    media: { kind: 'audio', ptt: true, seconds: 0, mime: voice.mime, available: true },
  };

  if (qrMode && (!isMock() || require('./whatsappQr').getStatus(clientId).status === 'connected')) {
    const out = await require('./whatsappQr').sendAudio(clientId, lidTarget || contact.phone, voice.buffer, voice.mime, { ptt: voice.ptt });
    msg.waId = out.waId;
    msg.status = 'sent';
    msg.channel = 'qr';
  } else if (!isMock()) {
    const settings = await crm.getSettings(clientId);
    const wa = settings.whatsapp;
    if (!wa || !wa.phoneNumberId) throw new CrmError(400, 'O WhatsApp deste CRM ainda não foi conectado.');
    const token = waToken.tokenFor(wa);
    if (!token) throw new CrmError(503, 'O WhatsApp ainda não foi configurado no servidor.');
    const windowOpen = conv.lastInboundAt && Date.now() - new Date(conv.lastInboundAt).getTime() < WINDOW_MS;
    if (!windowOpen) throw new CrmError(400, 'Passaram mais de 24h desde a última mensagem do contato. A Meta só deixa responder com um modelo aprovado.');
    const uploaded = await uploadCloudAudio(wa.phoneNumberId, voice.buffer, voice.mime, token);
    const to = String(contact.phone).replace(/\D/g, '');
    const data = await callGraph(wa.phoneNumberId, {
      messaging_product: 'whatsapp', recipient_type: 'individual', to,
      type: 'audio', audio: { id: uploaded, voice: true },
    }, token);
    msg.waId = (data.messages && data.messages[0] && data.messages[0].id) || null;
    msg.status = 'sent';
  }
  crmMedia.saveAudio(clientId, msg.id, voice.buffer, voice.mime);
  const stored = await crmStore.addMessage(clientId, msg);
  if (!stored) {
    msg = { ...msg, id: uid(), waId: msg.waId ? `${msg.waId}:${msg.id}` : null };
    crmMedia.saveAudio(clientId, msg.id, voice.buffer, voice.mime);
    await crmStore.addMessage(clientId, msg);
  }
  Object.assign(conv, { lastAt: ts, lastText: msg.text, lastDirection: 'out', unread: 0 });
  if (!conv.assignee) conv.assignee = actor.name;
  await crmStore.saveConversation(clientId, conv);
  return publicMessage(msg);
}

async function uploadCloudAudio(phoneNumberId, buffer, mime, token) {
  const url = `https://graph.facebook.com/${config.whatsapp.apiVersion}/${encodeURIComponent(phoneNumberId)}/media`;
  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('type', mime || 'audio/ogg');
  form.append('file', new Blob([buffer], { type: mime || 'audio/ogg' }), 'voice.ogg');
  const res = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.id) {
    const e = data && data.error;
    console.warn('WhatsApp: upload de áudio recusado:', e && e.code, e && e.message);
    throw new CrmError(502, 'A Meta recusou o áudio. Tente de novo.');
  }
  return data.id;
}

// Começa uma conversa com um contato (sem mandar nada ainda).
async function openForContact(clientId, contactId) {
  const contact = await crmStore.getContact(clientId, String(contactId || ''));
  if (!contact) throw new CrmError(404, 'Contato não encontrado.');
  if (!contact.phone) throw new CrmError(400, 'Este contato não tem telefone.');
  let conv = await crmStore.getConversationByContact(clientId, contact.id);
  if (!conv) {
    const ts = nowIso();
    conv = { id: uid(), contactId: contact.id, assignee: null, unread: 0, status: 'open', createdAt: ts, lastAt: ts, lastText: '', lastDirection: null, lastInboundAt: null };
    await crmStore.saveConversation(clientId, conv);
  }
  return conv;
}

/* ---------- Embedded Signup (coexistência) ---------- */

function embeddedSignupPublic() {
  const configId = config.whatsapp.esConfigId;
  const version = config.whatsapp.apiVersion;
  if (!configId) return { configured: false, configId: null, appId: null, version };
  return { configured: true, configId, appId: config.meta.appId || null, version };
}

function graphVersion() {
  return config.whatsapp.apiVersion || config.meta.apiVersion || 'v23.0';
}

// Não registra o número (/register). Coexistência usa o app que já está no celular.
async function graphCall(method, path, token, body) {
  const url = `https://graph.facebook.com/${graphVersion()}/${path}`;
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  const err = data && data.error;
  return { ok: res.ok && !err, status: res.status, data, error: err || null };
}

function graphFail(step, error, status) {
  const code = error && error.code;
  const message = error && error.message ? String(error.message).slice(0, 180) : '';
  console.warn(`WhatsApp coexistência: ${step} falhou`, code || status || '', message);
  throw new CrmError(502, 'A Meta não concluiu a conexão. Tente de novo em instantes.');
}

async function exchangeEmbeddedCode(code) {
  const params = new URLSearchParams({
    client_id: config.meta.appId,
    client_secret: config.meta.appSecret,
    code: String(code),
  });
  const url = `https://graph.facebook.com/${graphVersion()}/oauth/access_token?${params}`;
  const res = await fetch(url);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    const e = data && data.error;
    console.warn('WhatsApp coexistência: troca do código falhou', (e && e.code) || res.status, e && e.message ? String(e.message).slice(0, 180) : '');
    throw new CrmError(502, 'A Meta não aceitou o código de conexão. Tente de novo.');
  }
  return data.access_token;
}

async function runSmbSync(phoneNumberId, token, syncType) {
  const r = await graphCall('POST', `${encodeURIComponent(phoneNumberId)}/smb_app_data`, token, {
    messaging_product: 'whatsapp',
    sync_type: syncType,
  });
  const requestId = r.data && (r.data.request_id || r.data.requestId) || null;
  if (!r.ok) {
    const code = r.error && r.error.code;
    console.warn(`WhatsApp coexistência: sync ${syncType} falhou`, code || r.status, r.error && r.error.message ? String(r.error.message).slice(0, 180) : '');
    return { ok: false, syncType, requestId, errorCode: code || r.status || null };
  }
  console.log(`WhatsApp coexistência: sync ${syncType} ok${requestId ? ` (${requestId})` : ''}`);
  return { ok: true, syncType, requestId };
}

// No evento FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING a Meta manda só o waba_id (sem phone_number_id).
// Então lemos os números da conta (GET /<waba>/phone_numbers) e escolhemos o que está no app Business.
async function pickPhoneNumber(waba, token, wantedId) {
  const list = await graphCall('GET', `${encodeURIComponent(waba)}/phone_numbers?fields=id,display_phone_number,verified_name,is_on_biz_app,platform_type&limit=50`, token);
  if (!list.ok) graphFail('lista de números', list.error, list.status);
  const rows = Array.isArray(list.data && list.data.data) ? list.data.data : [];
  if (wantedId) {
    const hit = rows.find((r) => String(r.id) === wantedId);
    return hit ? { id: wantedId, displayPhone: str(hit.display_phone_number, 40) || null } : { id: wantedId, displayPhone: null };
  }
  if (!rows.length) throw new CrmError(409, 'A Meta ainda não mostra nenhum número nessa conta do WhatsApp. Tente de novo em instantes.');
  const onApp = rows.filter((r) => r.is_on_biz_app === true);
  const pool = onApp.length ? onApp : (rows.length === 1 ? rows : []);
  if (pool.length !== 1) throw new CrmError(409, 'Achei mais de um número nessa conta do WhatsApp e não sei qual conectar. Fale com o suporte.');
  return { id: String(pool[0].id), displayPhone: str(pool[0].display_phone_number, 40) || null };
}

async function completeEmbeddedSignup({ accountId, code, wabaId, phoneNumberId }) {
  const id = str(accountId, 191);
  const authCode = str(code, 2048);
  const waba = str(wabaId, 64).replace(/\D/g, '');
  const givenPhoneId = str(phoneNumberId, 64).replace(/\D/g, '');
  if (!id || !authCode || !waba) throw new CrmError(400, 'Faltou a conta, o código ou o ID da conta do WhatsApp.');
  const account = await accountsStore.getById(id);
  if (!account) throw new CrmError(404, 'Cliente não encontrado.');
  if (!config.meta.appId || !config.meta.appSecret) throw new CrmError(503, 'A conexão com a Meta ainda não foi configurada no servidor.');

  const businessToken = await exchangeEmbeddedCode(authCode);
  const subscribed = await graphCall('POST', `${encodeURIComponent(waba)}/subscribed_apps`, businessToken, {});
  if (!subscribed.ok) graphFail('inscrição do app', subscribed.error, subscribed.status);

  const picked = await pickPhoneNumber(waba, businessToken, givenPhoneId);
  const phoneId = picked.id;
  let displayPhone = picked.displayPhone;
  if (!displayPhone) {
    const phoneInfo = await graphCall('GET', `${encodeURIComponent(phoneId)}?fields=display_phone_number,verified_name`, businessToken);
    if (phoneInfo.ok && phoneInfo.data) displayPhone = str(phoneInfo.data.display_phone_number, 40) || null;
    else console.warn('WhatsApp coexistência: não li o número exibido', phoneInfo.error && phoneInfo.error.code);
  }

  const contacts = await runSmbSync(phoneId, businessToken, 'smb_app_state_sync');
  const history = await runSmbSync(phoneId, businessToken, 'history');
  // Guarda o token da empresa (cifrado) para enviar e ler modelos desta conta.
  const keepToken = waToken.validToken(businessToken) && waToken.canEncrypt() ? { accessToken: businessToken } : {};
  const whatsapp = await crm.saveWhatsappConfig(id, { phoneNumberId: phoneId, wabaId: waba, displayPhone, ...keepToken });
  return { whatsapp, sync: { contacts, history } };
}

module.exports = {
  verifyChallenge, signatureOk, handleWebhook, receiveInbound, inboundFromMessage,
  listConversations, getConversation, updateConversation, sendMessage, sendAudioMessage, openForContact, isMock, connectionView,
  ensureMessageMedia, getMessageMedia, getContactAvatar, publicMessage,
  embeddedSignupPublic, completeEmbeddedSignup,
};
