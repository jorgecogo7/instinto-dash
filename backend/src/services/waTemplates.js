const config = require('../config');
const crmStore = require('../data/crmStore');
const crm = require('./crmService');
const waToken = require('../lib/waToken');

/**
 * Modelos de mensagem do WhatsApp (message templates) da conta do cliente.
 *
 * - Lista: GET  /<waba_id>/message_templates
 * - Cria:  POST /<waba_id>/message_templates  (a Meta analisa e aprova ou recusa)
 * Usa o WABA salvo em crm settings (whatsapp.wabaId) e o token do servidor
 * (token próprio do cliente, se salvo, ou WHATSAPP_TOKEN). Em modo de teste (USE_MOCK_DATA=true) nada vai para a Meta:
 * o modelo fica guardado no próprio CRM com a situação "PENDING".
 * Permissão da Meta usada: whatsapp_business_management.
 */

const { CrmError, uid, nowIso, str } = crm;
const isMock = () => config.useMockData;

const CATEGORIES = ['MARKETING', 'UTILITY'];
const LANGUAGES = ['pt_BR', 'en_US', 'es'];
const NAME_RE = /^[a-z0-9_]{1,512}$/;

function graphVersion() {
  return config.whatsapp.apiVersion || config.meta.apiVersion || 'v23.0';
}

// Variáveis {{1}}, {{2}}... precisam vir em ordem e a Meta exige um exemplo para cada uma.
function variablesOf(text) {
  const found = [...String(text || '').matchAll(/\{\{\s*(\d+)\s*\}\}/g)].map((m) => Number(m[1]));
  return [...new Set(found)].sort((a, b) => a - b);
}

function validate(input) {
  const b = input || {};
  const name = str(b.name, 512).toLowerCase();
  const category = str(b.category, 20).toUpperCase();
  const language = str(b.language, 10);
  const header = str(b.header, 60);
  const body = str(b.body, 1024);
  const footer = str(b.footer, 60);
  if (!NAME_RE.test(name)) throw new CrmError(400, 'O nome do modelo usa só letras minúsculas, números e _ (ex: boas_vindas).');
  if (!CATEGORIES.includes(category)) throw new CrmError(400, 'Escolha a categoria: Marketing ou Utilidade.');
  if (!LANGUAGES.includes(language)) throw new CrmError(400, 'Escolha o idioma do modelo.');
  if (!body) throw new CrmError(400, 'Escreva o texto da mensagem.');
  if (/\{\{/.test(header) || /\{\{/.test(footer)) throw new CrmError(400, 'Variáveis {{1}} só no texto da mensagem.');
  const vars = variablesOf(body);
  if (vars.length && vars.some((n, i) => n !== i + 1)) throw new CrmError(400, 'As variáveis precisam seguir a ordem {{1}}, {{2}}, {{3}}...');
  const examples = Array.isArray(b.examples) ? b.examples.map((e) => str(e, 200)) : [];
  if (vars.length && (examples.length < vars.length || examples.slice(0, vars.length).some((e) => !e))) {
    throw new CrmError(400, 'Dê um exemplo para cada variável ({{1}}, {{2}}...). A Meta exige isso para analisar o modelo.');
  }
  const components = [];
  if (header) components.push({ type: 'HEADER', format: 'TEXT', text: header });
  const bodyComp = { type: 'BODY', text: body };
  if (vars.length) bodyComp.example = { body_text: [examples.slice(0, vars.length)] };
  components.push(bodyComp);
  if (footer) components.push({ type: 'FOOTER', text: footer });
  return { name, category, language, components };
}

// Formato único para o painel, venha da Meta ou do modo de teste.
function present(t) {
  const comps = Array.isArray(t.components) ? t.components : [];
  const get = (type) => comps.find((c) => String(c.type).toUpperCase() === type) || {};
  return {
    id: String(t.id || ''),
    name: t.name || '',
    status: String(t.status || 'PENDING').toUpperCase(),
    category: String(t.category || '').toUpperCase(),
    language: t.language || '',
    header: get('HEADER').text || null,
    body: get('BODY').text || '',
    footer: get('FOOTER').text || null,
    rejectedReason: t.rejected_reason && t.rejected_reason !== 'NONE' ? t.rejected_reason : null,
    createdAt: t.createdAt || null,
  };
}

async function wabaOf(clientId) {
  const settings = await crm.getSettings(clientId);
  const wa = settings.whatsapp || {};
  if (!wa.wabaId || wa.disconnected) throw new CrmError(400, 'Conecte o WhatsApp deste CRM para usar modelos de mensagem.');
  const token = waToken.tokenFor(wa);
  if (!token) throw new CrmError(503, 'O WhatsApp ainda não foi configurado no servidor.');
  return { waba: wa.wabaId, token };
}

async function graph(method, path, body, token) {
  const res = await fetch(`https://graph.facebook.com/${graphVersion()}/${path}`, {
    method,
    headers: { Authorization: `Bearer ${token || config.whatsapp.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok && !(data && data.error), status: res.status, data };
}

function metaRefused(step, r) {
  const e = (r.data && r.data.error) || {};
  console.warn(`WhatsApp modelos: ${step} recusado`, e.code || r.status, e.error_user_msg || e.message || '');
  const userMsg = e.error_user_msg || e.error_user_title;
  throw new CrmError(502, userMsg ? `A Meta recusou: ${String(userMsg).slice(0, 200)}` : 'A Meta recusou o pedido. Confira os dados e tente de novo.');
}

async function listTemplates(clientId) {
  if (isMock()) {
    const saved = (await crmStore.getSettings(clientId)) || {};
    const list = Array.isArray(saved.waTemplates) ? saved.waTemplates : [];
    return list.slice().reverse().map(present);
  }
  const { waba, token } = await wabaOf(clientId);
  const r = await graph('GET', `${encodeURIComponent(waba)}/message_templates?fields=id,name,status,category,language,components,rejected_reason&limit=100`, null, token);
  if (!r.ok) metaRefused('lista', r);
  return (Array.isArray(r.data && r.data.data) ? r.data.data : []).map(present);
}

async function createTemplate(clientId, input) {
  const t = validate(input);
  if (isMock()) {
    const saved = (await crmStore.getSettings(clientId)) || {};
    const list = Array.isArray(saved.waTemplates) ? saved.waTemplates : [];
    if (list.some((x) => x.name === t.name && x.language === t.language)) throw new CrmError(409, 'Já existe um modelo com esse nome e idioma.');
    const row = { id: `mock_${uid()}`, ...t, status: 'PENDING', createdAt: nowIso() };
    saved.waTemplates = [...list, row].slice(-200);
    await crmStore.saveSettings(clientId, saved);
    return present(row);
  }
  const { waba, token } = await wabaOf(clientId);
  const r = await graph('POST', `${encodeURIComponent(waba)}/message_templates`, t, token);
  if (!r.ok) metaRefused('criação', r);
  return present({ ...t, id: r.data.id, status: r.data.status || 'PENDING', category: r.data.category || t.category, createdAt: nowIso() });
}

module.exports = { listTemplates, createTemplate, validate, variablesOf, CATEGORIES, LANGUAGES };
