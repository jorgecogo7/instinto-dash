const crypto = require('crypto');
const store = require('../data/clientHistoryStore');

/**
 * Uma entrada do histórico do cliente.
 * platform: meta | google | gtm | outro
 * type: orcamento | campanha | publico | criativo | palavra-chave | configuracao | outro
 * O horário gravado é UTC (ISO). A tela e a API também devolvem o relógio
 * de Brasília (America/Sao_Paulo).
 */
const PLATFORM_LABEL = { meta: 'Meta', google: 'Google', gtm: 'GTM', outro: 'Outro' };
const TYPE_LABEL = {
  orcamento: 'Orçamento',
  campanha: 'Campanha',
  publico: 'Público',
  criativo: 'Criativo',
  'palavra-chave': 'Palavra-chave',
  configuracao: 'Configuração',
  outro: 'Outro',
};

const PLATFORM_IN = {
  meta: 'meta', facebook: 'meta', 'meta ads': 'meta',
  google: 'google', 'google ads': 'google',
  gtm: 'gtm', 'tag manager': 'gtm', 'google tag manager': 'gtm',
  outro: 'outro', other: 'outro',
};
const TYPE_IN = {
  orcamento: 'orcamento', budget: 'orcamento',
  campanha: 'campanha', campaign: 'campanha',
  publico: 'publico', audience: 'publico',
  criativo: 'criativo', creative: 'criativo',
  'palavra-chave': 'palavra-chave', 'palavra chave': 'palavra-chave', keyword: 'palavra-chave', 'palavras-chave': 'palavra-chave',
  configuracao: 'configuracao', config: 'configuracao',
  outro: 'outro', other: 'outro',
};

const AUTHOR_SYSTEM = 'Sistema';

function fold(value) {
  return String(value == null ? '' : value)
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ');
}

function cleanText(value, max) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .trim()
    .slice(0, max);
}

function tokenLeaked(text) {
  const secret = String(process.env.SID_AGENT_LOG_TOKEN || '').trim();
  if (secret.length < 8) return false;
  return String(text).includes(secret);
}

function formatBrasilia(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return new Intl.DateTimeFormat('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(d);
}

function parseLimit(value, fallback = 200) {
  if (value === undefined || value === null || value === '') return { limit: fallback };
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1 || Math.floor(n) !== n) {
    return { error: 'O limite precisa ser um número inteiro entre 1 e 500.' };
  }
  if (n > 500) return { error: 'O limite máximo é 500.' };
  return { limit: n };
}

function normalize(input, opts = {}) {
  const src = input || {};
  if (typeof src.author !== 'string') return { error: 'Informe o autor (por exemplo, Gestor Arvis ou Sistema).' };
  if (typeof src.platform !== 'string') return { error: 'Plataforma inválida. Use meta, google, gtm ou outro.' };
  if (typeof src.type !== 'string') return { error: 'Tipo inválido. Use orcamento, campanha, publico, criativo, palavra-chave, configuracao ou outro.' };
  if (typeof src.description !== 'string') return { error: 'Descreva o que foi feito.' };
  const author = cleanText(src.author.replace(/[\r\n]+/g, ' '), 80);
  if (author.length < 2) return { error: 'Informe o autor (por exemplo, Gestor Arvis ou Sistema).' };
  const platform = PLATFORM_IN[fold(src.platform)];
  if (!platform) return { error: 'Plataforma inválida. Use meta, google, gtm ou outro.' };
  const type = TYPE_IN[fold(src.type)];
  if (!type) return { error: 'Tipo inválido. Use orcamento, campanha, publico, criativo, palavra-chave, configuracao ou outro.' };
  let description = cleanText(src.description, opts.truncate ? 2000 : 4000);
  if (description.length < 3) return { error: 'Descreva o que foi feito.' };
  if (description.length > 2000) return { error: 'A descrição passa de 2000 caracteres.' };
  if (tokenLeaked(author) || tokenLeaked(description)) {
    return { error: 'O texto não pode incluir o token de acesso.' };
  }
  let at = new Date().toISOString();
  if (opts.keepAt && src.at && !Number.isNaN(Date.parse(src.at))) at = new Date(src.at).toISOString();
  let id = crypto.randomBytes(8).toString('hex');
  if (opts.keepId && typeof src.id === 'string' && /^[A-Za-z0-9_-]{4,40}$/.test(src.id)) id = src.id;
  return {
    entry: { id, at, author, platform, type, description },
  };
}

function present(entry) {
  return {
    id: entry.id,
    clientId: entry.clientId,
    at: entry.at,
    atBrasilia: formatBrasilia(entry.at),
    author: entry.author,
    platform: entry.platform,
    platformLabel: PLATFORM_LABEL[entry.platform] || 'Outro',
    type: entry.type,
    typeLabel: TYPE_LABEL[entry.type] || 'Outro',
    description: entry.description,
  };
}

function legacyFrom(account) {
  const log = Array.isArray(account && account.activityLog) ? account.activityLog : [];
  return log.map((entry, index) => {
    const description = cleanText(entry && (entry.description || entry.text), 2000);
    if (!entry || description.length < 1) return null;
    if (!entry.at || Number.isNaN(Date.parse(entry.at))) return null;
    const platform = PLATFORM_LABEL[entry.platform] ? entry.platform : 'outro';
    const type = TYPE_LABEL[entry.type] ? entry.type : 'outro';
    const id = typeof entry.id === 'string' && entry.id ? entry.id : `legado-${index}`;
    return {
      id,
      clientId: account.id,
      at: new Date(entry.at).toISOString(),
      author: cleanText(entry.author || 'JC', 80) || 'JC',
      platform,
      type,
      description,
    };
  }).filter(Boolean);
}

async function record(clientId, input, opts) {
  const norm = normalize(input, opts);
  if (norm.error) {
    const err = new Error(norm.error);
    err.status = 400;
    throw err;
  }
  if (!clientId) {
    const err = new Error('Cliente obrigatório.');
    err.status = 400;
    throw err;
  }
  norm.entry.clientId = String(clientId);
  await store.add(String(clientId), norm.entry);
  return norm.entry;
}

let warnedNoDb = false;
function recordSafe(clientId, input) {
  return record(clientId, input, { keepId: true, keepAt: !!(input && input.at), truncate: true }).catch((err) => {
    if (err && err.code === 'no_db') {
      if (!warnedNoDb) {
        warnedNoDb = true;
        console.error('Histórico do cliente: banco não configurado, a entrada não foi gravada.');
      }
      return null;
    }
    console.error('Histórico do cliente não gravou:', err && err.message);
    return null;
  });
}

function systemChange(clientId, input) {
  return recordSafe(clientId, { ...(input || {}), author: AUTHOR_SYSTEM });
}

async function listMerged(account, limitInput) {
  const parsed = parseLimit(limitInput, 200);
  if (parsed.error) {
    const err = new Error(parsed.error);
    err.status = 400;
    throw err;
  }
  let stored = [];
  try {
    stored = await store.list(account.id, 500);
  } catch (err) {
    if (!err || err.code !== 'no_db') throw err;
  }
  const ids = new Set(stored.map((entry) => entry.id));
  const legacy = legacyFrom(account).filter((entry) => !ids.has(entry.id));
  return [...stored, ...legacy]
    .sort((a, b) => String(b.at).localeCompare(String(a.at)))
    .slice(0, parsed.limit);
}

module.exports = {
  AUTHOR_SYSTEM,
  PLATFORM_LABEL,
  TYPE_LABEL,
  formatBrasilia,
  parseLimit,
  normalize,
  present,
  legacyFrom,
  record,
  recordSafe,
  systemChange,
  listMerged,
};
