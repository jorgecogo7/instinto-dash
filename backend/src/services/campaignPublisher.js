/**
 * Publica um rascunho aprovado na Meta ou no Google Ads.
 *
 * Regras fixas:
 *  - Tudo é criado PAUSADO (campanha, conjunto e anúncio na Meta; campanha no Google).
 *    Ninguém gasta um centavo até alguém ativar de propósito no gerenciador.
 *  - Com USE_MOCK_DATA=true nada sai do servidor: simulamos a publicação e
 *    devolvemos as requisições exatas que seriam feitas (sem token).
 *  - Fora do mock, só publica com CAMPAIGNS_PUBLISH_ENABLED=true.
 *  - Se a Meta falhar no meio, o que já foi criado fica PAUSADO e os IDs são
 *    registrados no histórico. Não apagamos nada automaticamente.
 */
const crypto = require('crypto');
const config = require('../config');
const metaService = require('./metaService');
const googleService = require('./googleService');
const spec = require('../lib/campaignSpec');

const { metaRequest, publishError, META_BASE } = require('./metaApi');
const metaVideo = require('./metaVideo');
const cityLookup = require('./cityLookup');
const GOOGLE_API = 'v25';
const TIMEOUT_MS = 30000;
// Moedas sem centavos na Meta (o orçamento vai em unidade inteira).
const ZERO_DECIMAL = new Set(['JPY', 'KRW', 'CLP', 'PYG', 'VND', 'ISK', 'HUF', 'TWD', 'COP', 'IDR']);

const OBJECTIVES = {
  mensagens: { objective: 'OUTCOME_ENGAGEMENT', optimization: 'CONVERSATIONS', destination: 'WHATSAPP' },
  trafego: { objective: 'OUTCOME_TRAFFIC', optimization: 'LINK_CLICKS', destination: 'WEBSITE' },
  cadastros: { objective: 'OUTCOME_LEADS', optimization: 'OFFSITE_CONVERSIONS', destination: 'WEBSITE', event: 'LEAD' },
  vendas: { objective: 'OUTCOME_SALES', optimization: 'OFFSITE_CONVERSIONS', destination: 'WEBSITE', event: 'PURCHASE' },
  alcance: { objective: 'OUTCOME_AWARENESS', optimization: 'REACH' },
};
const POSITION_MAP = {
  facebook_feed: ['facebook', 'feed'], facebook_stories: ['facebook', 'story'], facebook_reels: ['facebook', 'facebook_reels'],
  instagram_feed: ['instagram', 'stream'], instagram_stories: ['instagram', 'story'], instagram_reels: ['instagram', 'reels'],
};

// Qual modo vale agora e o que falta pra publicar de verdade.
function readiness(platform) {
  if (config.useMockData) return { mode: 'mock', ok: true, missing: [] };
  const missing = [];
  if (!config.campaigns.publishEnabled) missing.push('CAMPAIGNS_PUBLISH_ENABLED=true');
  if (platform === 'meta' && !config.meta.systemUserToken) missing.push('META_SYSTEM_USER_TOKEN');
  if (platform === 'google') {
    if (!googleService.hasRealCredentials()) missing.push('GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET / GOOGLE_REFRESH_TOKEN / GOOGLE_DEVELOPER_TOKEN');
    if (!config.google.loginCustomerId) missing.push('GOOGLE_LOGIN_CUSTOMER_ID');
  }
  return { mode: 'real', ok: missing.length === 0, missing };
}

/* ===================== Meta ===================== */

function minorUnits(amount, currency) {
  return ZERO_DECIMAL.has(String(currency).toUpperCase()) ? Math.round(amount) : Math.round(amount * 100);
}

function tzSuffix(offsetHours) {
  const h = Number(offsetHours) || 0;
  const sign = h < 0 ? '-' : '+';
  const abs = Math.abs(h);
  const hh = String(Math.floor(abs)).padStart(2, '0');
  const mm = String(Math.round((abs % 1) * 60)).padStart(2, '0');
  return `${sign}${hh}${mm}`;
}

// Advantage+ creative (Marketing API v22+ / v25): cada recurso é individual
// em degrees_of_freedom_spec.creative_features_spec, com enroll_status OPT_OUT.
// `standard_enhancements` saiu na v22 e a Meta recusa o criativo se ele vier.
// Fora desta lista, o padrão da API liga só `adapt_to_placement`; o rascunho
// pede o opt-out explícito de todos estes quando creativeEnhancements = opt_out.
const ADVANTAGE_CREATIVE_FEATURES = [
  'adapt_to_placement',
  'add_text_overlay',
  'creative_stickers',
  'description_automation',
  'enhance_cta',
  'generate_cta',
  'image_animation',
  'image_background_gen',
  'image_brightness_and_contrast',
  'image_templates',
  'image_touchups',
  'image_uncrop',
  'inline_comment',
  'media_type_automation',
  'music_generation',
  'pac_relaxation',
  'product_extensions',
  'profile_card',
  'reveal_details_over_time',
  'show_destination_blurbs',
  'site_extensions',
  'text_optimizations',
  'text_overlay_translation',
  'text_translation',
];

function creativeOptOutSpec() {
  const features = {};
  for (const name of ADVANTAGE_CREATIVE_FEATURES) features[name] = { enroll_status: 'OPT_OUT' };
  return { creative_features_spec: features };
}

function imageHashOf(response) {
  return Object.values(response.images || {})[0]?.hash;
}

/**
 * Monta, em ordem, as chamadas de criação na Meta. `ctx` traz o que depende de
 * consulta prévia (fuso da conta, chaves de cidade, interesses).
 * Valores como {campaign_id} são trocados pelo ID real durante a execução.
 *
 * Tudo que tem status sai PAUSED. Rascunho sem adSets continua com um conjunto
 * chamado "<campanha> | Conjunto" e um anúncio "<campanha> | Anúncio".
 */

// CBO: verba (e lance) na campanha. ABO: verba nos conjuntos, nada de orçamento aqui.
function campaignParams(s, draft, obj, name, budgetKey) {
  const params = {
    name,
    objective: obj.objective,
    status: 'PAUSED',
    buying_type: 'AUCTION',
    special_ad_categories: s.specialAdCategory === 'NONE' ? [] : [s.specialAdCategory],
  };
  if (!spec.isAbo(s)) {
    params[budgetKey] = minorUnits(s.budget, draft.currency);
    params.bid_strategy = 'LOWEST_COST_WITHOUT_CAP';
  } else {
    // Sem orçamento na campanha a Meta exige este campo. False = ABO puro,
    // sem os conjuntos compartilharem 20% da verba (Advantage+ campaign budget).
    params.is_adset_budget_sharing_enabled = false;
  }
  return params;
}

function buildMetaRequests(draft, account, ctx) {
  const s = draft.spec;
  const m = account.meta || {};
  const act = metaService.normalizeAdAccountId(m.adAccountId || '');
  const obj = OBJECTIVES[s.objective];
  const name = draft.name;
  const budgetKey = s.budgetType === 'lifetime' ? 'lifetime_budget' : 'daily_budget';
  const today = spec.todaySP();
  const plan = spec.expandMetaPlan(s, name);
  const structureOnly = spec.isStructureOnly(s);
  const single = !structureOnly && plan.adSets.length === 1 && plan.adSets[0].ads.length === 1;
  const assetIds = [];
  if (!structureOnly) {
    for (const set of plan.adSets) {
      for (const ad of set.ads) {
        const id = ad.creative && ad.creative.assetId;
        if (id && !assetIds.includes(id)) assetIds.push(id);
      }
    }
  }
  const assetIndex = new Map(assetIds.map((id, i) => [id, i]));

  const requests = assetIds.map((id, i) => {
    const token = single ? 'image_base64' : `imgb64_${i}`;
    const sets = single ? 'image_hash' : `imghash_${i}`;
    return {
      key: single ? 'image' : `image_${i + 1}`,
      label: single ? 'Imagem do anúncio' : `Imagem ${i + 1}`,
      method: 'POST',
      path: `${act}/adimages`,
      params: { bytes: `{${token}}` },
      pick: imageHashOf,
      sets,
      assetId: id,
    };
  });

  requests.push({
    key: 'campaign',
    label: 'Campanha',
    method: 'POST',
    path: `${act}/campaigns`,
    params: campaignParams(s, draft, obj, name, budgetKey),
    pick: (r) => r.id,
    sets: 'campaign_id',
    record: { key: 'campaign', type: 'campaign', name },
  });

  plan.adSets.forEach((set, si) => {
    const adsetToken = single ? 'adset_id' : `adset_${si}`;
    const targeting = targetingFor(set, ctx);
    const adset = {
      name: set.name,
      campaign_id: '{campaign_id}',
      status: 'PAUSED',
      billing_event: 'IMPRESSIONS',
      optimization_goal: obj.optimization,
      targeting,
    };
    if (obj.destination) adset.destination_type = obj.destination;
    const eventType = s.conversionEvent || obj.event;
    if (eventType) adset.promoted_object = { pixel_id: s.pixelId, custom_event_type: eventType };
    if (s.objective === 'mensagens') adset.promoted_object = { page_id: m.pageId };
    if (s.startDate > today) adset.start_time = `${s.startDate}T00:00:00${ctx.tz}`;
    if (s.endDate) adset.end_time = `${s.endDate}T23:59:00${ctx.tz}`;
    if (spec.audienceNeedsDsa(set.audience)) {
      adset.dsa_beneficiary = s.dsa.beneficiary;
      adset.dsa_payor = s.dsa.payor;
    }
    if (spec.isAbo(s)) {
      const setBudget = set.budget || s.budget;
      if (!setBudget) throw publishError('No orçamento por conjunto (ABO), informe a verba de cada conjunto.');
      adset[budgetKey] = minorUnits(setBudget, draft.currency);
      adset.bid_strategy = 'LOWEST_COST_WITHOUT_CAP';
    }
    requests.push({
      key: single ? 'adset' : `adset_${si + 1}`,
      label: plan.legacy ? 'Conjunto de anúncios' : `Conjunto: ${set.name}`,
      method: 'POST',
      path: `${act}/adsets`,
      params: adset,
      relaxationFallback: !!targeting.targeting_relaxation_types,
      pick: (r) => r.id,
      sets: adsetToken,
      record: { key: single ? 'adset' : `adset_${si + 1}`, type: 'adset', name: set.name },
    });

    if (!structureOnly) set.ads.forEach((ad, ai) => {
      const imgIdx = assetIndex.has(ad.creative.assetId) ? assetIndex.get(ad.creative.assetId) : 0;
      const hashToken = single ? 'image_hash' : `imghash_${imgIdx}`;
      const creativeToken = single ? 'creative_id' : `creative_${si}_${ai}`;
      const adToken = single ? 'ad_id' : `ad_${si}_${ai}`;
      const isVideo = !!ad.creative.videoId;
      let storySpec;
      if (isVideo) {
        const video = (ctx.videos || {})[ad.creative.videoId];
        if (!video) throw publishError(`O vídeo do anúncio "${ad.name || ai + 1}" não foi encontrado. Envie o vídeo de novo.`);
        storySpec = storyForVideo(m, s.objective, ad.creative, video, (w) => ctx.warnings.push(w), ad.name || name);
      } else {
        storySpec = storyFor(m, s.objective, ad.creative, `{${hashToken}}`, s.urlTags, (w) => ctx.warnings.push(w), ad.name || name);
      }
      const creativeParams = {
        name: (plan.legacy ? `${name} | Criativo` : `${ad.name} | Criativo`).slice(0, 255),
        object_story_spec: storySpec,
      };
      // No vídeo o link de rastreio vai no criativo (video_data não tem url_tags).
      const tags = String(s.urlTags || '').replace(/^\?/, '');
      if (isVideo && tags) creativeParams.url_tags = tags;
      if (ad.optOutCreative) creativeParams.degrees_of_freedom_spec = creativeOptOutSpec();
      const oneKey = single;
      requests.push({
        key: oneKey ? 'creative' : `creative_${si + 1}_${ai + 1}`,
        label: plan.legacy ? 'Criativo' : `Criativo: ${ad.name}`,
        method: 'POST',
        path: `${act}/adcreatives`,
        params: creativeParams,
        pick: (r) => r.id,
        sets: creativeToken,
        record: { key: oneKey ? 'creative' : `creative_${si + 1}_${ai + 1}`, type: 'creative', name: plan.legacy ? `${name} | Criativo` : ad.name },
        optOutCreative: !!ad.optOutCreative,
      });
      requests.push({
        key: oneKey ? 'ad' : `ad_${si + 1}_${ai + 1}`,
        label: plan.legacy ? 'Anúncio' : `Anúncio: ${ad.name}`,
        method: 'POST',
        path: `${act}/ads`,
        params: {
          name: ad.name,
          adset_id: `{${adsetToken}}`,
          creative: { creative_id: `{${creativeToken}}` },
          status: 'PAUSED',
        },
        pick: (r) => r.id,
        sets: adToken,
        record: { key: oneKey ? 'ad' : `ad_${si + 1}_${ai + 1}`, type: 'ad', name: ad.name },
      });
    });
  });

  assertCreatesPaused(requests);
  return requests;
}


function geoLocationsFor(a, cityKeys) {
  // Mora ou esteve na cidade, como a Meta faz por padrão. Escrito sempre, para ficar explícito.
  const location_types = (a.locationTypes && a.locationTypes.length) ? a.locationTypes : ['home', 'recent'];
  if (a.cities && a.cities.length) {
    return {
      cities: a.cities.map((city) => {
        const key = cityKeys[city];
        if (!key) throw publishError(`A Meta não encontrou a cidade "${city}". Confira o nome no rascunho.`);
        return { key };
      }),
      location_types,
    };
  }
  const geo = {};
  if (a.countries && a.countries.length) geo.countries = a.countries;
  if (a.countryGroups && a.countryGroups.length) geo.country_groups = a.countryGroups;
  if (!geo.countries && !geo.country_groups) geo.countries = ['BR'];
  geo.location_types = location_types;
  return geo;
}

function targetingFor(set, ctx) {
  const a = set.audience;
  const cityKeys = ctx.cityKeys || {};
  const interestMap = ctx.interests || {};
  const targeting = {
    geo_locations: geoLocationsFor(a, cityKeys),
    age_min: a.ageMin,
    age_max: a.ageMax,
    targeting_automation: { advantage_audience: a.advantage ? 1 : 0 },
  };
  // Sem Advantage+ de público: idade e localização são limites rígidos e a Meta não
  // pode "alcançar mais pessoas" (expansão por público semelhante ou personalizado).
  if (!a.advantage) targeting.targeting_relaxation_types = { lookalike: 0, custom_audience: 0 };
  if (a.gender === 'male') targeting.genders = [1];
  if (a.gender === 'female') targeting.genders = [2];
  const found = (a.interests || []).map((term) => interestMap[term]).filter(Boolean);
  if (found.length) targeting.flexible_spec = [{ interests: found }];
  if (set.placements.mode === 'manual') {
    const platforms = new Set();
    const fb = []; const ig = [];
    set.placements.positions.forEach((p) => {
      const mapped = POSITION_MAP[p];
      if (!mapped) return;
      const [plat, pos] = mapped;
      platforms.add(plat);
      (plat === 'facebook' ? fb : ig).push(pos);
    });
    targeting.publisher_platforms = [...platforms];
    if (fb.length) targeting.facebook_positions = fb;
    if (ig.length) targeting.instagram_positions = ig;
  }
  return targeting;
}

const DEFAULT_GREETING = 'Olá! Como podemos ajudar?';

// Mensagem pré-preenchida do WhatsApp (anúncio que abre conversa): vai em page_welcome_message,
// um JSON dentro de texto, no formato do editor visual da Meta (autofill_message).
// O texto da saudação é o que a pessoa vê de resposta automática; sem um próprio usa o padrão.
function welcomeMessage(creative, warn, adName) {
  const content = String(creative.whatsappMessage || '').trim();
  if (!content) return null;
  let greeting = String(creative.whatsappGreeting || '').trim();
  if (!greeting) {
    greeting = DEFAULT_GREETING;
    if (warn) warn(`Anúncio "${adName}": sem saudação própria no WhatsApp, usei "${DEFAULT_GREETING}". Dá para trocar no anúncio.`);
  }
  return JSON.stringify({
    type: 'VISUAL_EDITOR',
    version: 2,
    landing_screen_type: 'welcome_message',
    media_type: 'text',
    text_format: {
      customer_action_type: 'autofill_message',
      message: { text: greeting, autofill_message: { content } },
    },
  });
}

function storyFor(meta, objective, creative, hashToken, urlTags, warn, adName) {
  const linkData = {
    image_hash: hashToken,
    message: creative.primaryText,
    name: creative.headline,
  };
  if (creative.description) linkData.description = creative.description;
  const tags = String(urlTags || '').replace(/^\?/, '');
  if (tags) linkData.url_tags = tags;
  if (objective === 'mensagens') {
    linkData.link = 'https://api.whatsapp.com/send';
    linkData.call_to_action = { type: 'WHATSAPP_MESSAGE', value: { app_destination: 'WHATSAPP' } };
    const welcome = welcomeMessage(creative, warn, adName);
    if (welcome) linkData.page_welcome_message = welcome;
  } else {
    linkData.link = creative.link;
    if (creative.cta) linkData.call_to_action = { type: creative.cta, value: { link: creative.link } };
  }
  const storySpec = { page_id: meta.pageId, link_data: linkData };
  if (meta.igBusinessId) storySpec.instagram_user_id = meta.igBusinessId;
  return storySpec;
}

// Anúncio de vídeo: o vídeo já está na biblioteca da conta (envio feito antes) e a miniatura
// é uma imagem da própria conta (image_hash). O botão é obrigatório em vídeo no Instagram.
function storyForVideo(meta, objective, creative, video, warn, adName) {
  const vd = { video_id: video.metaId, image_hash: video.thumbHash };
  if (creative.primaryText) vd.message = creative.primaryText;
  if (creative.headline) vd.title = creative.headline;
  if (objective === 'mensagens') {
    vd.call_to_action = { type: 'WHATSAPP_MESSAGE', value: { app_destination: 'WHATSAPP' } };
    const welcome = welcomeMessage(creative, warn, adName);
    if (welcome) vd.page_welcome_message = welcome;
  } else {
    vd.call_to_action = { type: creative.cta || 'LEARN_MORE', value: { link: creative.link } };
  }
  if (creative.description) vd.link_description = creative.description;
  const storySpec = { page_id: meta.pageId, video_data: vd };
  if (meta.igBusinessId) storySpec.instagram_user_id = meta.igBusinessId;
  return storySpec;
}

// Campanha, conjunto e anúncio nascem pausados. Se algum status escapar, para aqui.
function assertCreatesPaused(requests) {
  for (const r of requests) {
    if (!r.params || !Object.prototype.hasOwnProperty.call(r.params, 'status')) continue;
    if (r.params.status !== 'PAUSED') {
      throw publishError('Publicação recusada: campanha, conjunto e anúncio só podem ser criados pausados.');
    }
  }
}

// Troca {placeholders} pelos valores já obtidos (em qualquer profundidade).
function fill(value, vars) {
  if (typeof value === 'string') {
    const whole = value.match(/^\{(\w+)\}$/);
    if (whole && vars[whole[1]] !== undefined) return vars[whole[1]];
    return value;
  }
  if (Array.isArray(value)) return value.map((v) => fill(v, vars));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v, vars)]));
  return value;
}

function planLookups(draft) {
  const plan = spec.expandMetaPlan(draft.spec, draft.name);
  const cities = [];
  const interests = [];
  for (const set of plan.adSets) {
    for (const city of set.audience.cities) if (!cities.includes(city)) cities.push(city);
    for (const term of set.audience.interests) if (!interests.includes(term)) interests.push(term);
  }
  const countryOf = (city) => {
    const set = plan.adSets.find((s) => s.audience.cities.includes(city));
    return (set && set.audience.countries && set.audience.countries[0]) || 'BR';
  };
  return { cities, interests, countryOf };
}

async function resolveMetaContext(draft, account, live, videos = {}, opts = {}) {
  const warnings = [];
  const { cities, interests, countryOf } = opts.skipTargeting ? { cities: [], interests: [], countryOf: () => 'BR' } : planLookups(draft);
  const videoIds = spec.isStructureOnly(draft.spec) ? [] : spec.collectVideoIds(draft.spec, draft.name);
  const note = (rec) => {
    (rec.warnings || []).forEach((w) => warnings.push(`Vídeo "${rec.name}": ${w}`));
  };
  if (!live) {
    const sim = {};
    videoIds.forEach((id) => {
      const rec = videos[id] || {};
      sim[id] = { metaId: rec.metaVideoId || `<ID do vídeo "${id}" na Meta>`, thumbHash: '<hash da miniatura do vídeo>' };
      if (rec.name) note(rec);
    });
    return {
      tz: '-0300',
      cityKeys: Object.fromEntries(cities.map((c) => [c, `<chave da cidade "${c}">`])),
      interests: Object.fromEntries(interests.map((i) => [i, { id: `<id do interesse "${i}">`, name: i }])),
      videos: sim,
      warnings,
    };
  }
  const act = metaService.normalizeAdAccountId(account.meta.adAccountId);
  const info = await metaRequest('GET', act, { fields: 'currency,timezone_offset_hours_utc,account_status' });
  if (!opts.skipTargeting && info.currency && info.currency !== draft.currency) {
    throw publishError(`A conta da Meta está em ${info.currency}, mas o rascunho foi feito em ${draft.currency}. Ajuste o orçamento antes de publicar.`);
  }
  const resolved = await cityLookup.resolveCities(cities, countryOf);
  const cityKeys = resolved.keys;
  warnings.push(...resolved.notes);
  const interestMap = {};
  for (const term of interests) {
    const r = await metaRequest('GET', 'search', { type: 'adinterest', q: term, limit: 1 });
    const hit = (r.data || [])[0];
    if (hit) interestMap[term] = { id: hit.id, name: hit.name };
    else warnings.push(`Interesse "${term}" não encontrado na Meta e ficou de fora.`);
  }
  // Vídeos: precisam estar na conta de anúncios deste cliente e prontos na Meta.
  const videoCtx = {};
  for (const id of videoIds) {
    const rec = videos[id];
    if (!rec || !rec.metaVideoId) throw publishError('Vídeo do anúncio não encontrado. Envie o vídeo de novo.');
    if (rec.adAccountId && metaService.normalizeAdAccountId(rec.adAccountId) !== act) {
      throw publishError(`O vídeo "${rec.name}" foi enviado para outra conta de anúncios. Envie de novo para a conta deste cliente.`);
    }
    await metaVideo.waitUntilReady(rec.metaVideoId);
    videoCtx[id] = { metaId: rec.metaVideoId, thumbHash: await metaVideo.thumbnailHash(act, rec.metaVideoId) };
    note(rec);
  }
  if (!account.meta.igBusinessId) warnings.push('Cliente sem Instagram vinculado: o anúncio usa a identidade da Página no Instagram.');
  return { tz: tzSuffix(info.timezone_offset_hours_utc), cityKeys, interests: interestMap, videos: videoCtx, warnings };
}

function previewOf(requests, vars, base) {
  const shown = { ...vars };
  for (const r of requests) if (r.sets) shown[r.sets] = `{${r.sets}}`;
  return requests.map((r) => ({
    label: r.label, method: r.method, url: `${base}/${r.path}`,
    params: fill(r.params, shown),
  }));
}

function imagePlaceholders(draft, images) {
  const assetIds = spec.collectAssetIds(draft.spec, draft.name);
  const plan = spec.expandMetaPlan(draft.spec, draft.name);
  const single = plan.adSets.length === 1 && plan.adSets[0].ads.length === 1;
  const vars = {};
  assetIds.forEach((id, i) => {
    const token = single ? 'image_base64' : `imgb64_${i}`;
    const img = images && images[id];
    const kb = img && img.size ? Math.round(img.size / 1024) : 0;
    vars[token] = img && img.data ? Buffer.from(img.data).toString('base64') : `<imagem em base64, ${kb} KB>`;
  });
  return { vars, assetIds, single };
}

async function noteCreativeOptOut(creativeId, warnings) {
  try {
    const r = await metaRequest('GET', creativeId, { fields: 'degrees_of_freedom_spec' });
    const features = (r.degrees_of_freedom_spec && r.degrees_of_freedom_spec.creative_features_spec) || {};
    const on = Object.entries(features).filter(([, v]) => v && v.enroll_status === 'OPT_IN').map(([k]) => k);
    if (on.length) warnings.push(`A Meta manteve melhorias de criativo ligadas (${on.join(', ')}). Confira o anúncio no Gerenciador.`);
  } catch (_) {
    warnings.push('Não consegui conferir se as melhorias de criativo ficaram desligadas. Vale olhar o anúncio no Gerenciador.');
  }
}

// Executa as criações na ordem, trocando {placeholders} pelos IDs que a Meta devolve.
// Se algo falha, o erro leva o que já foi criado (tudo PAUSADO) em err.partial / err.partialCreated.
async function runRequests(requests, vars, ctx) {
  const ids = {};
  const created = [];
  try {
    for (const r of requests) {
      let out;
      try {
        out = await metaRequest('POST', r.path, fill(r.params, vars));
      } catch (err) {
        // Algumas metas não aceitam o campo de expansão. Criar o conjunto não deixou nada para trás,
        // então tenta de novo sem ele. O Advantage+ de público continua desligado (advantage_audience 0).
        if (!(r.relaxationFallback && /relax|lookalike|custom_audience|semelhante/i.test(String(err.raw || err.message)))) throw err;
        const params = fill(r.params, vars);
        const targeting = { ...params.targeting };
        delete targeting.targeting_relaxation_types;
        out = await metaRequest('POST', r.path, { ...params, targeting });
        ctx.warnings.push(`A Meta não aceitou desligar a expansão de público no conjunto "${params.name}". Ele foi criado só com Advantage+ de público desligado (advantage_audience 0). Confira o conjunto no Gerenciador.`);
      }
      const value = r.pick(out);
      if (!value) throw publishError(`Meta: resposta sem ID ao criar ${r.label.toLowerCase()}.`);
      vars[r.sets] = value;
      if (r.record) {
        ids[r.record.key] = value;
        created.push({ type: r.record.type, name: r.record.name, id: value });
      }
      if (r.optOutCreative) await noteCreativeOptOut(value, ctx.warnings);
    }
  } catch (err) {
    err.partial = ids; // o que já foi criado (tudo PAUSADO)
    err.partialCreated = created;
    throw err;
  }
  return { ids, created };
}

async function publishMeta(draft, account, images, live, videos = {}) {
  const ctx = await resolveMetaContext(draft, account, live, videos);
  const requests = buildMetaRequests(draft, account, ctx);
  const { vars: imageVars } = imagePlaceholders(draft, live ? images : null);
  if (!live) {
    const ids = {};
    const created = [];
    const vars = {};
    const assetIds = spec.collectAssetIds(draft.spec, draft.name);
    const plan = spec.expandMetaPlan(draft.spec, draft.name);
    const single = plan.adSets.length === 1 && plan.adSets[0].ads.length === 1;
    assetIds.forEach((id, i) => {
      const token = single ? 'image_base64' : `imgb64_${i}`;
      const img = images && images[id];
      const kb = img && img.size ? Math.round(img.size / 1024) : 0;
      vars[token] = `<imagem em base64, ${kb} KB>`;
    });
    requests.forEach((r) => {
      const fake = String(r.key).startsWith('image') ? `SIMULADO-${crypto.randomBytes(8).toString('hex')}` : `SIMULADO-${r.key}-${crypto.randomBytes(4).toString('hex')}`;
      vars[r.sets] = fake;
      if (r.record) {
        ids[r.record.key] = fake;
        created.push({ type: r.record.type, name: r.record.name, id: fake });
      }
    });
    return { mock: true, platform: 'meta', ids, created, warnings: ctx.warnings, requests: previewOf(requests, vars, META_BASE) };
  }

  const vars = { ...imageVars };
  const { ids, created } = await runRequests(requests, vars, ctx);
  return { mock: false, platform: 'meta', ids, created, warnings: ctx.warnings };
}

/* ===================== Anúncios novos em campanha já publicada ===================== */

// Criativo + anúncio para um conjunto que já existe na Meta (`adsetId`). Tudo PAUSADO.
function buildAppendRequests(draft, account, ctx, adsetId, ads) {
  const s = draft.spec;
  const m = account.meta || {};
  const act = metaService.normalizeAdAccountId(m.adAccountId || '');
  const tags = String(s.urlTags || '').replace(/^\?/, '');
  const assetIds = [];
  for (const ad of ads) {
    const id = ad.creative.assetId;
    if (id && !assetIds.includes(id)) assetIds.push(id);
  }
  const requests = assetIds.map((id, i) => ({
    key: `image_${i + 1}`,
    label: `Imagem ${i + 1}`,
    method: 'POST',
    path: `${act}/adimages`,
    params: { bytes: `{imgb64_${i}}` },
    pick: imageHashOf,
    sets: `imghash_${i}`,
  }));
  ads.forEach((ad, k) => {
    const isVideo = !!ad.creative.videoId;
    let storySpec;
    if (isVideo) {
      const video = (ctx.videos || {})[ad.creative.videoId];
      if (!video) throw publishError(`O vídeo do anúncio "${ad.name}" não foi encontrado. Envie o vídeo de novo.`);
      storySpec = storyForVideo(m, s.objective, ad.creative, video, (w) => ctx.warnings.push(w), ad.name);
    } else {
      const imgIdx = assetIds.indexOf(ad.creative.assetId);
      storySpec = storyFor(m, s.objective, ad.creative, `{imghash_${imgIdx}}`, s.urlTags, (w) => ctx.warnings.push(w), ad.name);
    }
    const creativeParams = { name: `${ad.name} | Criativo`.slice(0, 255), object_story_spec: storySpec };
    if (isVideo && tags) creativeParams.url_tags = tags;
    if (ad.optOutCreative) creativeParams.degrees_of_freedom_spec = creativeOptOutSpec();
    requests.push({
      key: `creative_${k + 1}`,
      label: `Criativo: ${ad.name}`,
      method: 'POST',
      path: `${act}/adcreatives`,
      params: creativeParams,
      pick: (r) => r.id,
      sets: `creative_${k}`,
      record: { key: `creative_${k + 1}`, type: 'creative', name: ad.name },
      optOutCreative: !!ad.optOutCreative,
    });
    requests.push({
      key: `ad_${k + 1}`,
      label: `Anúncio: ${ad.name}`,
      method: 'POST',
      path: `${act}/ads`,
      params: { name: ad.name, adset_id: adsetId, creative: { creative_id: `{creative_${k}}` }, status: 'PAUSED' },
      pick: (r) => r.id,
      sets: `ad_${k}`,
      record: { key: `ad_${k + 1}`, type: 'ad', name: ad.name },
    });
  });
  assertCreatesPaused(requests);
  return { requests, assetIds };
}

/**
 * Cria anúncios novos (pausados) dentro de um conjunto que esta campanha já publicou.
 * Não mexe na campanha nem no conjunto. Antes de criar, confere na Meta se já existe
 * anúncio com o mesmo nome no conjunto, para nunca duplicar.
 * `ads` já vêm saneados (campaignSpec.prepareAppendAds).
 */
async function appendAds(draft, account, { adSetName, ads, images = {}, videos = {} }) {
  const r = readiness('meta');
  if (!r.ok) throw publishError(`Publicação real desligada. Falta configurar: ${r.missing.join(', ')}.`, { status: 409 });
  const live = r.mode === 'real';
  const target = ((draft.publish && draft.publish.created) || []).find((c) => c.type === 'adset' && c.name === adSetName);
  if (!target) throw publishError(`O conjunto "${adSetName}" não está entre os que esta campanha criou na Meta.`, { status: 400 });
  const planned = ads.map((ad) => ({
    name: ad.name,
    creative: spec.resolveAdCreative(draft.spec, ad),
    optOutCreative: spec.adOptsOut(draft.spec, ad),
  }));
  const tmp = { ...draft, spec: { ...draft.spec, structureOnly: false, adSets: [{ name: adSetName, ads: planned }] } };
  const ctx = await resolveMetaContext(tmp, account, live, videos, { skipTargeting: true });
  const { requests, assetIds } = buildAppendRequests(draft, account, ctx, target.id, planned);

  if (!live) {
    const ids = {};
    const created = [];
    const vars = {};
    assetIds.forEach((id, i) => {
      const img = images && images[id];
      vars[`imgb64_${i}`] = `<imagem em base64, ${img && img.size ? Math.round(img.size / 1024) : 0} KB>`;
    });
    requests.forEach((q) => {
      const fake = `SIMULADO-${q.key}-${crypto.randomBytes(4).toString('hex')}`;
      vars[q.sets] = fake;
      if (q.record) { ids[q.record.key] = fake; created.push({ type: q.record.type, name: q.record.name, id: fake, adSetName }); }
    });
    return { mock: true, adSetId: target.id, ids, created, warnings: ctx.warnings, requests: previewOf(requests, vars, META_BASE) };
  }

  // Nome repetido no conjunto = não cria (evita duplicar, mesmo que o anúncio tenha sido feito fora do módulo).
  const existing = new Set();
  let after = '';
  for (let page = 0; page < 10; page += 1) {
    const params = { fields: 'name', limit: 100 };
    if (after) params.after = after;
    const got = await metaRequest('GET', `${target.id}/ads`, params);
    (got.data || []).forEach((a) => existing.add(String(a.name || '').trim().toLowerCase()));
    after = got.paging && got.paging.next && got.paging.cursors && got.paging.cursors.after;
    if (!after) break;
  }
  const dup = planned.filter((a) => existing.has(a.name.trim().toLowerCase())).map((a) => a.name);
  if (dup.length) throw publishError(`Já existe anúncio com este nome no conjunto "${adSetName}": ${dup.join(', ')}. Nada foi criado. Use outro nome.`, { status: 409 });

  const vars = {};
  assetIds.forEach((id, i) => {
    const img = images[id];
    if (!img || !img.data) throw publishError('Imagem do anúncio não encontrada. Envie a imagem de novo.', { status: 400 });
    vars[`imgb64_${i}`] = Buffer.from(img.data).toString('base64');
  });
  const out = await runRequests(requests, vars, ctx).catch((err) => {
    err.adSetName = adSetName;
    throw err;
  });
  out.created.forEach((c) => { c.adSetName = adSetName; });
  return { mock: false, adSetId: target.id, ids: out.ids, created: out.created, warnings: ctx.warnings };
}

/* ===================== Anúncios novos em conjunto que já existe (feito fora do módulo) ===================== */

// Confere se o conjunto é da conta de anúncios do cliente e se o anúncio de referência é desse conjunto.
// `set` e `ref` são o que a Meta devolve. Lança erro em português; não cria nada.
function checkExistingAdSet(account, set, ref) {
  const act = metaService.normalizeAdAccountId((account.meta || {}).adAccountId || '');
  if (!set || !set.id) throw publishError('Conjunto não encontrado na Meta. Nada foi criado.', { status: 404 });
  if (!act || metaService.normalizeAdAccountId(String(set.account_id || '')) !== act) {
    throw publishError('Esse conjunto não é da conta de anúncios deste cliente. Nada foi criado.', { status: 403 });
  }
  if (ref && String(ref.adset_id || '') !== String(set.id)) {
    throw publishError('O anúncio de referência não está neste conjunto. Nada foi criado.', { status: 422 });
  }
}

// Criativo + anúncio PAUSADOS para um conjunto existente. Página, Instagram, botão e saudação do
// WhatsApp vêm do anúncio de referência (quando ele tem); o que o anúncio novo define vence.
// Melhorias de criativo (Advantage+) sempre desligadas. Função pura (testável sem a Meta).
function buildExistingAdSetRequests(account, ctx, info, ads, { urlTags = '' } = {}) {
  const m = account.meta || {};
  const act = metaService.normalizeAdAccountId(m.adAccountId || '');
  const set = info.set || {};
  const refStory = (info.ref && info.ref.creative && info.ref.creative.object_story_spec) || {};
  const refData = refStory.video_data || refStory.link_data || {};
  const objective = set.destination_type === 'WHATSAPP' ? 'mensagens' : 'outro';
  const meta = { pageId: refStory.page_id || m.pageId, igBusinessId: refStory.instagram_user_id || m.igBusinessId };
  if (!meta.pageId) throw publishError('Sem Página do Facebook: nem o anúncio de referência nem o cadastro do cliente têm uma.', { status: 422 });
  const tags = String(urlTags || '').replace(/^\?/, '');
  const warn = (w) => ctx.warnings.push(w);
  const assetIds = [];
  for (const ad of ads) {
    const id = ad.creative.assetId;
    if (id && !assetIds.includes(id)) assetIds.push(id);
  }
  const requests = assetIds.map((id, i) => ({
    key: `image_${i + 1}`, label: `Imagem ${i + 1}`, method: 'POST', path: `${act}/adimages`,
    params: { bytes: `{imgb64_${i}}` }, pick: imageHashOf, sets: `imghash_${i}`,
  }));
  ads.forEach((ad, k) => {
    const c = ad.creative;
    if (objective !== 'mensagens' && !/^https:\/\//.test(String(c.link || ''))) {
      throw publishError(`Informe o link de destino do anúncio "${ad.name}" (começando com https://).`, { status: 422 });
    }
    const isVideo = !!c.videoId;
    let storySpec;
    if (isVideo) {
      const video = (ctx.videos || {})[c.videoId];
      if (!video) throw publishError(`O vídeo do anúncio "${ad.name}" não foi encontrado. Envie o vídeo de novo.`);
      storySpec = storyForVideo(meta, objective, c, video, warn, ad.name);
    } else {
      storySpec = storyFor(meta, objective, c, `{imghash_${assetIds.indexOf(c.assetId)}}`, tags, warn, ad.name);
    }
    const data = storySpec.video_data || storySpec.link_data;
    if (objective === 'mensagens') {
      if (refData.call_to_action && refData.call_to_action.type) data.call_to_action = JSON.parse(JSON.stringify(refData.call_to_action));
      if (!data.page_welcome_message && refData.page_welcome_message) data.page_welcome_message = refData.page_welcome_message;
    }
    const creativeParams = {
      name: `${ad.name} | Criativo`.slice(0, 255),
      object_story_spec: storySpec,
      degrees_of_freedom_spec: creativeOptOutSpec(),
    };
    if (isVideo && tags) creativeParams.url_tags = tags;
    requests.push({
      key: `creative_${k + 1}`, label: `Criativo: ${ad.name}`, method: 'POST', path: `${act}/adcreatives`,
      params: creativeParams, pick: (r) => r.id, sets: `creative_${k}`,
      record: { key: `creative_${k + 1}`, type: 'creative', name: ad.name }, optOutCreative: true,
    });
    requests.push({
      key: `ad_${k + 1}`, label: `Anúncio: ${ad.name}`, method: 'POST', path: `${act}/ads`,
      params: { name: ad.name, adset_id: String(set.id), creative: { creative_id: `{creative_${k}}` }, status: 'PAUSED' },
      pick: (r) => r.id, sets: `ad_${k}`, record: { key: `ad_${k + 1}`, type: 'ad', name: ad.name },
    });
  });
  assertCreatesPaused(requests);
  return { requests, assetIds, objective };
}

async function adNamesInAdSet(adSetId) {
  const names = new Set();
  let after = '';
  for (let page = 0; page < 10; page += 1) {
    const params = { fields: 'name', limit: 100 };
    if (after) params.after = after;
    const got = await metaRequest('GET', `${adSetId}/ads`, params);
    (got.data || []).forEach((a) => names.add(String(a.name || '').trim().toLowerCase()));
    after = got.paging && got.paging.next && got.paging.cursors && got.paging.cursors.after;
    if (!after) break;
  }
  return names;
}

/**
 * Anúncios novos (PAUSADOS) num conjunto que já existe na Meta, mesmo que não tenha sido criado
 * pelo módulo. Não cria nem altera campanha ou conjunto. `dryRun` monta tudo e devolve a prévia
 * sem criar criativo nem anúncio.
 */
async function appendAdsToExistingAdSet(account, { adSetId, referenceAdId, ads, images = {}, videos = {}, urlTags = '', dryRun = false }) {
  const r = readiness('meta');
  if (!r.ok) throw publishError(`Publicação real desligada. Falta configurar: ${r.missing.join(', ')}.`, { status: 409 });
  const live = r.mode === 'real';
  const planned = ads.map((ad) => ({ name: ad.name, creative: spec.resolveAdCreative({}, ad), optOutCreative: true }));
  let info;
  if (live) {
    const set = await metaRequest('GET', adSetId, { fields: 'id,name,account_id,campaign_id,status,effective_status,destination_type' });
    const ref = referenceAdId
      ? await metaRequest('GET', referenceAdId, { fields: 'id,name,adset_id,creative{id,object_story_spec}' })
      : null;
    checkExistingAdSet(account, set, ref);
    info = { set, ref };
  } else {
    info = { set: { id: adSetId, name: '<conjunto>', destination_type: 'WHATSAPP' }, ref: null };
  }
  const objective = info.set.destination_type === 'WHATSAPP' ? 'mensagens' : 'outro';
  const tmp = { name: '', currency: (account.meta && account.meta.currency) || 'BRL', spec: { objective, adSets: [{ name: info.set.name, ads: planned }] } };
  const ctx = await resolveMetaContext(tmp, account, live, videos, { skipTargeting: true });
  const { requests, assetIds } = buildExistingAdSetRequests(account, ctx, info, planned, { urlTags });
  const adSet = { id: String(info.set.id), name: info.set.name, campaignId: info.set.campaign_id || null };
  const reference = info.ref ? { id: info.ref.id, name: info.ref.name } : null;

  if (!live || dryRun) {
    const vars = {};
    assetIds.forEach((id, i) => { vars[`imgb64_${i}`] = '<imagem em base64>'; });
    const created = [];
    requests.forEach((q) => {
      const fake = `SIMULADO-${q.key}-${crypto.randomBytes(4).toString('hex')}`;
      vars[q.sets] = fake;
      if (q.record) created.push({ type: q.record.type, name: q.record.name, id: fake, adSetName: adSet.name });
    });
    return { mock: !live, dryRun: !!dryRun, adSet, reference, created, warnings: ctx.warnings, requests: previewOf(requests, vars, META_BASE) };
  }

  const existing = await adNamesInAdSet(adSet.id);
  const dup = planned.filter((a) => existing.has(a.name.trim().toLowerCase())).map((a) => a.name);
  if (dup.length) throw publishError(`Já existe anúncio com este nome no conjunto "${adSet.name}": ${dup.join(', ')}. Nada foi criado. Use outro nome.`, { status: 409 });

  const vars = {};
  assetIds.forEach((id, i) => {
    const img = images[id];
    if (!img || !img.data) throw publishError('Imagem do anúncio não encontrada. Envie a imagem de novo.', { status: 400 });
    vars[`imgb64_${i}`] = Buffer.from(img.data).toString('base64');
  });
  const out = await runRequests(requests, vars, ctx);
  out.created.forEach((c) => { c.adSetName = adSet.name; });
  return { mock: false, dryRun: false, adSet, reference, ids: out.ids, created: out.created, warnings: ctx.warnings };
}

/**
 * Troca a mensagem padrão do WhatsApp (saudação e perguntas rápidas) de um anúncio que já existe.
 * Na Meta o criativo não se edita: lê o criativo atual do anúncio, cria um criativo idêntico só
 * com o modelo de mensagem novo (melhorias de criativo desligadas) e aponta o MESMO anúncio para
 * ele. O anúncio, o histórico e o status (ativo ou pausado) ficam como estavam; a Meta pode
 * mandar o anúncio de novo para revisão. Não cria anúncio, conjunto nem campanha.
 * `dryRun` só mostra o antes e o depois, sem criar nem alterar nada.
 */
function parseWelcome(raw) {
  if (!raw) return null;
  try { const o = typeof raw === 'string' ? JSON.parse(raw) : raw; return o && typeof o === 'object' ? o : null; } catch (_) { return null; }
}

// Função pura: devolve o modelo novo (objeto) e o resumo antes/depois.
function rewriteWelcome(welcome, { greeting, iceBreakers }) {
  const w = JSON.parse(JSON.stringify(welcome));
  const tf = w.text_format || (w.text_format = { customer_action_type: 'ice_breakers', message: {} });
  tf.message = tf.message || {};
  const before = {
    greeting: (tf.message.text || ''),
    iceBreakers: ((tf.message.ice_breakers || []).map((i) => i.title)),
  };
  if (greeting) {
    tf.message.text = greeting;
    for (const k of ['image_format', 'video_format']) {
      if (w[k] && w[k].message) w[k].message.text = greeting;
    }
  }
  if (iceBreakers && iceBreakers.length) {
    if (tf.customer_action_type !== 'ice_breakers') {
      throw publishError('Este anúncio não usa perguntas rápidas (ice breakers) no WhatsApp. Nada foi alterado.', { status: 422 });
    }
    const old = tf.message.ice_breakers || [];
    if (old.length && old.length !== iceBreakers.length) {
      throw publishError(`O modelo atual tem ${old.length} pergunta(s) rápida(s); envie a mesma quantidade (${iceBreakers.length} enviada). Nada foi alterado.`, { status: 422 });
    }
    tf.message.ice_breakers = iceBreakers.map((title, i) => ({ ...(old[i] || {}), title }));
  }
  const after = { greeting: tf.message.text || '', iceBreakers: (tf.message.ice_breakers || []).map((i) => i.title) };
  return { welcome: w, before, after };
}

async function replaceAdWhatsappMessage(account, { adId, greeting = '', iceBreakers = [], dryRun = false }) {
  const r = readiness('meta');
  if (!r.ok) throw publishError(`Publicação real desligada. Falta configurar: ${r.missing.join(', ')}.`, { status: 409 });
  if (r.mode !== 'real') throw publishError('Modo de teste: não há anúncio real para alterar.', { status: 409 });
  const act = metaService.normalizeAdAccountId((account.meta || {}).adAccountId || '');
  const ad = await metaRequest('GET', adId, { fields: 'id,name,account_id,adset_id,status,effective_status,creative{id,name,object_story_spec,url_tags}' });
  if (!ad || !ad.id) throw publishError('Anúncio não encontrado na Meta. Nada foi alterado.', { status: 404 });
  if (!act || metaService.normalizeAdAccountId(String(ad.account_id || '')) !== act) {
    throw publishError('Esse anúncio não é da conta de anúncios deste cliente. Nada foi alterado.', { status: 403 });
  }
  const cr = ad.creative || {};
  const story = cr.object_story_spec;
  const key = story && (story.video_data ? 'video_data' : story.link_data ? 'link_data' : null);
  if (!key) throw publishError('Não consegui ler o criativo deste anúncio (precisa ser de vídeo ou imagem simples). Nada foi alterado.', { status: 422 });
  const welcome = parseWelcome(story[key].page_welcome_message);
  if (!welcome) throw publishError('Este anúncio não tem mensagem padrão do WhatsApp para trocar. Nada foi alterado.', { status: 422 });
  const rw = rewriteWelcome(welcome, { greeting, iceBreakers });
  const same = JSON.stringify(rw.before) === JSON.stringify(rw.after);
  const summary = { ad: { id: ad.id, name: ad.name, status: ad.status, effectiveStatus: ad.effective_status, adSetId: ad.adset_id }, creativeAnteriorId: cr.id, antes: rw.before, depois: rw.after, dryRun: !!dryRun };
  if (same) throw publishError('A mensagem nova é igual à atual. Nada foi alterado.', { status: 422 });
  if (dryRun) return { ...summary, alterado: false };
  const newStory = JSON.parse(JSON.stringify(story));
  newStory[key].page_welcome_message = JSON.stringify(rw.welcome);
  // A leitura devolve image_hash e image_url juntos; a Meta só aceita um dos dois na criação.
  if (newStory[key].image_hash && newStory[key].image_url) delete newStory[key].image_url;
  const params = {
    name: `${ad.name} | Criativo (mensagem ${new Date().toISOString().slice(0, 10)})`.slice(0, 255),
    object_story_spec: newStory,
    degrees_of_freedom_spec: creativeOptOutSpec(),
  };
  if (cr.url_tags) params.url_tags = cr.url_tags;
  const made = await metaRequest('POST', `${act}/adcreatives`, params);
  try {
    await metaRequest('POST', ad.id, { creative: { creative_id: made.id } });
  } catch (err) {
    err.partialCreated = [{ type: 'creative', id: made.id }];
    err.message = `${err.message} (o criativo novo ${made.id} foi criado, mas o anúncio continua com o antigo)`;
    throw err;
  }
  return { ...summary, alterado: true, creativeNovoId: made.id };
}

/* ===================== Google (Pesquisa) ===================== */

function cleanCid(id) { return String(id || '').replace(/\D/g, ''); }

function buildGoogleMutate(draft, account, ctx) {
  const s = draft.spec;
  const cid = cleanCid(account.google.customerId);
  const base = `customers/${cid}`;
  const budgetRn = `${base}/campaignBudgets/-1`;
  const campaignRn = `${base}/campaigns/-2`;
  const adGroupRn = `${base}/adGroups/-3`;
  const micros = (v) => String(Math.round(v * 100) * 10000);
  const today = spec.todaySP();

  const campaign = {
    resourceName: campaignRn,
    name: draft.name,
    status: 'PAUSED',
    advertisingChannelType: 'SEARCH',
    campaignBudget: budgetRn,
    networkSettings: {
      targetGoogleSearch: true,
      targetSearchNetwork: s.searchPartners,
      targetContentNetwork: false,
      targetPartnerSearchNetwork: false,
    },
    geoTargetTypeSetting: { positiveGeoTargetType: 'PRESENCE' },
    containsEuPoliticalAdvertising: 'DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING',
  };
  if (s.bidding === 'maximize_clicks') campaign.targetSpend = s.cpcBid ? { cpcBidCeilingMicros: micros(s.cpcBid) } : {};
  if (s.bidding === 'maximize_conversions') campaign.maximizeConversions = {};
  if (s.bidding === 'manual_cpc') campaign.manualCpc = { enhancedCpcEnabled: false };
  if (s.startDate > today) campaign.startDateTime = `${s.startDate} 00:00:00`;
  if (s.endDate) campaign.endDateTime = `${s.endDate} 23:59:59`;

  const ops = [
    { campaignBudgetOperation: { create: { resourceName: budgetRn, name: `${draft.name} | Orçamento ${draft.id.slice(0, 6)}`, amountMicros: micros(s.budget), deliveryMethod: 'STANDARD', explicitlyShared: false } } },
    { campaignOperation: { create: campaign } },
  ];
  const locations = ctx.cityGeo.length ? ctx.cityGeo : [`geoTargetConstants/${spec.GOOGLE_COUNTRIES[s.country]}`];
  locations.forEach((g) => ops.push({ campaignCriterionOperation: { create: { campaign: campaignRn, location: { geoTargetConstant: g } } } }));
  ops.push({ campaignCriterionOperation: { create: { campaign: campaignRn, language: { languageConstant: `languageConstants/${spec.LANGUAGES[s.language]}` } } } });
  s.negatives.forEach((text) => ops.push({ campaignCriterionOperation: { create: { campaign: campaignRn, negative: true, keyword: { text, matchType: 'BROAD' } } } }));

  const adGroup = { resourceName: adGroupRn, name: `${draft.name} | Grupo 1`, campaign: campaignRn, status: 'ENABLED', type: 'SEARCH_STANDARD' };
  if (s.bidding === 'manual_cpc') adGroup.cpcBidMicros = micros(s.cpcBid);
  ops.push({ adGroupOperation: { create: adGroup } });
  s.keywords.forEach((k) => ops.push({ adGroupCriterionOperation: { create: { adGroup: adGroupRn, status: 'ENABLED', keyword: { text: k.text, matchType: k.match } } } }));
  const rsa = { headlines: s.headlines.map((text) => ({ text })), descriptions: s.descriptions.map((text) => ({ text })) };
  if (s.path1) rsa.path1 = s.path1;
  if (s.path1 && s.path2) rsa.path2 = s.path2;
  ops.push({ adGroupAdOperation: { create: { adGroup: adGroupRn, status: 'ENABLED', ad: { finalUrls: [s.finalUrl], responsiveSearchAd: rsa } } } });

  return { url: `https://googleads.googleapis.com/${GOOGLE_API}/${base}/googleAds:mutate`, body: { mutateOperations: ops } };
}

async function googlePost(url, body, token) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      'developer-token': config.google.developerToken,
      'login-customer-id': cleanCid(config.google.loginCustomerId),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const json = await res.json().catch(() => ({ error: { message: `HTTP ${res.status}` } }));
  if (json.error) {
    const details = (json.error.details || []).flatMap((d) => d.errors || [])
      .map((e) => `${e.errorCode ? Object.values(e.errorCode).join('/') : ''} ${e.message || ''}`.trim());
    const all = `${json.error.message}${details.length ? ': ' + details.join(' | ') : ''}`;
    let hint = '';
    if (/DEVELOPER_TOKEN_NOT_APPROVED|only approved for use with test accounts/i.test(all)) hint = ' (o developer token ainda está em "Acesso de teste"; peça acesso Básico ou Standard no Centro de API da MCC)';
    else if (/USER_PERMISSION_DENIED|CUSTOMER_NOT_ENABLED/i.test(all)) hint = ' (a MCC não gerencia essa conta ou a conta não está ativa)';
    throw publishError(`Google Ads: ${all}${hint}`);
  }
  return json;
}

async function publishGoogle(draft, account, live) {
  const s = draft.spec;
  const warnings = [];
  if (s.bidding === 'maximize_conversions') warnings.push('Maximizar conversões só funciona bem com conversões configuradas na conta do Google Ads.');
  if (!live) {
    const cityGeo = s.cities.map((c) => `<geoTargetConstant da cidade "${c}">`);
    const { url, body } = buildGoogleMutate(draft, account, { cityGeo });
    const fake = `SIMULADO-${crypto.randomBytes(4).toString('hex')}`;
    return {
      mock: true, platform: 'google', ids: { campaign: `customers/${cleanCid(account.google.customerId)}/campaigns/${fake}` },
      warnings, requests: [{ label: 'Criação em lote (orçamento, campanha, segmentação, grupo, palavras-chave e anúncio)', method: 'POST', url, params: body }],
    };
  }
  const token = await googleService.getAccessToken();
  const cid = cleanCid(account.google.customerId);
  const info = await googleService.runGAQL(cid, 'SELECT customer.currency_code, customer.time_zone FROM customer LIMIT 1', token, 'conta');
  const currency = info[0]?.customer?.currencyCode;
  if (currency && currency !== draft.currency) {
    throw publishError(`A conta do Google Ads está em ${currency}, mas o rascunho foi feito em ${draft.currency}. Ajuste o orçamento antes de publicar.`);
  }
  const cityGeo = [];
  if (s.cities.length) {
    const r = await googlePost(`https://googleads.googleapis.com/${GOOGLE_API}/geoTargetConstants:suggest`, {
      locale: s.language, countryCode: s.country, locationNames: { names: s.cities },
    }, token);
    for (const city of s.cities) {
      const hit = (r.geoTargetConstantSuggestions || []).find((x) => x.searchString === city && x.geoTargetConstant?.targetType === 'City')
        || (r.geoTargetConstantSuggestions || []).find((x) => x.searchString === city);
      if (!hit) throw publishError(`O Google não encontrou a cidade "${city}". Confira o nome no rascunho.`);
      cityGeo.push(hit.geoTargetConstant.resourceName);
    }
  }
  const { url, body } = buildGoogleMutate(draft, account, { cityGeo });
  const out = await googlePost(url, body, token);
  const campaignRn = (out.mutateOperationResponses || []).map((x) => x.campaignResult?.resourceName).find(Boolean);
  return { mock: false, platform: 'google', ids: { campaign: campaignRn || null }, warnings };
}

/* ===================== Entrada ===================== */

async function publish(draft, account, { image, images, videos } = {}) {
  const r = readiness(draft.platform);
  if (!r.ok) throw publishError(`Publicação real desligada. Falta configurar: ${r.missing.join(', ')}.`, { status: 409 });
  const live = r.mode === 'real';
  if (draft.platform === 'meta') {
    if (spec.isStructureOnly(draft.spec) || !spec.hasAnyAd(draft.spec)) {
      return publishMeta(draft, account, {}, live, {});
    }
    const ids = spec.collectAssetIds(draft.spec, draft.name);
    const videoIds = spec.collectVideoIds(draft.spec, draft.name);
    const map = { ...(images || {}) };
    if (image && ids.length === 1 && !map[ids[0]]) map[ids[0]] = image;
    if (!ids.length && !videoIds.length) {
      throw publishError('Imagem ou vídeo do anúncio não encontrado. Envie de novo.', { status: 400 });
    }
    if (ids.some((id) => !map[id])) {
      throw publishError('Imagem do anúncio não encontrada. Envie a imagem de novo.', { status: 400 });
    }
    if (videoIds.some((id) => !(videos || {})[id])) {
      throw publishError('Vídeo do anúncio não encontrado. Envie o vídeo de novo.', { status: 400 });
    }
    return publishMeta(draft, account, map, live, videos || {});
  }
  return publishGoogle(draft, account, live);
}

// Confere se o token da Meta tem ads_management (necessário pra criar anúncios).
async function metaWriteCheck() {
  if (config.useMockData || !config.meta.systemUserToken) return null;
  try {
    const r = await metaRequest('GET', 'me/permissions');
    const granted = (r.data || []).filter((p) => p.status === 'granted').map((p) => p.permission);
    return granted.includes('ads_management');
  } catch (_) {
    return null;
  }
}

module.exports = {
  publish, appendAds, buildAppendRequests, appendAdsToExistingAdSet, buildExistingAdSetRequests, checkExistingAdSet, welcomeMessage, readiness, metaWriteCheck, buildMetaRequests, buildGoogleMutate, minorUnits, tzSuffix, metaRequest, googlePost, GOOGLE_API,
  creativeOptOutSpec, ADVANTAGE_CREATIVE_FEATURES, replaceAdWhatsappMessage, rewriteWelcome,
};
