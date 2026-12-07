// node --test test/
// Anúncios novos em conjunto da Meta que já existe (feito fora do módulo), em modo de teste.
process.env.USE_MOCK_DATA = 'true';

const test = require('node:test');
const assert = require('node:assert');
const express = require('express');

const accountsStore = require('../src/data/accountsStore');
accountsStore.getAll = async () => [{ id: 'oniflex', name: 'Oniflex', meta: { adAccountId: 'act_1456375656599353', pageId: '99', igBusinessId: '88' } }];
const store = require('../src/data/campaignsStore');
store.getAsset = async () => null;
store.getVideo = async () => null;
const router = require('../src/routes/campaigns');
const publisher = require('../src/services/campaignPublisher');

let role = 'admin';
async function withServer(fn) {
  const app = express();
  app.use(express.json({ limit: '100kb' }));
  app.use('/api/campaigns/:clientId', (req, res, next) => { req.user = { username: 'jorge', role }; next(); }, router);
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  try { await fn(`http://127.0.0.1:${server.address().port}/api/campaigns/oniflex`); } finally { server.close(); }
}
const post = (url, body) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

test('rota: só admin, ID válido e anúncio completo', async () => {
  await withServer(async (base) => {
    role = 'gestor';
    assert.strictEqual((await post(`${base}/adsets/120251698562830756/append-ads`, { ads: [] })).status, 403);
    role = 'admin';
    assert.strictEqual((await post(`${base}/adsets/abc/append-ads`, { ads: [] })).status, 400);
    const r = await post(`${base}/adsets/120251698562830756/append-ads`, { ads: [{ name: 'X' }] });
    assert.strictEqual(r.status, 422);
    const body = await r.json();
    assert.ok(body.problems.some((p) => /imagem ou o vídeo/.test(p)));
  });
});

const account = { meta: { adAccountId: 'act_1456375656599353', pageId: '99', igBusinessId: '88' } };
const refCta = { type: 'WHATSAPP_MESSAGE', value: { app_destination: 'WHATSAPP' } };
const info = {
  set: { id: '555', name: '01 [ABERTO]', account_id: '1456375656599353', destination_type: 'WHATSAPP' },
  ref: { id: '777', adset_id: '555', creative: { object_story_spec: { page_id: '1370557506143743', instagram_user_id: '17841468192357824', video_data: { call_to_action: refCta, page_welcome_message: '{"x":1}' } } } },
};
const ads = [{ name: 'VAD04', creative: { videoId: 'v1', primaryText: 'texto', headline: 'título' } }];

test('monta criativo herdando Página, Instagram, botão e saudação do anúncio de referência, tudo PAUSADO', () => {
  const ctx = { warnings: [], videos: { v1: { metaId: 'm1', thumbHash: 'h1' } } };
  const { requests, objective } = publisher.buildExistingAdSetRequests(account, ctx, info, ads);
  assert.strictEqual(objective, 'mensagens');
  const creative = requests.find((r) => r.key === 'creative_1').params;
  assert.strictEqual(creative.object_story_spec.page_id, '1370557506143743');
  assert.strictEqual(creative.object_story_spec.instagram_user_id, '17841468192357824');
  assert.deepStrictEqual(creative.object_story_spec.video_data.call_to_action, refCta);
  assert.strictEqual(creative.object_story_spec.video_data.page_welcome_message, '{"x":1}');
  assert.ok(creative.degrees_of_freedom_spec.creative_features_spec.adapt_to_placement.enroll_status === 'OPT_OUT');
  assert.strictEqual(creative.url_tags, undefined);
  const ad = requests.find((r) => r.key === 'ad_1').params;
  assert.strictEqual(ad.status, 'PAUSED');
  assert.strictEqual(ad.adset_id, '555');
  assert.ok(!requests.some((r) => /\/(campaigns|adsets)$/.test(r.path)), 'não cria campanha nem conjunto');
});

test('recusa conjunto de outra conta e referência de outro conjunto', () => {
  assert.throws(() => publisher.checkExistingAdSet(account, { ...info.set, account_id: '123' }, null), /não é da conta/);
  assert.throws(() => publisher.checkExistingAdSet(account, info.set, { ...info.ref, adset_id: '999' }), /não está neste conjunto/);
  assert.doesNotThrow(() => publisher.checkExistingAdSet(account, info.set, info.ref));
});

test('simulação: devolve prévia sem criar nada', async () => {
  const out = await publisher.appendAdsToExistingAdSet(account, { adSetId: '555', ads: [{ name: 'I1', creative: { assetId: 'img', primaryText: 'p', headline: 'h' } }], images: {} });
  assert.strictEqual(out.mock, true);
  assert.ok(out.created.some((c) => c.type === 'ad' && /^SIMULADO/.test(c.id)));
  assert.ok(out.requests.every((r) => !/\/(campaigns|adsets)$/.test(r.url)));
});
