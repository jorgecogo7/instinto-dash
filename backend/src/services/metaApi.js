/**
 * Chamadas à Marketing API da Meta usadas para CRIAR coisas (campanhas, imagens, vídeos).
 * O token do usuário de sistema vai só no cabeçalho Authorization e nunca em log ou resposta.
 * Erros chegam em português (ptBr) e levam `code` e `subcode` da Meta para quem chamou decidir.
 */
const config = require('../config');
const ptBr = require('../lib/ptBr');

const META_BASE = `https://graph.facebook.com/${config.campaigns.metaApiVersion}`;
// Envio de vídeo usa o endereço próprio da Meta para arquivos.
const META_VIDEO_BASE = `https://graph-video.facebook.com/${config.campaigns.metaApiVersion}`;
const TIMEOUT_MS = 30000;

function publishError(message, extra = {}) {
  const e = new Error(message);
  Object.assign(e, extra);
  return e;
}

/**
 * opts.base: outro endereço (vídeo). opts.timeoutMs: prazo maior (envio de pedaços).
 * opts.file: { field, buffer, filename } manda como multipart (pedaço do vídeo).
 */
async function metaRequest(method, path, params = {}, opts = {}) {
  const url = new URL(`${opts.base || META_BASE}/${path}`);
  const req = { method, headers: { Authorization: `Bearer ${config.meta.systemUserToken}` }, signal: AbortSignal.timeout(opts.timeoutMs || TIMEOUT_MS) };
  const flat = Object.fromEntries(Object.entries(params).map(([k, v]) => [k, typeof v === 'object' ? JSON.stringify(v) : String(v)]));
  // Mensagens de erro da Meta em português.
  if (!flat.locale) flat.locale = 'pt_BR';
  if (method === 'GET') Object.entries(flat).forEach(([k, v]) => url.searchParams.set(k, v));
  else if (opts.file) {
    const form = new FormData();
    Object.entries(flat).forEach(([k, v]) => form.append(k, v));
    form.append(opts.file.field, new Blob([opts.file.buffer]), opts.file.filename || 'arquivo');
    req.body = form;
  } else { req.body = new URLSearchParams(flat); }
  let res;
  try { res = await fetch(url, req); } catch (err) {
    const timeout = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
    throw publishError(timeout ? 'Meta: a Meta demorou demais para responder. Tente de novo em instantes.' : 'Meta: não consegui falar com a Meta agora. Tente de novo em instantes.', { transient: true });
  }
  let json;
  try { json = await res.json(); } catch (_) { throw new Error(`A Meta respondeu algo inesperado (HTTP ${res.status}).`); }
  if (!res.ok || json.error) {
    const e = json.error || {};
    // error_user_msg costuma explicar o problema do jeito que o Gerenciador mostraria.
    const user = [e.error_user_title, e.error_user_msg].filter(Boolean).join(': ');
    const msg = ptBr.metaErrorPt({ ...e, raw: e.message || '' }) || user || `Erro ${res.status} na Meta.`;
    if (e.message) console.warn('Meta (campanhas):', e.code, String(e.message).slice(0, 300));
    let hint = '';
    if (e.code === 190) hint = ' (token inválido ou expirado)';
    else if ([10, 200, 294].includes(e.code)) hint = ' (o token não tem permissão de criar anúncios: falta ads_management ou acesso de gerenciar campanhas nessa conta)';
    throw publishError(`Meta: ${msg}${hint}`, { raw: e.message || '', code: e.code, subcode: e.error_subcode, errorData: e.error_data, transient: !!e.is_transient });
  }
  return json;
}

module.exports = { metaRequest, publishError, META_BASE, META_VIDEO_BASE, TIMEOUT_MS };
