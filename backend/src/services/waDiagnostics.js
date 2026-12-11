const config = require('../config');
const crmStore = require('../data/crmStore');

/**
 * Diagnóstico do token do WhatsApp do servidor (WHATSAPP_TOKEN) para um
 * WABA e um número. Só leitura na Meta. Devolve só sim/não, tipo do token,
 * validade, permissões e códigos de erro da Meta. O token nunca sai daqui.
 * Usado pelos agentes (rota /api/agentes/whatsapp/diagnostico).
 */

function graphVersion() {
  return config.whatsapp.apiVersion || config.meta.apiVersion || 'v23.0';
}

async function get(path, token, fetchImpl) {
  try {
    const res = await fetchImpl(`https://graph.facebook.com/${graphVersion()}/${path}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const data = await res.json().catch(() => ({}));
    const err = data && data.error;
    return { ok: res.ok && !err, status: res.status, data, errorCode: err ? (err.code || res.status) : null, errorSubcode: err ? (err.error_subcode || null) : null };
  } catch (e) {
    return { ok: false, status: 0, data: {}, errorCode: 'network', errorSubcode: null };
  }
}

const digits = (v) => String(v || '').replace(/\D/g, '').slice(0, 32);

async function diagnose({ wabaId, phoneNumberId } = {}, deps = {}) {
  const fetchImpl = deps.fetch || fetch;
  const token = deps.token !== undefined ? deps.token : config.whatsapp.token;
  const appId = deps.appId !== undefined ? deps.appId : config.meta.appId;
  const appSecret = deps.appSecret !== undefined ? deps.appSecret : config.meta.appSecret;
  const waba = digits(wabaId);
  const phone = digits(phoneNumberId);
  const out = {
    tokenConfigured: !!token,
    appConfigured: !!(appId && appSecret),
    mockData: !!config.useMockData,
    wabaId: waba || null,
    phoneNumberId: phone || null,
    token: null,
    checks: {},
    phoneMappedToClient: null,
  };
  if (phone) {
    try { out.phoneMappedToClient = await (deps.clientIdForPhoneNumber || crmStore.clientIdForPhoneNumber)(phone); } catch (e) { out.phoneMappedToClient = 'erro'; }
  }
  if (!token) return out;

  if (appId && appSecret) {
    const r = await get(`debug_token?input_token=${encodeURIComponent(token)}`, `${appId}|${appSecret}`, fetchImpl);
    const d = (r.data && r.data.data) || {};
    const granular = Array.isArray(d.granular_scopes) ? d.granular_scopes : [];
    const targetsOf = (scope) => {
      const g = granular.find((x) => x.scope === scope);
      if (!g) return null;
      return Array.isArray(g.target_ids) ? g.target_ids.map(String) : 'all';
    };
    const mgmt = targetsOf('whatsapp_business_management');
    const msg = targetsOf('whatsapp_business_messaging');
    out.token = {
      readable: r.ok,
      errorCode: r.errorCode,
      valid: d.is_valid === true,
      type: d.type || null,
      sameApp: d.app_id ? String(d.app_id) === String(appId) : null,
      expiresAt: d.expires_at === 0 ? 'nunca' : (d.expires_at ? new Date(d.expires_at * 1000).toISOString() : null),
      dataAccessExpiresAt: d.data_access_expires_at ? new Date(d.data_access_expires_at * 1000).toISOString() : null,
      scopes: Array.isArray(d.scopes) ? d.scopes.filter((s) => /^[a-z_]+$/.test(s)) : [],
      managementCoversWaba: mgmt === null ? false : (mgmt === 'all' ? true : (waba ? mgmt.includes(waba) : null)),
      messagingCoversWaba: msg === null ? false : (msg === 'all' ? true : (waba ? msg.includes(waba) : null)),
    };
  }

  if (waba) {
    const w = await get(`${waba}?fields=id,name`, token, fetchImpl);
    out.checks.wabaReadable = { ok: w.ok, errorCode: w.errorCode, errorSubcode: w.errorSubcode, name: w.ok ? String(w.data.name || '').slice(0, 80) : null };
    const p = await get(`${waba}/phone_numbers?fields=id,display_phone_number&limit=50`, token, fetchImpl);
    const rows = p.ok && Array.isArray(p.data.data) ? p.data.data : [];
    out.checks.wabaPhones = { ok: p.ok, errorCode: p.errorCode, count: rows.length, containsPhone: phone ? rows.some((x) => String(x.id) === phone) : null };
    const s = await get(`${waba}/subscribed_apps`, token, fetchImpl);
    const apps = s.ok && Array.isArray(s.data.data) ? s.data.data : [];
    out.checks.appSubscribed = {
      ok: s.ok, errorCode: s.errorCode,
      subscribed: s.ok ? apps.some((a) => String((a.whatsapp_business_api_data || a).id || '') === String(appId)) : null,
      count: apps.length,
    };
    const t = await get(`${waba}/message_templates?fields=id,name,status&limit=5`, token, fetchImpl);
    out.checks.templatesReadable = { ok: t.ok, errorCode: t.errorCode, count: t.ok && Array.isArray(t.data.data) ? t.data.data.length : null };
  }
  if (phone) {
    const n = await get(`${phone}?fields=id,display_phone_number,verified_name,quality_rating`, token, fetchImpl);
    out.checks.phoneReadable = { ok: n.ok, errorCode: n.errorCode, errorSubcode: n.errorSubcode, displayPhone: n.ok ? String(n.data.display_phone_number || '').slice(0, 40) : null };
  }
  return out;
}

module.exports = { diagnose };
