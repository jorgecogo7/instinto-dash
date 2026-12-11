/**
 * Campanhas: rascunho, aprovação e publicação (sempre PAUSADA) na Meta e no Google.
 * Montado em /api/campaigns/:clientId, só para a agência (requireAdminAuth).
 * Cliente logado nunca chega aqui (403 no middleware).
 *
 * Fluxo: rascunho -> pending_approval -> publishing -> published | failed
 * Quem pode o quê:
 *   - criar, editar, pedir aprovação: qualquer sessão da agência (admin hoje;
 *     os agentes gestores de tráfego no futuro)
 *   - aprovar e publicar, pedir ajustes: só o admin
 */
const express = require('express');
const crypto = require('crypto');
const config = require('../config');
const accountsStore = require('../data/accountsStore');
const store = require('../data/campaignsStore');
const spec = require('../lib/campaignSpec');
const publisher = require('../services/campaignPublisher');
const metaService = require('../services/metaService');
const metaVideo = require('../services/metaVideo');
const videoUploads = require('../services/videoUploads');
const cityLookup = require('../services/cityLookup');
const clientHistory = require('../lib/clientHistory');

const router = express.Router({ mergeParams: true });

const EDITABLE = ['draft', 'pending_approval', 'failed'];
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

const who = (req) => ({ by: req.user.username || 'desconhecido', role: req.user.role || 'admin' });
const isAdmin = (req) => req.user.role === 'admin';
function logEntry(req, action, detail) {
  return { at: new Date().toISOString(), ...who(req), action, ...(detail ? { detail } : {}) };
}
const clean = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

// Carrega o cliente da URL; 404 se não existir. Nada de dado de outro cliente.
async function loadClient(req, res) {
  const accounts = await accountsStore.getAll();
  const account = accounts.find((a) => a.id === req.params.clientId);
  if (!account) { res.status(404).json({ error: 'Cliente não encontrado.' }); return null; }
  return account;
}
function currencyOf(account) { return (account.meta && account.meta.currency) || 'BRL'; }

function clientSummary(account) {
  const m = account.meta || {};
  const g = account.google || {};
  return {
    id: account.id,
    name: account.name,
    currency: currencyOf(account),
    meta: { status: m.status || 'not_connected', adAccountId: m.adAccountId || null, pageId: m.pageId || null, igBusinessId: m.igBusinessId || null, accountName: m.accountName || null },
    google: { status: g.status || 'not_connected', customerId: g.customerId || null },
  };
}

// GET /api/campaigns/:clientId : resumo do cliente, o que está habilitado e os rascunhos.
router.get('/', async (req, res) => {
  const account = await loadClient(req, res);
  if (!account) return;
  const drafts = await store.list(account.id);
  const metaReady = publisher.readiness('meta');
  const googleReady = publisher.readiness('google');
  res.json({
    client: clientSummary(account),
    capabilities: {
      mode: config.useMockData ? 'mock' : 'real',
      canPublish: isAdmin(req),
      meta: { ready: metaReady.ok, missing: metaReady.missing, adsManagement: req.query.check === '1' ? await publisher.metaWriteCheck() : undefined, apiVersion: config.campaigns.metaApiVersion },
      google: { ready: googleReady.ok, missing: googleReady.missing, types: ['search'] },
    },
    drafts: drafts.map(listItem),
  });
});

function adCounts(d) {
  if (d.platform !== 'meta' || !d.spec) return {};
  const sets = Array.isArray(d.spec.adSets) && d.spec.adSets.length ? d.spec.adSets : null;
  if (!sets) return { adSetCount: 1, adCount: 1 };
  return {
    adSetCount: sets.length,
    adCount: sets.reduce((n, s) => n + ((s.ads && s.ads.length) || 0), 0),
  };
}

function listItem(d) {
  return {
    id: d.id, platform: d.platform, name: d.name, status: d.status, currency: d.currency,
    budget: d.spec.budget, budgetType: d.platform === 'google' ? 'daily' : d.spec.budgetType,
    objective: d.platform === 'meta' ? d.spec.objective : 'search',
    startDate: d.spec.startDate, endDate: d.spec.endDate,
    ...adCounts(d),
    createdAt: d.createdAt, updatedAt: d.updatedAt, createdBy: d.createdBy,
    mock: d.publish ? !!d.publish.mock : undefined,
  };
}

async function loadMetaAssets(account, draft) {
  if (draft.platform !== 'meta') return { images: null, videos: null, problems: [] };
  if (spec.isStructureOnly(draft.spec)) return { images: {}, videos: {}, problems: [] };
  const ids = spec.collectAssetIds(draft.spec, draft.name);
  const images = {};
  const missing = [];
  for (const id of ids) {
    const img = await store.getAsset(account.id, id);
    if (!img) missing.push(id);
    else images[id] = img;
  }
  const problems = spec.describeMissingAssets(draft.spec, draft.name, missing);
  const videoIds = spec.collectVideoIds(draft.spec, draft.name);
  const videos = {};
  const missingVideos = [];
  for (const id of videoIds) {
    let rec = await store.getVideo(account.id, id);
    if (!rec) { missingVideos.push(id); continue; }
    rec = await refreshVideo(account, rec);
    videos[id] = rec;
    if (rec.status === 'error') problems.push(`O vídeo "${rec.name}" deu erro no processamento da Meta. Converta para MP4 H.264 e envie de novo.`);
    else if (rec.status !== 'ready') problems.push(`O vídeo "${rec.name}" ainda está sendo processado pela Meta. Espere ele ficar pronto e tente de novo.`);
  }
  if (missingVideos.length) problems.push(...spec.describeMissingVideos(draft.spec, draft.name, missingVideos));
  return { images, videos, problems };
}

function publishSummary(result) {
  if (result.created && result.created.length) {
    const label = { campaign: 'campanha', adset: 'conjunto', creative: 'criativo', ad: 'anúncio' };
    return result.created.map((c) => `${label[c.type] || c.type}${c.name ? ` "${c.name}"` : ''} ${c.id}`).join(', ');
  }
  return Object.entries(result.ids || {}).map(([k, v]) => `${k}: ${v}`).join(', ');
}

function publishHistoryText(draft) {
  const mock = !!(draft.publish && draft.publish.mock);
  const where = draft.platform === 'google' ? 'no Google Ads' : 'na Meta';
  const summary = publishSummary({
    created: (draft.publish && draft.publish.created) || [],
    ids: (draft.publish && draft.publish.ids) || {},
  });
  const extra = draft.platform === 'google'
    ? 'A publicação inclui orçamento, grupo de anúncios, palavras-chave e anúncio.'
    : 'A publicação inclui orçamento, conjuntos, público e criativos.';
  const head = mock
    ? `Simulação: publicou a campanha "${draft.name}" pausada ${where} (nada foi enviado à plataforma).`
    : `Publicou a campanha "${draft.name}" pausada ${where}.`;
  return `${head} ${extra}${summary ? ` ${summary}.` : ''}`;
}

router.get('/drafts/:id', async (req, res) => {
  const account = await loadClient(req, res);
  if (!account) return;
  const draft = await store.get(account.id, req.params.id);
  if (!draft) return res.status(404).json({ error: 'Rascunho não encontrado.' });
  res.json({ ...draft, problems: spec.validate(draft.platform, draft.spec, { account }) });
});

// POST /drafts {platform, name, spec}
router.post('/drafts', async (req, res) => {
  const account = await loadClient(req, res);
  if (!account) return;
  const platform = req.body.platform;
  if (!['meta', 'google'].includes(platform)) return res.status(400).json({ error: 'Plataforma deve ser "meta" ou "google".' });
  const name = clean(req.body.name, 200);
  if (!name) return res.status(400).json({ error: 'Dê um nome para a campanha.' });
  const now = new Date().toISOString();
  const draft = {
    id: crypto.randomUUID(),
    platform,
    name,
    notes: clean(req.body.notes, 2000),
    status: 'draft',
    currency: currencyOf(account),
    spec: spec.sanitize(platform, req.body.spec || {}),
    createdAt: now,
    updatedAt: now,
    createdBy: who(req),
    log: [logEntry(req, 'criou')],
  };
  await store.add(account.id, draft);
  res.status(201).json({ ...draft, problems: spec.validate(platform, draft.spec, { account }) });
});

// PATCH /drafts/:id {name?, notes?, spec?}
router.patch('/drafts/:id', async (req, res) => {
  const account = await loadClient(req, res);
  if (!account) return;
  const draft = await store.get(account.id, req.params.id);
  if (!draft) return res.status(404).json({ error: 'Rascunho não encontrado.' });
  if (!EDITABLE.includes(draft.status)) return res.status(409).json({ error: 'Campanha já publicada (ou publicando) não pode ser editada aqui.' });
  const prev = draft.status;
  if (req.body.name !== undefined) {
    const name = clean(req.body.name, 200);
    if (!name) return res.status(400).json({ error: 'Dê um nome para a campanha.' });
    draft.name = name;
  }
  if (req.body.notes !== undefined) draft.notes = clean(req.body.notes, 2000);
  if (req.body.spec !== undefined) draft.spec = spec.sanitize(draft.platform, req.body.spec || {});
  draft.updatedAt = new Date().toISOString();
  // Mexeu depois de pedir aprovação: volta pra rascunho, a aprovação tem que ver a versão final.
  draft.status = 'draft';
  draft.log.push(logEntry(req, 'editou', prev === 'pending_approval' ? 'voltou para rascunho (precisa de nova aprovação)' : undefined));
  const saved = await store.save(account.id, draft, [prev]);
  if (!saved) return res.status(409).json({ error: 'O rascunho mudou enquanto você editava. Recarregue.' });
  res.json({ ...saved, problems: spec.validate(saved.platform, saved.spec, { account }) });
});

router.delete('/drafts/:id', async (req, res) => {
  const account = await loadClient(req, res);
  if (!account) return;
  const removed = await store.remove(account.id, req.params.id);
  if (!removed) return res.status(404).json({ error: 'Rascunho não encontrado (ou já publicado, que não se apaga daqui).' });
  res.status(204).end();
});

// POST /drafts/:id/request-approval : checagem completa e fila de aprovação.
router.post('/drafts/:id/request-approval', async (req, res) => {
  const account = await loadClient(req, res);
  if (!account) return;
  const draft = await store.get(account.id, req.params.id);
  if (!draft) return res.status(404).json({ error: 'Rascunho não encontrado.' });
  if (!['draft', 'failed'].includes(draft.status)) return res.status(409).json({ error: `Status atual não permite pedir aprovação (${draft.status}).` });
  const problems = spec.validate(draft.platform, draft.spec, { account });
  problems.push(...(await loadMetaAssets(account, draft)).problems);
  if (problems.length) return res.status(422).json({ error: 'O rascunho ainda tem pendências.', problems });
  const prev = draft.status;
  draft.status = 'pending_approval';
  draft.updatedAt = new Date().toISOString();
  draft.approvalRequest = { at: draft.updatedAt, ...who(req), note: clean(req.body.note, 1000) };
  draft.log.push(logEntry(req, 'pediu aprovação', draft.approvalRequest.note || undefined));
  const saved = await store.save(account.id, draft, [prev]);
  if (!saved) return res.status(409).json({ error: 'O rascunho mudou no meio do caminho. Recarregue.' });
  res.json(saved);
});

// POST /drafts/:id/reject {note} : só admin. Volta pra rascunho com o pedido de ajuste.
router.post('/drafts/:id/reject', async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Só o administrador aprova ou devolve campanhas.' });
  const account = await loadClient(req, res);
  if (!account) return;
  const draft = await store.get(account.id, req.params.id);
  if (!draft) return res.status(404).json({ error: 'Rascunho não encontrado.' });
  if (draft.status !== 'pending_approval') return res.status(409).json({ error: 'Só dá pra devolver campanha que está aguardando aprovação.' });
  draft.status = 'draft';
  draft.updatedAt = new Date().toISOString();
  draft.log.push(logEntry(req, 'pediu ajustes', clean(req.body.note, 1000) || undefined));
  const saved = await store.save(account.id, draft, ['pending_approval']);
  if (!saved) return res.status(409).json({ error: 'O rascunho mudou no meio do caminho. Recarregue.' });
  res.json(saved);
});

// POST /drafts/:id/publish : só admin, só depois de pedida a aprovação. Cria tudo PAUSADO.
router.post('/drafts/:id/publish', async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Só o administrador aprova e publica campanhas.' });
  const account = await loadClient(req, res);
  if (!account) return;
  const draft = await store.get(account.id, req.params.id);
  if (!draft) return res.status(404).json({ error: 'Rascunho não encontrado.' });
  if (draft.status !== 'pending_approval') {
    return res.status(409).json({ error: draft.status === 'published' ? 'Essa campanha já foi publicada.' : 'Envie para aprovação antes de publicar.' });
  }
  // Rechecagem com os dados atuais do cliente (as integrações podem ter mudado).
  const problems = spec.validate(draft.platform, draft.spec, { account });
  const assets = await loadMetaAssets(account, draft);
  problems.push(...assets.problems);
  if (problems.length) return res.status(422).json({ error: 'O rascunho tem pendências.', problems });
  const ready = publisher.readiness(draft.platform);
  if (!ready.ok) return res.status(409).json({ error: `Publicação real desligada. Falta configurar: ${ready.missing.join(', ')}.`, missing: ready.missing });

  // Trava: só uma publicação por rascunho, mesmo com dois cliques simultâneos.
  const approvedAt = new Date().toISOString();
  draft.status = 'publishing';
  draft.approval = { at: approvedAt, ...who(req) };
  draft.log.push(logEntry(req, 'aprovou e mandou publicar (pausada)'));
  const locked = await store.save(account.id, draft, ['pending_approval']);
  if (!locked) return res.status(409).json({ error: 'Essa campanha já está sendo publicada.' });

  try {
    const result = await publisher.publish(draft, account, { images: assets.images, videos: assets.videos });
    draft.status = 'published';
    draft.publish = { at: new Date().toISOString(), ...who(req), mock: result.mock, ids: result.ids, created: result.created, warnings: result.warnings || [], requests: result.requests };
    draft.log.push(logEntry(req, result.mock ? 'publicou (simulação, nada enviado)' : 'publicou PAUSADA', publishSummary(result)));
  } catch (err) {
    console.error('Publicação de campanha falhou:', err.message);
    draft.status = 'failed';
    draft.publish = { at: new Date().toISOString(), ...who(req), error: err.message, partialIds: err.partial || {}, partialCreated: err.partialCreated || [] };
    const partial = (err.partialCreated && err.partialCreated.length)
      ? publishSummary({ created: err.partialCreated })
      : Object.entries(err.partial || {}).map(([k, v]) => `${k}: ${v}`).join(', ');
    draft.log.push(logEntry(req, 'falhou ao publicar', partial ? `${err.message} | criado (pausado): ${partial}` : err.message));
  }
  draft.updatedAt = new Date().toISOString();
  await store.save(account.id, draft, ['publishing']);
  if (draft.status === 'published') {
    await clientHistory.systemChange(account.id, {
      platform: draft.platform === 'google' ? 'google' : 'meta',
      type: 'campanha',
      description: publishHistoryText(draft),
    });
  } else if (draft.publish && Array.isArray(draft.publish.partialCreated) && draft.publish.partialCreated.length) {
    await clientHistory.systemChange(account.id, {
      platform: draft.platform === 'google' ? 'google' : 'meta',
      type: 'campanha',
      description: `A publicação da campanha "${draft.name}" parou no meio. O que a plataforma já criou ficou pausado: ${publishSummary({ created: draft.publish.partialCreated })}.`,
    });
  }
  res.status(draft.status === 'published' ? 200 : 502).json(draft);
});

// Imagens e vídeos dos anúncios novos (os que entram numa campanha já publicada).
async function loadAppendAssets(account, draft, ads) {
  const images = {};
  const videos = {};
  const problems = [];
  for (const ad of ads) {
    const c = spec.resolveAdCreative(draft.spec, ad);
    if (c.assetId && !images[c.assetId]) {
      const img = await store.getAsset(account.id, c.assetId);
      if (!img) problems.push(`A imagem do anúncio "${ad.name}" não foi encontrada. Envie de novo.`);
      else images[c.assetId] = img;
    }
    if (c.videoId && !videos[c.videoId]) {
      let rec = await store.getVideo(account.id, c.videoId);
      if (!rec) { problems.push(`O vídeo do anúncio "${ad.name}" não foi encontrado. Envie de novo.`); continue; }
      rec = await refreshVideo(account, rec);
      videos[c.videoId] = rec;
      if (rec.status === 'error') problems.push(`O vídeo "${rec.name}" deu erro no processamento da Meta. Converta para MP4 H.264 e envie de novo.`);
      else if (rec.status !== 'ready') problems.push(`O vídeo "${rec.name}" ainda está sendo processado pela Meta. Espere ele ficar pronto e tente de novo.`);
    }
  }
  return { images, videos, problems };
}

// Nomes de anúncio que a campanha já tem (publicados, ou criados antes por aqui). Base do "sem duplicar".
function takenAdNames(draft) {
  const names = [];
  const plan = spec.expandMetaPlan(draft.spec, draft.name);
  plan.adSets.forEach((set) => set.ads.forEach((ad) => names.push(ad.name)));
  (draft.appendedAds || []).forEach((a) => names.push(a.name));
  ((draft.publish && draft.publish.created) || []).filter((c) => c.type === 'ad').forEach((c) => names.push(c.name));
  return names;
}

// POST /drafts/:id/append-ads {adSetName, ads:[{name, creative}]} : só admin, só em campanha já publicada.
// Cria só criativo + anúncio PAUSADOS dentro de um conjunto que a campanha já criou. Não duplica.
router.post('/drafts/:id/append-ads', async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Só o administrador adiciona anúncios a uma campanha publicada.' });
  const account = await loadClient(req, res);
  if (!account) return;
  const draft = await store.get(account.id, req.params.id);
  if (!draft) return res.status(404).json({ error: 'Rascunho não encontrado.' });
  if (draft.platform !== 'meta') return res.status(400).json({ error: 'Adicionar anúncios depois de publicar só existe para campanhas da Meta.' });
  if (draft.status !== 'published') {
    return res.status(409).json({ error: draft.status === 'publishing' ? 'Essa campanha está em publicação. Espere terminar.' : 'Só dá para adicionar anúncios a uma campanha já publicada (pausada).' });
  }
  const adSetName = clean(req.body.adSetName, 400);
  const sets = ((draft.publish && draft.publish.created) || []).filter((c) => c.type === 'adset');
  if (!sets.some((c) => c.name === adSetName)) {
    return res.status(422).json({ error: 'Escolha um conjunto que esta campanha já criou.', problems: ['Escolha um conjunto que esta campanha já criou.'] });
  }
  const prepared = spec.prepareAppendAds(draft.spec, req.body.ads, { existingNames: takenAdNames(draft), account });
  const assets = await loadAppendAssets(account, draft, prepared.ads);
  const problems = [...prepared.problems, ...assets.problems];
  if (problems.length) return res.status(422).json({ error: 'Os anúncios novos têm pendências.', problems });
  const ready = publisher.readiness('meta');
  if (!ready.ok) return res.status(409).json({ error: `Publicação real desligada. Falta configurar: ${ready.missing.join(', ')}.`, missing: ready.missing });

  // Trava: um envio por vez por campanha (dois cliques não duplicam anúncio).
  draft.status = 'publishing';
  const locked = await store.save(account.id, draft, ['published']);
  if (!locked) return res.status(409).json({ error: 'Essa campanha já está recebendo anúncios. Espere terminar.' });

  let status = 200;
  let body;
  try {
    const result = await publisher.appendAds(draft, account, { adSetName, ads: prepared.ads, images: assets.images, videos: assets.videos });
    const adsMade = result.created.filter((c) => c.type === 'ad');
    draft.appendedAds = [...(draft.appendedAds || []), ...adsMade.map((c) => ({ name: c.name, adSetName, id: c.id, at: new Date().toISOString(), ...who(req) }))];
    draft.publish = { ...draft.publish, created: [...(draft.publish.created || []), ...result.created], ids: { ...(draft.publish.ids || {}) } };
    draft.log.push(logEntry(req, result.mock ? 'adicionou anúncios (simulação, nada enviado)' : 'adicionou anúncios PAUSADOS', `${adSetName}: ${publishSummary(result)}`));
    body = { appended: result.created, warnings: result.warnings || [], mock: result.mock, requests: result.requests };
  } catch (err) {
    console.error('Adicionar anúncios falhou:', err.message);
    status = err.status && err.status >= 400 && err.status < 500 ? err.status : 502;
    // O que a Meta chegou a criar fica anotado (pausado) e o nome fica "usado", pra uma nova tentativa não duplicar.
    const partial = err.partialCreated || [];
    const adsMade = partial.filter((c) => c.type === 'ad');
    draft.appendedAds = [...(draft.appendedAds || []), ...adsMade.map((c) => ({ name: c.name, adSetName, id: c.id, at: new Date().toISOString(), ...who(req) }))];
    if (partial.length) draft.publish = { ...draft.publish, created: [...(draft.publish.created || []), ...partial.map((c) => ({ ...c, adSetName }))] };
    draft.log.push(logEntry(req, 'falhou ao adicionar anúncios', partial.length ? `${err.message} | criado (pausado): ${publishSummary({ created: partial })}` : err.message));
    body = { error: err.message, partial };
  }
  draft.status = 'published';
  draft.updatedAt = new Date().toISOString();
  await store.save(account.id, draft, ['publishing']);
  const createdNow = status === 200 ? (body.appended || []) : (body.partial || []);
  if (createdNow.length) {
    const sim = body.mock ? 'Simulação: ' : '';
    await clientHistory.systemChange(account.id, {
      platform: 'meta',
      type: 'criativo',
      description: `${sim}Adicionou anúncio(s) pausado(s) na campanha "${draft.name}", conjunto "${adSetName}": ${publishSummary({ created: createdNow })}.`,
    });
  }
  res.status(status).json({ ...body, draft });
});

// POST /adsets/:adSetId/append-ads {referenceAdId?, ads:[{name, creative}], urlTags?, dryRun?} : só admin.
// Anúncios novos num conjunto que já existe na Meta, mesmo feito fora do módulo (Gerenciador).
// Confere que o conjunto é da conta do cliente, herda Página/Instagram/botão do WhatsApp do anúncio
// de referência e cria só criativo + anúncio PAUSADOS. Não cria nem altera campanha ou conjunto.
router.post('/adsets/:adSetId/append-ads', async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Só o administrador adiciona anúncios a um conjunto da Meta.' });
  const account = await loadClient(req, res);
  if (!account) return;
  const adSetId = String(req.params.adSetId || '');
  const referenceAdId = req.body.referenceAdId == null || req.body.referenceAdId === '' ? '' : String(req.body.referenceAdId);
  if (!/^\d{5,30}$/.test(adSetId)) return res.status(400).json({ error: 'ID do conjunto inválido.' });
  if (referenceAdId && !/^\d{5,30}$/.test(referenceAdId)) return res.status(400).json({ error: 'ID do anúncio de referência inválido.' });
  const m = account.meta || {};
  if (!m.adAccountId) return res.status(422).json({ error: 'Este cliente não tem conta de anúncios da Meta cadastrada (aba Integrações).' });
  // A Página pode vir do anúncio de referência; sem referência, o cadastro precisa ter.
  const prepared = spec.prepareAppendAds({ objective: 'mensagens' }, req.body.ads, { account: referenceAdId ? null : account });
  const assets = await loadAppendAssets(account, { spec: {} }, prepared.ads);
  const problems = [...prepared.problems, ...assets.problems];
  if (problems.length) return res.status(422).json({ error: 'Os anúncios novos têm pendências.', problems });
  try {
    const result = await publisher.appendAdsToExistingAdSet(account, {
      adSetId, referenceAdId, ads: prepared.ads, images: assets.images, videos: assets.videos,
      urlTags: clean(req.body.urlTags, 500), dryRun: req.body.dryRun === true,
    });
    if (!result.dryRun && !result.mock) {
      console.info(`[campanhas] ${who(req).by} adicionou anúncios PAUSADOS no conjunto ${adSetId} (${account.id}): ${publishSummary(result)}`);
    }
    if (!result.dryRun && (result.created || []).length) {
      const sim = result.mock ? 'Simulação: ' : '';
      await clientHistory.systemChange(account.id, {
        platform: 'meta',
        type: 'criativo',
        description: `${sim}Adicionou anúncio(s) pausado(s) no conjunto ${adSetId} da Meta: ${publishSummary(result)}.`,
      });
    }
    return res.json({ appended: result.created, adSet: result.adSet, reference: result.reference, warnings: result.warnings || [], mock: result.mock, dryRun: result.dryRun, requests: result.requests });
  } catch (err) {
    console.error('Adicionar anúncios em conjunto existente falhou:', err.message);
    const status = err.status && err.status >= 400 && err.status < 500 ? err.status : 502;
    return res.status(status).json({ error: err.message, partial: err.partialCreated || [] });
  }
});

// POST /ads/:adId/whatsapp-message {greeting?, iceBreakers:[...], dryRun?} : só admin.
// Troca a mensagem padrão do WhatsApp (saudação e perguntas rápidas) de um anúncio que já existe:
// cria um criativo idêntico com o modelo novo e aponta o MESMO anúncio para ele (status mantido).
router.post('/ads/:adId/whatsapp-message', async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Só o administrador troca a mensagem padrão de um anúncio.' });
  const account = await loadClient(req, res);
  if (!account) return;
  const adId = String(req.params.adId || '');
  if (!/^\d{5,30}$/.test(adId)) return res.status(400).json({ error: 'ID do anúncio inválido.' });
  if (!(account.meta || {}).adAccountId) return res.status(422).json({ error: 'Este cliente não tem conta de anúncios da Meta cadastrada (aba Integrações).' });
  const greeting = clean(req.body.greeting, 300);
  const iceBreakers = Array.isArray(req.body.iceBreakers) ? req.body.iceBreakers.map((t) => clean(t, 200)).filter(Boolean) : [];
  if (!greeting && !iceBreakers.length) return res.status(400).json({ error: 'Informe a saudação e/ou as perguntas rápidas novas.' });
  if (iceBreakers.length > 4) return res.status(400).json({ error: 'No máximo 4 perguntas rápidas.' });
  const tooLong = iceBreakers.find((t) => t.length > 80);
  if (tooLong) return res.status(400).json({ error: `A pergunta rápida passa de 80 caracteres: "${tooLong}".` });
  if ([greeting, ...iceBreakers].some((t) => t.includes('\u2014'))) return res.status(400).json({ error: 'Sem travessão (—) nos textos.' });
  try {
    const result = await publisher.replaceAdWhatsappMessage(account, { adId, greeting, iceBreakers, dryRun: req.body.dryRun === true });
    if (result.alterado) {
      console.info(`[campanhas] ${who(req).by} trocou a mensagem do WhatsApp do anúncio ${adId} (${account.id})`);
      await clientHistory.systemChange(account.id, {
        platform: 'meta',
        type: 'criativo',
        description: `Trocou a mensagem padrão do WhatsApp do anúncio ${adId}.`,
      });
    }
    return res.json(result);
  } catch (err) {
    console.error('Trocar mensagem do WhatsApp do anúncio falhou:', err.message);
    const status = err.status && err.status >= 400 && err.status < 500 ? err.status : 502;
    return res.status(status).json({ error: err.message, partial: err.partialCreated || [] });
  }
});

// POST /assets {dataUrl, name} : imagem do criativo (JPG ou PNG, até 5 MB).
router.post('/assets', async (req, res) => {
  const account = await loadClient(req, res);
  if (!account) return;
  const m = /^data:(image\/(?:jpeg|png));base64,([A-Za-z0-9+/=\s]+)$/.exec(req.body.dataUrl || '');
  if (!m) return res.status(400).json({ error: 'Envie uma imagem JPG ou PNG.' });
  const data = Buffer.from(m[2], 'base64');
  const isJpeg = data[0] === 0xff && data[1] === 0xd8;
  const isPng = data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47;
  if (!(isJpeg || isPng)) return res.status(400).json({ error: 'O arquivo não parece ser uma imagem JPG ou PNG.' });
  if (data.length > MAX_IMAGE_BYTES) return res.status(413).json({ error: 'Imagem acima de 5 MB.' });
  const asset = await store.addAsset(account.id, { id: crypto.randomUUID(), mime: isPng ? 'image/png' : 'image/jpeg', name: clean(req.body.name, 200), data });
  res.status(201).json(asset);
});

router.get('/assets/:assetId', async (req, res) => {
  const asset = await store.getAsset(req.params.clientId, req.params.assetId);
  if (!asset) return res.status(404).json({ error: 'Imagem não encontrada.' });
  res.setHeader('Content-Type', asset.mime);
  res.setHeader('Cache-Control', 'private, max-age=300');
  res.send(asset.data);
});

/* ---------- Vídeos dos anúncios ----------
   O navegador manda o arquivo em pedaços de 4 MB; o Sistema repassa à Meta (advideos) e guarda só o
   registro. Subir vídeo para a biblioteca da conta não cria campanha nem gasta verba. */

function fail(res, err) {
  const status = err.status || 502;
  res.status(status).json({ error: err.message || 'Não foi possível concluir o envio do vídeo.', ...(err.expected !== undefined ? { expected: err.expected } : {}) });
}

// Conta de anúncios e trava geral de envio. Em modo de teste nada sai do servidor.
function videoTarget(account, res) {
  const ready = publisher.readiness('meta');
  if (!ready.ok) { res.status(409).json({ error: `Envio de vídeo desligado. Falta configurar: ${ready.missing.join(', ')}.`, missing: ready.missing }); return null; }
  const id = account.meta && account.meta.adAccountId;
  if (!id) { res.status(422).json({ error: 'Este cliente não tem conta de anúncios da Meta cadastrada (aba Integrações).' }); return null; }
  return { act: metaService.normalizeAdAccountId(id), mock: ready.mode === 'mock' };
}

function publicVideo(v) {
  const info = v.info || {};
  return {
    id: v.id, name: v.name, size: v.size, status: v.status, progress: v.progress == null ? null : v.progress,
    durationSec: info.durationSec != null ? info.durationSec : (v.lengthSec != null ? v.lengthSec : null),
    width: info.width || null, height: info.height || null, codec: info.codec || null, hasAudio: !!info.hasAudio,
    warnings: v.warnings || [], error: v.error || null, mock: !!v.mock, createdAt: v.createdAt,
  };
}

// Pergunta à Meta se o vídeo já ficou pronto e guarda o resultado.
async function refreshVideo(account, rec) {
  if (rec.status !== 'processing') return rec;
  if (rec.mock) { rec.status = 'ready'; await store.saveVideo(account.id, rec); return rec; }
  if (publisher.readiness('meta').mode === 'mock') return rec;
  try {
    const st = await metaVideo.videoStatus(rec.metaVideoId);
    rec.progress = st.progress;
    if (st.lengthSec != null) rec.lengthSec = st.lengthSec;
    if (st.state !== rec.status) rec.status = st.state;
    if (st.state === 'error') rec.error = 'A Meta não conseguiu processar o vídeo. Converta para MP4 H.264 e envie de novo.';
    await store.saveVideo(account.id, rec);
  } catch (err) {
    rec.checkError = err.message;
  }
  return rec;
}

// POST /video-uploads {name, size, mime} : abre o envio.
router.post('/video-uploads', async (req, res) => {
  const account = await loadClient(req, res);
  if (!account) return;
  const target = videoTarget(account, res);
  if (!target) return;
  try {
    const out = await videoUploads.startSession({
      clientId: account.id, act: target.act, mock: target.mock,
      name: clean(req.body.name, 190), size: Number(req.body.size), mime: clean(req.body.mime, 100),
    });
    res.status(201).json(out);
  } catch (err) { fail(res, err); }
});

// POST /video-uploads/:uploadId/chunk?offset=N : um pedaço (corpo binário, até 6 MB).
router.post('/video-uploads/:uploadId/chunk', express.raw({ type: () => true, limit: '6mb' }), async (req, res) => {
  const account = await loadClient(req, res);
  if (!account) return;
  try {
    const out = await videoUploads.appendChunk({
      uploadId: req.params.uploadId, clientId: account.id, offset: parseInt(req.query.offset, 10), buffer: Buffer.isBuffer(req.body) ? req.body : null,
    });
    res.json(out);
  } catch (err) { fail(res, err); }
});

// POST /video-uploads/:uploadId/finish : fecha o envio e registra o vídeo.
router.post('/video-uploads/:uploadId/finish', async (req, res) => {
  const account = await loadClient(req, res);
  if (!account) return;
  try {
    const rec = await videoUploads.finishSession({ uploadId: req.params.uploadId, clientId: account.id });
    await store.addVideo(account.id, rec);
    if (!rec.mock) {
      await clientHistory.systemChange(account.id, {
        platform: 'meta',
        type: 'criativo',
        description: `Enviou o vídeo "${rec.name}" para a biblioteca da Meta.`,
      });
    }
    res.status(201).json(publicVideo(rec));
  } catch (err) { fail(res, err); }
});

router.delete('/video-uploads/:uploadId', async (req, res) => {
  const account = await loadClient(req, res);
  if (!account) return;
  videoUploads.cancelSession(req.params.uploadId, account.id);
  res.status(204).end();
});

router.get('/videos', async (req, res) => {
  const account = await loadClient(req, res);
  if (!account) return;
  res.json({ videos: (await store.listVideos(account.id)).map(publicVideo) });
});

// GET /videos/:id : situação do vídeo (a tela consulta até ficar pronto).
router.get('/videos/:id', async (req, res) => {
  const account = await loadClient(req, res);
  if (!account) return;
  const rec = await store.getVideo(account.id, req.params.id);
  if (!rec) return res.status(404).json({ error: 'Vídeo não encontrado.' });
  const fresh = await refreshVideo(account, rec);
  res.json({ ...publicVideo(fresh), ...(fresh.checkError ? { checkError: fresh.checkError } : {}) });
});

// GET /locations?q=São Caetano&country=BR&region=SP : cidades da Meta para escolher (não cria nada).
router.get('/locations', async (req, res) => {
  const account = await loadClient(req, res);
  if (!account) return;
  const q = clean(req.query.q, 80);
  const country = (clean(req.query.country, 2) || 'BR').toUpperCase();
  const region = clean(req.query.region, 60);
  if (q.length < 2) return res.status(400).json({ error: 'Digite pelo menos 2 letras da cidade.' });
  const ready = publisher.readiness('meta');
  if (!ready.ok) return res.status(409).json({ error: `Busca de cidades desligada. Falta configurar: ${ready.missing.join(', ')}.`, missing: ready.missing });
  if (ready.mode === 'mock') return res.json({ options: [], mock: true, note: 'Modo de teste: a busca de cidades só funciona com a Meta conectada.' });
  try {
    res.json({ options: await cityLookup.searchCities(q, country, region) });
  } catch (err) { fail(res, err); }
});

module.exports = router;
