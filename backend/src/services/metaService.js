const config = require('../config');
const extras = require('../lib/metaExtras');
const kpiPreference = require('../lib/kpiPreference');
const activeCreatives = require('../lib/activeCreatives');
const mockMeta = require('../data/mockMeta');
const cache = require('../lib/cache');
const period = require('../lib/period');
const mockMetaReport = require('../data/mockMetaReport');
const { CREATIVE_FIELDS, CREATIVE_PLAYBACK_FIELDS, pickCreativeMedia, clientCreative } = require('../lib/metaCreative');

// META_GRAPH_BASE existe só pra testes locais (servidor falso da Graph API).
// Em produção fica vazio e usa o endereço oficial da Meta.
const ptBr = require('../lib/ptBr');
const GRAPH_BASE = process.env.META_GRAPH_BASE || `https://graph.facebook.com/${config.meta.apiVersion}`;

const REQUEST_TIMEOUT_MS = 20000;
const DATE_PRESETS = new Set(['today', 'yesterday', 'last_7d', 'last_14d', 'last_30d', 'this_month', 'last_month']);

// Ações que contam como "resultado" para o cliente, em ordem de prioridade.
// Pega a primeira que existir na campanha — assim uma campanha de WhatsApp
// mostra conversas iniciadas e uma de loja mostra compras, sem somar as
// duas coisas diferentes no mesmo número.
const RESULT_ACTIONS = [
  'purchase',
  'omni_purchase',
  'offsite_conversion.fb_pixel_purchase',
  'lead',
  'offsite_conversion.fb_pixel_lead',
  'onsite_conversion.lead_grouped',
  'onsite_conversion.messaging_conversation_started_7d',
  'omni_complete_registration',
];

// Instant Form / lead de formulário. Ordem: o tipo mais específico primeiro,
// e só o primeiro com valor > 0 — a Meta repete o mesmo lead em mais de uma ação.
const LEAD_ACTIONS = [
  'onsite_conversion.lead_grouped',
  'lead',
  'offsite_conversion.fb_pixel_lead',
];

function resultActionsFor(preference) {
  return kpiPreference.normalize(preference) === 'leads' ? LEAD_ACTIONS : RESULT_ACTIONS;
}

// Aceita {from, to} no formato AAAA-MM-DD (from <= to). Qualquer outra coisa
// vira null e a consulta cai no período pronto.
function validRange(range) {
  if (!range || !range.from || !range.to) return null;
  const ok = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d));
  if (!ok(range.from) || !ok(range.to) || range.from > range.to) return null;
  return { since: range.from, until: range.to };
}

function hasRealCredentials() {
  return !config.useMockData && Boolean(config.meta.systemUserToken);
}

function normalizeAdAccountId(id) {
  const clean = String(id || '').trim();
  if (!clean) return '';
  return clean.startsWith('act_') ? clean : `act_${clean.replace(/\D/g, '')}`;
}

// Traduz os erros mais comuns da Graph API pra algo que o dono da agência
// entende e sabe o que fazer — em vez de despejar o JSON cru da Meta.
function friendlyError(err) {
  const code = err.code;
  if (code === 190) return 'O token da Meta é inválido ou expirou. Gere um novo token do usuário do sistema e atualize META_SYSTEM_USER_TOKEN.';
  if (code === 100 && /does not exist|cannot be loaded|nonexisting field/i.test(err.message)) {
    return 'A Meta não encontrou essa conta de anúncios, ou ela não foi atribuída ao usuário do sistema "Dash Instinto Backend". Confira o ID e, no Gerenciador de Negócios > Contas > Contas de anúncios, atribua a conta a ele.';
  }
  if (code === 10 || code === 200 || code === 294) {
    return 'O usuário do sistema "Dash Instinto Backend" não tem permissão nessa conta de anúncios. No Gerenciador de Negócios > Contas > Contas de anúncios, abra a conta > Atribuir pessoas e dê acesso a ele.';
  }
  if ([4, 17, 32, 613, 80000, 80004].includes(code)) {
    return 'A Meta limitou as consultas por excesso de requisições. Tente de novo em alguns minutos.';
  }
  // Qualquer outro erro: nunca devolve o texto cru em inglês para a tela.
  return ptBr.metaErrorPt(err);
}

async function graphGet(path, params = {}) {
  const url = new URL(path.startsWith('http') ? path : `${GRAPH_BASE}/${path}`);
  Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
  // Mensagens de erro da Meta (error_user_msg) em português.
  if (!url.searchParams.has('locale')) url.searchParams.set('locale', 'pt_BR');
  // O token vai no cabeçalho, nunca na URL — URL costuma parar em logs.
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${config.meta.systemUserToken}` },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  let json;
  try {
    json = await res.json();
  } catch (e) {
    throw new Error(`A Meta respondeu algo inesperado (HTTP ${res.status}).`);
  }

  if (!res.ok || json.error) {
    const e = json.error || {};
    const err = new Error(e.message || `Erro ${res.status} na Graph API.`);
    err.code = e.code;
    err.raw = e.message || '';
    err.error_user_title = e.error_user_title;
    err.error_user_msg = e.error_user_msg;
    const fe = new Error(friendlyError(err));
    fe.code = e.code; fe.raw = e.message || '';
    throw fe;
  }
  return json;
}

// Percorre as páginas de uma lista da Graph API (até um teto de segurança).
async function graphGetAll(path, params = {}, maxPages = 5) {
  let json = await graphGet(path, params);
  const items = [...(json.data || [])];
  let pages = 1;
  while (json.paging && json.paging.next && pages < maxPages) {
    json = await graphGet(json.paging.next);
    items.push(...(json.data || []));
    pages += 1;
  }
  return items;
}

function num(v) {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : 0;
}

function pickResults(actions, preference) {
  return pickResult(actions, preference).value;
}

function mapInsights(node, preference) {
  const row = node && node.insights && node.insights.data && node.insights.data[0];
  if (!row) return { spend: 0, ctr: 0, cpc: 0, conversions: 0 };
  return {
    spend: num(row.spend),
    ctr: num(row.ctr),
    cpc: num(row.cpc),
    conversions: pickResults(row.actions, preference),
  };
}

// Converte a resposta da Graph API (campaigns > adsets > ads, insights em
// `insights.data[0]`) pro formato que a tela já espera (o mesmo do mockMeta).
function mapMetaResponse(campaigns, preference) {
  return campaigns.map((c) => ({
    id: c.id,
    name: c.name,
    objective: c.objective,
    status: c.effective_status || c.status,
    insights: mapInsights(c, preference),
    adsets: ((c.adsets && c.adsets.data) || []).map((s) => ({
      id: s.id,
      name: s.name,
      ads: ((s.ads && s.ads.data) || []).map((a) => ({
        id: a.id,
        name: a.name,
        insights: mapInsights(a, preference),
      })),
    })),
  }));
}

// Miniaturas dos criativos (imagem/vídeo do anúncio). Vem de uma consulta à
// parte e é "melhor esforço": se a Meta recusar ou falhar, o relatório continua
// funcionando, só que sem as imagens.
// O publisher do Gerenciar e o graphGet daqui falam a mesma Graph API.
function graphPublisher() {
  return {
    async metaRequest(_method, graphPath, params = {}) {
      const flat = {};
      Object.entries(params).forEach(([k, v]) => {
        if (v == null) return;
        flat[k] = typeof v === 'object' ? JSON.stringify(v) : String(v);
      });
      const p = graphPath ? String(graphPath).replace(/^\//, '') : '';
      return graphGet(p, flat);
    },
  };
}

async function fetchCreativeThumbs(accountId, opts = {}) {
  const cacheKey = `meta:thumbs:${accountId}`;
  const cached = opts.fresh ? null : cache.get(cacheKey);
  if (cached) return cached;

  // Inclui em análise e com problema pra saber quem ainda pode veicular.
  // DELETED fica de fora: volume alto, e anúncio sem status conhecido sai da
  // lista quando a opção "só ativos" está ligada.
  const statuses = JSON.stringify([
    'ACTIVE', 'PAUSED', 'CAMPAIGN_PAUSED', 'ADSET_PAUSED', 'ARCHIVED',
    'IN_PROCESS', 'PENDING_REVIEW', 'PREAPPROVED', 'WITH_ISSUES',
    'DISAPPROVED', 'PENDING_BILLING_INFO',
  ]);
  // Primeiro tenta o criativo completo: thumbnail_url sozinho costuma vir
  // pequeno ou preto em vídeo, criativo dinâmico e anúncio de publicação.
  // O primeiro conjunto inclui os campos da prévia (vídeo e cards). Se a Meta
  // recusar, cai no que já servia para a miniatura.
  // Pais (campanha e conjunto) são extra: se a Meta recusar, o próximo
  // conjunto ainda traz o effective_status do anúncio, que já reflete pausa
  // de campanha ou de conjunto.
  const attempts = [
    { fields: `effective_status,campaign{effective_status},adset{effective_status},creative.thumbnail_width(600).thumbnail_height(600){${CREATIVE_PLAYBACK_FIELDS}}`, playback: true },
    { fields: `effective_status,creative.thumbnail_width(600).thumbnail_height(600){${CREATIVE_PLAYBACK_FIELDS}}`, playback: true },
    { fields: `effective_status,creative.thumbnail_width(480).thumbnail_height(480){${CREATIVE_FIELDS}}`, playback: true },
    { fields: 'effective_status,creative.thumbnail_width(480).thumbnail_height(480){thumbnail_url,image_url}', playback: false },
    { fields: 'effective_status,creative{thumbnail_url,image_url}', playback: false },
  ];
  let ads = null;
  let playback = false;
  for (const attempt of attempts) {
    try {
      ads = await graphGetAll(`${accountId}/ads`, { fields: attempt.fields, limit: '100', effective_status: statuses }, 10);
      playback = attempt.playback;
      break;
    } catch (e) {
      console.warn('Meta: não consegui buscar miniaturas dos criativos:', e.message);
    }
  }
  const map = {};
  const statusMap = {};
  const media = {};
  let lookups = null;
  if (playback && ads && ads.length) {
    try {
      const { metaLookups } = require('./adStatusMetrics');
      lookups = await metaLookups(graphPublisher(), accountId, ads.map((a) => a.creative).filter(Boolean), 'Anúncios');
    } catch (e) {
      console.warn('Anúncios: prévia de vídeo/carrossel incompleta:', e.message);
    }
  }
  (ads || []).forEach((a) => {
    const c = a.creative || {};
    const picked = pickCreativeMedia(c, lookups || undefined);
    const url = (picked && picked.imageUrl) || c.image_url || c.thumbnail_url;
    if (a.id && url) map[a.id] = url;
    if (a.id && a.effective_status) {
      statusMap[a.id] = {
        status: a.effective_status,
        campaignStatus: (a.campaign && (a.campaign.effective_status || a.campaign.status)) || null,
        adsetStatus: (a.adset && (a.adset.effective_status || a.adset.status)) || null,
      };
    }
    const play = a.id && picked ? clientCreative(picked) : null;
    if (play) media[a.id] = play;
  });
  // Status e prévia ficam fora da enumeração: quem só lê a miniatura continua
  // recebendo adId -> url.
  Object.defineProperty(map, '__status', { value: statusMap, enumerable: false });
  Object.defineProperty(map, '__media', { value: media, enumerable: false });
  cache.set(cacheKey, map, ads ? 60 * 30 : 120);
  return map;
}

function statusInfo(raw) {
  if (!raw) return null;
  if (typeof raw === 'string') return { status: raw, campaignStatus: null, adsetStatus: null };
  return raw;
}

function attachThumbs(campaigns, thumbs) {
  const statusMap = (thumbs && thumbs.__status) || {};
  campaigns.forEach((c) => c.adsets.forEach((s) => s.ads.forEach((a) => {
    if (thumbs[a.id]) a.thumbnailUrl = thumbs[a.id];
    const info = statusInfo(statusMap[a.id]);
    const adStatus = (info && info.status) || a.status || null;
    if (adStatus) a.status = adStatus;
    // listed serve à tela Meta Ads (campanha expandida e tabela de criativos).
    // O investimento da campanha não usa esse campo.
    a.listed = activeCreatives.metaListed({
      status: adStatus,
      campaignStatus: (info && info.campaignStatus) || c.status,
      adsetStatus: (info && info.adsetStatus) || s.status || null,
    });
  })));
  return campaigns;
}

/**
 * Retorna campanhas > conjuntos de anúncios > anúncios com insights,
 * para uma conta de anúncios (act_...) específica de um cliente.
 *
 * Sem token (ou com USE_MOCK_DATA=true): devolve os dados de exemplo.
 * Com token: consulta a Graph API de verdade. `datePreset` aceita
 * today, yesterday, last_7d, last_14d, last_30d (padrão), this_month, last_month.
 * Se `range` ({from, to} em AAAA-MM-DD) vier, ele tem prioridade sobre o período pronto.
 * `opts.force` ignora o cache (usado pela sincronização, que precisa de dado fresco).
 */
async function getCampaignsWithAds(adAccountId, datePreset = 'last_30d', range = null, opts = {}) {
  const preset = DATE_PRESETS.has(datePreset) ? datePreset : 'last_30d';
  const customRange = validRange(range);
  const periodKey = customRange ? `${customRange.since}_${customRange.until}` : preset;
  const accountId = normalizeAdAccountId(adAccountId);
  const preference = kpiPreference.normalize(opts.kpiPreference) || 'auto';
  const cacheKey = `meta:campaigns:${accountId || 'mock'}:${periodKey}:${preference}`;
  const cached = opts.force ? null : cache.get(cacheKey);
  if (cached) return cached;

  let result;

  if (!hasRealCredentials()) {
    result = mockMeta.campaigns;
  } else {
    if (!accountId) throw new Error('Este cliente ainda não tem um ID de conta de anúncios da Meta.');

    // Período: datas exatas (from/to) quando informadas; senão um período pronto.
    const period = customRange
      ? `time_range(${JSON.stringify(customRange)})`
      : `date_preset(${preset})`;
    const insightFields = `insights.${period}{spend,ctr,cpc,actions}`;
    const fields = [
      'name', 'objective', 'status', 'effective_status',
      insightFields,
      `adsets.limit(50){name,${insightFields},ads.limit(50){name,${insightFields}}}`,
    ].join(',');

    const campaigns = await graphGetAll(`${accountId}/campaigns`, {
      fields,
      limit: '50',
      // Só campanhas que ainda importam pro relatório (não arquivadas/apagadas).
      effective_status: JSON.stringify(['ACTIVE', 'PAUSED', 'CAMPAIGN_PAUSED', 'ADSET_PAUSED', 'IN_PROCESS', 'WITH_ISSUES']),
    });
    result = mapMetaResponse(campaigns, preference);
    attachThumbs(result, await fetchCreativeThumbs(accountId));
  }

  cache.set(cacheKey, result, 60 * 5); // 5 min — evita bater na API a cada refresh de tela
  return result;
}

/**
 * Confirma de verdade que o usuário do sistema enxerga essa conta de
 * anúncios. Devolve nome, moeda e se a conta está ativa. Sem token
 * configurado, devolve null (quem chama decide marcar como "pendente").
 */
async function verifyAdAccount(adAccountId) {
  if (!hasRealCredentials()) return null;
  const accountId = normalizeAdAccountId(adAccountId);
  if (!accountId) throw new Error('Informe o ID da conta de anúncios.');

  const json = await graphGet(accountId, { fields: 'name,account_status,currency,business_name' });
  return {
    id: json.id || accountId,
    name: json.name || json.business_name || accountId,
    currency: json.currency || 'BRL',
    active: json.account_status === 1,
  };
}


/* ===================== Relatório completo da conta ===================== */

// Nome amigável do tipo de resultado (o que aparece embaixo do número).
const RESULT_LABELS = {
  purchase: 'Compras',
  omni_purchase: 'Compras',
  'offsite_conversion.fb_pixel_purchase': 'Compras',
  lead: 'Leads',
  'offsite_conversion.fb_pixel_lead': 'Leads no site',
  'onsite_conversion.lead_grouped': 'Leads (formulário)',
  'onsite_conversion.messaging_conversation_started_7d': 'Conversas iniciadas',
  omni_complete_registration: 'Cadastros',
};

function pickResult(actions, preference) {
  const leads = kpiPreference.normalize(preference) === 'leads';
  const order = leads ? LEAD_ACTIONS : RESULT_ACTIONS;
  if (!Array.isArray(actions)) {
    return leads ? { type: 'onsite_conversion.lead_grouped', value: 0 } : { type: null, value: 0 };
  }
  // Formulário: ignora conversa e compra. Se a Meta manda o mesmo lead em
  // mais de uma ação, fica a primeira com valor — não soma as duas.
  // Sem nenhum lead no período, o resultado continua sendo o formulário (0),
  // e não a conversa de uma campanha antiga de WhatsApp.
  if (leads) {
    let zero = null;
    for (const type of order) {
      const found = actions.find((a) => a.action_type === type);
      if (!found) continue;
      const value = Math.round(num(found.value));
      if (value > 0) return { type, value };
      if (!zero) zero = { type, value: 0 };
    }
    return zero || { type: 'onsite_conversion.lead_grouped', value: 0 };
  }
  for (const type of order) {
    const found = actions.find((a) => a.action_type === type);
    if (found) return { type, value: Math.round(num(found.value)) };
  }
  return { type: null, value: 0 };
}

function actionValue(actions, type) {
  if (!Array.isArray(actions)) return 0;
  const found = actions.find((a) => a.action_type === type);
  return found ? num(found.value) : 0;
}

function sumActions(list) {
  return Array.isArray(list) ? list.reduce((s, a) => s + num(a.value), 0) : 0;
}

// Métricas derivadas a partir dos números absolutos (nunca média de médias).
function derive(t) {
  return {
    ...t,
    ...extras.deriveExtras(t),
    ctr: t.impressions > 0 ? (t.clicks / t.impressions) * 100 : 0,
    cpc: t.clicks > 0 ? t.spend / t.clicks : 0,
    cpm: t.impressions > 0 ? (t.spend / t.impressions) * 1000 : 0,
    frequency: t.reach > 0 ? t.impressions / t.reach : 0,
    costPerResult: t.results > 0 ? t.spend / t.results : 0,
    linkCtr: t.impressions > 0 ? ((t.linkClicks || 0) / t.impressions) * 100 : 0,
    costPerLinkClick: t.linkClicks > 0 ? t.spend / t.linkClicks : 0,
  };
}

const AD_FIELDS = [
  'ad_id', 'ad_name', 'adset_name', 'campaign_name', 'campaign_id',
  'spend', 'impressions', 'reach', 'frequency', 'clicks', 'inline_link_clicks',
  'ctr', 'cpc', 'cpm', 'actions', 'action_values', 'video_p25_watched_actions',
].join(',');
const ACCOUNT_FIELDS = 'spend,impressions,reach,frequency,clicks,inline_link_clicks,actions,action_values';

function insightsParams(range, extra = {}) {
  return {
    time_range: JSON.stringify({ since: range.from, until: range.to }),
    limit: '500',
    ...extra,
  };
}

function mapAdRow(r, preference) {
  const res = pickResult(r.actions, preference);
  const spend = num(r.spend);
  const impressions = num(r.impressions);
  const clicks = num(r.clicks);
  return {
    id: r.ad_id,
    name: r.ad_name,
    adset: r.adset_name,
    campaign: r.campaign_name,
    campaignId: r.campaign_id,
    spend,
    impressions,
    reach: num(r.reach),
    frequency: num(r.frequency),
    clicks,
    linkClicks: num(r.inline_link_clicks),
    ctr: num(r.ctr),
    cpc: num(r.cpc),
    cpm: num(r.cpm),
    results: res.value,
    resultType: res.type,
    resultLabel: res.type ? RESULT_LABELS[res.type] : null,
    costPerResult: res.value > 0 ? spend / res.value : 0,
    engagement: Math.round(actionValue(r.actions, 'post_engagement')),
    video25: Math.round(sumActions(r.video_p25_watched_actions)),
    ...(() => { const x = extras.extrasFromActions(r.actions, r.action_values); return { ...x, ...extras.deriveExtras({ ...x, spend }) }; })(),
  };
}

function totalsFrom(accountRow, adRows) {
  const a = accountRow || {};
  return derive({
    spend: num(a.spend),
    impressions: num(a.impressions),
    reach: num(a.reach),
    clicks: num(a.clicks),
    linkClicks: num(a.inline_link_clicks),
    // Resultados = soma do resultado de cada anúncio (cada um no seu tipo),
    // pra bater com a tabela de anúncios.
    results: adRows.reduce((s, r) => s + r.results, 0),
    engagement: Math.round(actionValue(a.actions, 'post_engagement')),
    video25: adRows.reduce((s, r) => s + (r.video25 || 0), 0),
    ...extras.extrasFromActions(a.actions, a.action_values),
  });
}

// Rótulo do resultado da conta: se todos os anúncios usam o mesmo tipo,
// usa o nome dele (ex: "Conversas iniciadas"); se mistura, "Resultados".
function accountResultLabel(adRows, preference) {
  const labels = new Set(adRows.filter((r) => r.results > 0 && r.resultLabel).map((r) => r.resultLabel));
  if (labels.size === 1) return [...labels][0];
  if (kpiPreference.normalize(preference) === 'leads') return labels.size ? 'Leads' : 'Leads (formulário)';
  return 'Resultados';
}

// Rótulos dos posicionamentos (publisher_platform + platform_position).
const PLATFORM_LABELS = { facebook: 'Facebook', instagram: 'Instagram', audience_network: 'Audience Network', messenger: 'Messenger', threads: 'Threads' };
const POSITION_LABELS = {
  feed: 'Feed', story: 'Stories', instagram_stories: 'Stories', facebook_stories: 'Stories',
  reels: 'Reels', instagram_reels: 'Reels', facebook_reels: 'Reels', facebook_reels_overlay: 'Reels (sobreposição)',
  marketplace: 'Marketplace', video_feeds: 'Feed de vídeos', search: 'Resultados de busca', instream_video: 'Vídeo in-stream',
  right_hand_column: 'Coluna da direita', instagram_explore: 'Explorar', instagram_explore_grid_home: 'Explorar (grade)',
  instagram_profile_feed: 'Feed do perfil', profile_feed: 'Feed do perfil', messenger_inbox: 'Caixa de entrada',
  messenger_stories: 'Stories', an_classic: 'Apps e sites', rewarded_video: 'Vídeo premiado', notification: 'Notificações',
};
const GENDER_LABELS = { female: 'Feminino', male: 'Masculino', unknown: 'Não informado' };

function mapBreakdownRows(rows, labelFn, preference) {
  const map = {};
  rows.forEach((r) => {
    const label = labelFn(r);
    const e = map[label] || (map[label] = { label, spend: 0, impressions: 0, clicks: 0, linkClicks: 0, reach: 0, results: 0 });
    e.spend += num(r.spend);
    e.impressions += num(r.impressions);
    e.clicks += num(r.clicks);
    e.linkClicks += num(r.inline_link_clicks);
    e.reach += num(r.reach);
    e.results += pickResult(r.actions, preference).value;
  });
  return Object.values(map).map((e) => derive(e)).sort((a, b) => b.spend - a.spend);
}

async function fetchBreakdowns(accountId, range, preference) {
  const fields = 'spend,impressions,clicks,inline_link_clicks,reach,actions';
  const get = async (breakdowns) => {
    try {
      return await graphGetAll(`${accountId}/insights`, insightsParams(range, { fields, breakdowns }), 5);
    } catch (e) {
      console.warn(`Meta: detalhamento por ${breakdowns} indisponível:`, e.message);
      return [];
    }
  };
  const [ageGender, placement, region] = await Promise.all([
    get('age,gender'), get('publisher_platform,platform_position'), get('region'),
  ]);
  return {
    ageGender: ageGender.map((r) => ({
      age: r.age, gender: GENDER_LABELS[r.gender] || r.gender,
      spend: num(r.spend), impressions: num(r.impressions), clicks: num(r.clicks), results: pickResult(r.actions, preference).value,
    })),
    gender: mapBreakdownRows(ageGender, (r) => GENDER_LABELS[r.gender] || r.gender, preference),
    age: mapBreakdownRows(ageGender, (r) => r.age, preference).sort((a, b) => String(a.label).localeCompare(String(b.label))),
    placements: mapBreakdownRows(placement, (r) => `${PLATFORM_LABELS[r.publisher_platform] || r.publisher_platform} · ${POSITION_LABELS[r.platform_position] || r.platform_position}`, preference),
    platforms: mapBreakdownRows(placement, (r) => PLATFORM_LABELS[r.publisher_platform] || r.publisher_platform, preference),
    regions: mapBreakdownRows(region, (r) => r.region || 'Desconhecida', preference).slice(0, 15),
  };
}

async function fetchRealReport(accountId, range, opts = {}) {
  const preference = kpiPreference.normalize(opts.kpiPreference) || 'auto';
  const prev = period.previousRange(range);
  const [accCur, accPrev, adsCur, adsPrev, adsDaily, thumbs, breakdowns] = await Promise.all([
    graphGetAll(`${accountId}/insights`, insightsParams(range, { fields: ACCOUNT_FIELDS })),
    graphGetAll(`${accountId}/insights`, insightsParams(prev, { fields: ACCOUNT_FIELDS })),
    graphGetAll(`${accountId}/insights`, insightsParams(range, { level: 'ad', fields: AD_FIELDS }), 10),
    graphGetAll(`${accountId}/insights`, insightsParams(prev, { level: 'ad', fields: 'ad_id,spend,actions,action_values' }), 10),
    graphGetAll(`${accountId}/insights`, insightsParams(range, {
      level: 'ad', time_increment: '1', fields: 'ad_id,spend,impressions,clicks,actions',
    }), 20),
    fetchCreativeThumbs(accountId, { fresh: !!opts.fresh }),
    fetchBreakdowns(accountId, range, preference),
  ]);

  const ads = adsCur.map((r) => mapAdRow(r, preference)).filter((a) => a.spend > 0);
  const statusMap = thumbs.__status || {};
  const media = thumbs.__media || {};
  ads.forEach((a) => {
    if (thumbs[a.id]) a.thumbnailUrl = thumbs[a.id];
    const info = statusInfo(statusMap[a.id]);
    if (info && info.status) a.status = info.status;
    if (info && info.campaignStatus) a.campaignStatus = info.campaignStatus;
    if (info && info.adsetStatus) a.adsetStatus = info.adsetStatus;
    if (media[a.id]) a.creative = media[a.id];
  });
  ads.sort((x, y) => (y.results - x.results) || (y.spend - x.spend));

  const prevAds = adsPrev.map((r) => mapAdRow(r, preference));
  const totals = totalsFrom(accCur[0], ads);
  const previousTotals = totalsFrom(accPrev[0], prevAds);

  // Série diária: soma das linhas anúncio×dia (resultado de cada anúncio no
  // tipo dele), preenchendo com zero os dias sem veiculação.
  const byDay = {};
  period.eachDay(range).forEach((d) => { byDay[d] = { date: d, spend: 0, impressions: 0, clicks: 0, results: 0 }; });
  adsDaily.forEach((r) => {
    const d = byDay[r.date_start];
    if (!d) return;
    d.spend += num(r.spend);
    d.impressions += num(r.impressions);
    d.clicks += num(r.clicks);
    d.results += pickResult(r.actions, preference).value;
  });
  const daily = Object.values(byDay).map((d) => ({
    ...d,
    ctr: d.impressions > 0 ? (d.clicks / d.impressions) * 100 : 0,
    cpc: d.clicks > 0 ? d.spend / d.clicks : 0,
    costPerResult: d.results > 0 ? d.spend / d.results : 0,
  }));

  // Campanhas (agregadas a partir dos anúncios do período).
  const campMap = {};
  ads.forEach((a) => {
    const c = campMap[a.campaignId] || (campMap[a.campaignId] = {
      id: a.campaignId, name: a.campaign, spend: 0, impressions: 0, clicks: 0, results: 0, reach: 0,
    });
    c.spend += a.spend; c.impressions += a.impressions; c.clicks += a.clicks; c.results += a.results;
    extras.addExtras(c, a);
  });
  const campaigns = Object.values(campMap).map((c) => derive(c)).sort((x, y) => y.spend - x.spend);

  return {
    range, previousRange: prev, resultLabel: accountResultLabel(ads, preference), kpiPreference: preference,
    totals, previousTotals, daily, campaigns, ads, breakdowns,
  };
}

function withDeltas(report) {
  const t = report.totals;
  const p = report.previousTotals;
  const keys = ['spend', 'impressions', 'reach', 'clicks', 'linkClicks', 'results', 'engagement', 'ctr', 'cpc', 'cpm', 'frequency', 'costPerResult', 'linkCtr', 'costPerLinkClick', 'video25', ...extras.DELTA_KEYS];
  const deltas = {};
  keys.forEach((k) => { deltas[k] = period.pctDelta(t[k] || 0, p[k] || 0); });
  return { ...report, deltas };
}

/**
 * Relatório completo de Meta Ads de uma conta num período (from/to):
 * totais + período anterior + variação, evolução diária, campanhas e
 * todos os anúncios com investimento (com miniatura do criativo).
 */
async function getAccountReport(adAccountId, options = {}) {
  const range = period.normalizeRange(options.from, options.to);
  const accountId = normalizeAdAccountId(adAccountId);
  const preference = kpiPreference.normalize(options.kpiPreference) || 'auto';
  const cacheKey = `meta:report:${accountId || 'mock'}:${range.from}:${range.to}:${preference}`;
  // fresh: o link do vídeo expira. "Buscar de novo" na aba Anúncios ignora o cache.
  const cached = options.fresh ? null : cache.get(cacheKey);
  if (cached) {
    // Catálogo leve para a origem do CRM. Não é uma consulta nova.
    try { require('./adCatalog').rememberMetaCatalog(accountId, cached); } catch (e) { /* o CRM segue sem o catálogo */ }
    return activeCreatives.presentMetaReport(cached, options.activeCreativesOnly === true);
  }

  let result;
  if (!hasRealCredentials()) {
    result = withDeltas(mockMetaReport.build(range, accountId));
  } else {
    if (!accountId) throw new Error('Este cliente ainda não tem um ID de conta de anúncios da Meta.');
    result = withDeltas(await fetchRealReport(accountId, range, { fresh: !!options.fresh, kpiPreference: preference }));
  }
  result.kpiPreference = preference;
  cache.set(cacheKey, result, 60 * 20);
  try { require('./adCatalog').rememberMetaCatalog(accountId, result); } catch (e) { /* o CRM segue sem o catálogo */ }
  // O cache guarda todos os anúncios. A lista que sai pro painel, pro link
  // e pro PDF é que perde os que não veiculam — totais e campanhas ficam.
  return activeCreatives.presentMetaReport(result, options.activeCreativesOnly === true);
}

/**
 * Descobre o Instagram Business vinculado a uma Página do Facebook.
 * Melhor esforço: devolve null se não houver ou se a Meta recusar.
 */
/**
 * Número de WhatsApp escrito na Página do Facebook (campo whatsapp_number).
 * Melhor esforço: null se a Página não tiver o campo ou o token não puder lê-lo.
 */
async function getPageWhatsappNumber(pageId) {
  const id = String(pageId || '').trim();
  if (!hasRealCredentials() || !id) return null;
  const key = `meta:page-wa:${id}`;
  const cached = cache.get(key);
  if (cached !== null && cached !== undefined) return cached || null;
  try {
    const json = await graphGet(id, { fields: 'whatsapp_number' });
    const value = typeof json.whatsapp_number === 'string' ? json.whatsapp_number : '';
    cache.set(key, value, value ? 60 * 30 : 60 * 2);
    return value || null;
  } catch (e) {
    console.warn('Meta: não consegui ler o WhatsApp da Página:', e.message);
    cache.set(key, '', 60 * 2);
    return null;
  }
}

async function findInstagramForPage(pageId) {
  if (!hasRealCredentials() || !pageId) return null;
  try {
    const json = await graphGet(String(pageId).trim(), { fields: 'instagram_business_account{id,username}' });
    return json.instagram_business_account || null;
  } catch (e) {
    console.warn('Meta: não consegui achar o Instagram da Página:', e.message);
    return null;
  }
}

/**
 * Confere o Instagram do cliente e diz o MOTIVO quando não dá certo.
 * Usa o ID do Instagram Business se informado; senão, procura o Instagram
 * vinculado à Página do Facebook. Devolve:
 *   { status: 'connected', igUserId, username }
 *   { status: 'error', error: 'motivo em português' }
 *   { status: 'pending' }  (sem token no servidor)
 *   { status: 'not_connected' } (nada preenchido)
 */
async function resolveInstagram({ pageId, igBusinessId } = {}) {
  const now = new Date().toISOString();
  pageId = String(pageId || '').trim();
  igBusinessId = String(igBusinessId || '').trim();
  if (!pageId && !igBusinessId) return { status: 'not_connected', checkedAt: now };
  if (!hasRealCredentials()) return { status: 'pending', checkedAt: now, error: 'O token da Meta não está configurado no servidor, então não dá para conferir o Instagram ainda.' };

  // Explica o erro da Meta pra Página ou pro Instagram (o friendlyError do
  // graphGet fala de "conta de anúncios", que aqui não se aplica).
  const why = (e, kind) => {
    const isPage = kind === 'page';
    const obj = isPage ? 'a Página do Facebook' : 'a conta do Instagram';
    const toObj = isPage ? 'à Página do Facebook' : 'à conta do Instagram';
    const menu = isPage ? 'Contas > Páginas' : 'Contas > Contas do Instagram';
    const assign = `No Gerenciador de Negócios (business.facebook.com) > Configurações do negócio > ${menu}, abra ${isPage ? 'a Página' : 'a conta'} > Atribuir pessoas > Usuários do sistema > "Dash Instinto Backend".`;
    if (e.code === 190) return e.message;
    const raw = e.raw || '';
    if ([10, 200, 294].includes(e.code) || /permission|permiss/i.test(raw)) {
      return `O usuário do sistema não tem acesso ${toObj}. ${assign} Confira também se o token tem as permissões instagram_basic, instagram_manage_insights e pages_read_engagement.`;
    }
    if (e.code === 100 || e.code === 803) {
      return `A Meta não encontrou ${obj} com esse ID, ou ela ainda não foi atribuída ao usuário do sistema. Confira o ID. ${assign}`;
    }
    if ([4, 17, 32, 613, 80000, 80004].includes(e.code)) return e.message;
    return ptBr.metaErrorPt({ code: e.code, raw });
  };

  if (igBusinessId) {
    try {
      const ig = await graphGet(igBusinessId, { fields: 'id,username' });
      if (ig && ig.username) return { status: 'connected', igUserId: ig.id, username: ig.username, source: 'id', checkedAt: now };
      return { status: 'error', checkedAt: now, error: `O ID ${igBusinessId} não é de uma conta do Instagram profissional. Use o ID do Instagram Business (começa com 1784…) ou deixe em branco e preencha só a Página do Facebook.` };
    } catch (e) {
      if (!pageId) return { status: 'error', checkedAt: now, error: `Não consegui ler o Instagram ${igBusinessId}: ${why(e, 'ig')}` };
      // tem Página: tenta descobrir por ela antes de desistir
    }
  }

  try {
    const page = await graphGet(pageId, { fields: 'name,instagram_business_account{id,username}' });
    const ig = page.instagram_business_account;
    if (ig && ig.id) return { status: 'connected', igUserId: ig.id, username: ig.username || null, source: 'page', checkedAt: now };
    return { status: 'error', checkedAt: now, error: `A Página "${page.name || pageId}" não tem um Instagram profissional vinculado. No app do Instagram: Configurações > Tipo de conta e ferramentas > mudar para conta Profissional (Empresa ou Criador de conteúdo) e vincular a essa Página. Ou na Página do Facebook: Configurações > Contas vinculadas > Instagram.` };
  } catch (e) {
    return { status: 'error', checkedAt: now, error: `Não consegui ler a Página do Facebook ${pageId}: ${why(e, 'page')}` };
  }
}


// Páginas que o usuário do sistema enxerga nesta conta de anúncios e no
// Business Manager dela. Não lista páginas de outras BMs do mesmo token.
async function listPagesForAdAccount(adAccountId) {
  const act = normalizeAdAccountId(adAccountId);
  if (!act) {
    const err = new Error('Informe a conta de anúncios.');
    err.status = 400;
    throw err;
  }
  if (!hasRealCredentials()) {
    const err = new Error('O token do usuário do sistema da Meta não está configurado.');
    err.status = 409;
    throw err;
  }
  const info = await graphGet(act, { fields: 'id,name,business{id,name}' });
  const business = info.business && info.business.id
    ? { id: String(info.business.id), name: info.business.name || null }
    : null;
  const byId = new Map();
  const errors = [];
  const add = (items, source) => {
    for (const p of items || []) {
      if (!p || !p.id) continue;
      const id = String(p.id);
      const cur = byId.get(id) || { id, name: p.name || '', sources: [] };
      if (p.name && !cur.name) cur.name = p.name;
      if (!cur.sources.includes(source)) cur.sources.push(source);
      byId.set(id, cur);
    }
  };
  const collect = async (path, source) => {
    try {
      add(await graphGetAll(path, { fields: 'id,name', limit: 100 }, 10), source);
    } catch (e) {
      errors.push({ source, error: e.message || String(e) });
    }
  };
  await collect(`${act}/promote_pages`, 'promote_pages');
  if (business) {
    await collect(`${business.id}/owned_pages`, 'owned_pages');
    await collect(`${business.id}/client_pages`, 'client_pages');
  }
  const pages = [...byId.values()].sort((a, b) => String(a.name).localeCompare(String(b.name), 'pt-BR'));
  return {
    adAccount: { id: String(info.id || act), name: info.name || null },
    business,
    pages,
    errors,
  };
}


function requireAdAccount(adAccountId) {
  const act = normalizeAdAccountId(adAccountId);
  if (!act) {
    const err = new Error('Informe a conta de anúncios.');
    err.status = 400;
    throw err;
  }
  if (!hasRealCredentials()) {
    const err = new Error('O token do usuário do sistema da Meta não está configurado.');
    err.status = 409;
    throw err;
  }
  return act;
}

function pixelEventTotals(stats) {
  const totals = {};
  for (const row of stats.data || stats || []) {
    const cells = row && row.data;
    if (Array.isArray(cells)) {
      for (const cell of cells) {
        const name = cell.value || cell.event || cell.name;
        const count = Number(cell.count ?? cell.value_count ?? cell.frequency ?? 0);
        if (name) totals[name] = (totals[name] || 0) + (Number.isFinite(count) ? count : 0);
      }
    } else if (cells && typeof cells === 'object') {
      for (const [name, count] of Object.entries(cells)) {
        const n = Number(count);
        if (name) totals[name] = (totals[name] || 0) + (Number.isFinite(n) ? n : 0);
      }
    }
  }
  return Object.entries(totals)
    .map(([event, count]) => ({ event, count }))
    .sort((a, b) => b.count - a.count);
}

// Pixels/conjuntos de dados da conta e os eventos disparados recentemente.
async function listPixelsForAdAccount(adAccountId) {
  const act = requireAdAccount(adAccountId);
  const raw = await graphGetAll(act + '/adspixels', {
    fields: 'id,name,last_fired_time,is_unavailable,owner_business,event_stats,event_time_min,event_time_max',
    limit: 50,
  }, 5);
  const start = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const pixels = [];
  const errors = [];
  for (const p of raw) {
    if (!p || !p.id) continue;
    const item = {
      id: String(p.id),
      name: p.name || null,
      lastFiredTime: p.last_fired_time || null,
      unavailable: !!p.is_unavailable,
      ownerBusiness: p.owner_business ? { id: String(p.owner_business.id), name: p.owner_business.name || null } : null,
      eventStats: p.event_stats || null,
      events: [],
    };
    try {
      const stats = await graphGet(`${p.id}/stats`, { aggregation: 'event_total_counts', start_time: start });
      item.events = pixelEventTotals(stats);
    } catch (e1) {
      try {
        const stats = await graphGet(`${p.id}/stats`, { aggregation: 'event', start_time: start });
        item.events = pixelEventTotals(stats);
      } catch (e2) {
        errors.push({ source: `pixel:${p.id}/stats`, error: e2.message || String(e2) });
      }
    }
    pixels.push(item);
  }
  let customConversions = [];
  try {
    customConversions = (await graphGetAll(`${act}/customconversions`, {
      fields: 'id,name,pixel,custom_event_type,event_source_type,is_archived',
      limit: 100,
    }, 5)).map((c) => ({
      id: String(c.id),
      name: c.name || null,
      pixelId: c.pixel && (c.pixel.id || c.pixel) ? String(c.pixel.id || c.pixel) : null,
      customEventType: c.custom_event_type || null,
      eventSourceType: c.event_source_type || null,
      archived: !!c.is_archived,
    }));
  } catch (e) {
    errors.push({ source: 'customconversions', error: e.message || String(e) });
  }
  return { adAccountId: act, pixels, customConversions, errors, statsWindowDays: 7 };
}

// Lê de volta campanha, conjuntos e anúncios para conferir Advantage+, idade e destino.
async function getCampaignReview(adAccountId, campaignId) {
  const act = requireAdAccount(adAccountId);
  const id = String(campaignId || '').replace(/\D/g, '');
  if (!id) {
    const err = new Error('Informe o ID da campanha.');
    err.status = 400;
    throw err;
  }
  const campaign = await graphGet(id, {
    fields: 'id,name,account_id,status,effective_status,objective,daily_budget,lifetime_budget,is_adset_budget_sharing_enabled,advantage_state_info,smart_promotion_type,bid_strategy,special_ad_categories,configured_status',
  });
  const campAct = normalizeAdAccountId(campaign.account_id);
  if (campAct && campAct !== act) {
    const err = new Error('Essa campanha não pertence à conta deste cliente.');
    err.status = 404;
    throw err;
  }
  const adsets = await graphGetAll(`${id}/adsets`, {
    fields: 'id,name,status,effective_status,daily_budget,lifetime_budget,optimization_goal,destination_type,promoted_object,targeting,bid_strategy,dsa_beneficiary,dsa_payor,billing_event',
    limit: 50,
  }, 5);
  const ads = await graphGetAll(`${id}/ads`, {
    fields: 'id,name,status,effective_status,adset_id',
    limit: 100,
  }, 5);
  return { campaign, adsets, ads };
}

module.exports = {
  resolveInstagram,
  getCampaignsWithAds, getAccountReport, verifyAdAccount, findInstagramForPage, getPageWhatsappNumber,
  hasRealCredentials, normalizeAdAccountId, mapMetaResponse, listPagesForAdAccount, listPixelsForAdAccount, getCampaignReview, graphGet, graphGetAll, friendlyError,
  pickResult, RESULT_LABELS, RESULT_ACTIONS, resultActionsFor, accountResultLabel,
};

