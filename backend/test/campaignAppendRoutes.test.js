// node --test test/
// Rota de anúncios novos em campanha publicada, com banco de mentira (modo de teste).
process.env.USE_MOCK_DATA = 'true';

const test = require('node:test');
const assert = require('node:assert');
const express = require('express');
const spec = require('../src/lib/campaignSpec');

const drafts = new Map();
const accountsStore = require('../src/data/accountsStore');
accountsStore.getAll = async () => [{ id: 'lf-apple', name: 'LF Apple', meta: { adAccountId: 'act_2041766169854797', pageId: '1', igBusinessId: '2' } }];
const store = require('../src/data/campaignsStore');
store.get = async (clientId, id) => { const d = drafts.get(`${clientId}:${id}`); return d ? JSON.parse(JSON.stringify(d)) : null; };
store.save = async (clientId, draft, expected) => {
  const cur = drafts.get(`${clientId}:${draft.id}`);
  if (!cur || (expected && expected.length && !expected.includes(cur.status))) return null;
  drafts.set(`${clientId}:${draft.id}`, JSON.parse(JSON.stringify(draft)));
  return draft;
};
store.getAsset = async (clientId, id) => (id === 'img-1' ? { id, data: Buffer.from('x'), size: 1024, mime: 'image/png' } : null);
store.getVideo = async () => null;
const router = require('../src/routes/campaigns');

let role = 'admin';
async function withServer(fn) {
  const app = express();
  app.use(express.json({ limit: '100kb' }));
  app.use('/api/campaigns/:clientId', (req, res, next) => { req.user = { username: 'jorge', role }; next(); }, router);
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  try { await fn(`http://127.0.0.1:${server.address().port}/api/campaigns/lf-apple`); } finally { server.close(); }
}
const post = (url, body) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

function seed(status = 'published') {
  drafts.set('lf-apple:d1', {
    id: 'd1', clientId: 'lf-apple', platform: 'meta', name: 'LF Apple ABC', currency: 'BRL', status, log: [],
    spec: spec.sanitizeMeta({ objective: 'mensagens', budget: 30, startDate: spec.todaySP(), audience: { countries: ['BR'], cities: [] }, placements: { mode: 'auto', positions: [] }, adSets: [{ name: 'Vídeos', ads: [] }, { name: 'Imagens', ads: [{ name: 'I1', creative: { assetId: 'img-1', primaryText: 'p', headline: 'h' } }] }] }),
    publish: { mock: true, ids: {}, created: [{ type: 'adset', name: 'Vídeos', id: 'SIMULADO-s1' }, { type: 'adset', name: 'Imagens', id: 'SIMULADO-s2' }, { type: 'ad', name: 'I1', id: 'SIMULADO-a1' }] },
  });
}
const newAd = (name) => ({ name, creative: { assetId: 'img-1', primaryText: 'p', headline: 'h', whatsappMessage: 'Olá, iPhone 14' } });

test('adiciona anúncios ao conjunto publicado, registra no histórico e mantém a campanha publicada', async () => {
  seed();
  await withServer(async (url) => {
    const res = await post(`${url}/drafts/d1/append-ads`, { adSetName: 'Imagens', ads: [newAd('I2')] });
    assert.strictEqual(res.status, 200);
    const out = await res.json();
    assert.strictEqual(out.mock, true);
    assert.deepStrictEqual(out.appended.map((c) => [c.type, c.name]), [['creative', 'I2'], ['ad', 'I2']]);
    assert.strictEqual(out.draft.status, 'published');
    assert.deepStrictEqual(out.draft.appendedAds.map((a) => [a.name, a.adSetName]), [['I2', 'Imagens']]);
    assert.ok(out.draft.log.some((l) => l.action.includes('adicionou anúncios')));
    // o mesmo nome de novo não duplica
    const again = await post(`${url}/drafts/d1/append-ads`, { adSetName: 'Imagens', ads: [newAd('I2')] });
    assert.strictEqual(again.status, 422);
    assert.match((await again.json()).problems[0], /Já existe um anúncio chamado "I2"/);
    // nem o que já foi publicado com a campanha
    const orig = await post(`${url}/drafts/d1/append-ads`, { adSetName: 'Vídeos', ads: [newAd('i1')] });
    assert.strictEqual(orig.status, 422);
    // conjunto novo, que a campanha não criou
    const nope = await post(`${url}/drafts/d1/append-ads`, { adSetName: 'Outro', ads: [newAd('X')] });
    assert.strictEqual(nope.status, 422);
    assert.strictEqual(drafts.get('lf-apple:d1').appendedAds.length, 1, 'só um anúncio criado no total');
  });
});

test('só admin, só campanha publicada, e imagem que não existe vira pendência', async () => {
  seed('pending_approval');
  await withServer(async (url) => {
    const early = await post(`${url}/drafts/d1/append-ads`, { adSetName: 'Imagens', ads: [newAd('I2')] });
    assert.strictEqual(early.status, 409);
    assert.match((await early.json()).error, /já publicada/);
    seed();
    const missing = await post(`${url}/drafts/d1/append-ads`, { adSetName: 'Imagens', ads: [{ name: 'Z', creative: { assetId: 'sumiu', primaryText: 'p', headline: 'h' } }] });
    assert.strictEqual(missing.status, 422);
    assert.ok((await missing.json()).problems.some((p) => p.includes('imagem do anúncio "Z"')));
    role = 'gestor';
    try {
      const denied = await post(`${url}/drafts/d1/append-ads`, { adSetName: 'Imagens', ads: [newAd('I2')] });
      assert.strictEqual(denied.status, 403);
    } finally { role = 'admin'; }
    assert.strictEqual(drafts.get('lf-apple:d1').status, 'published');
  });
});

test('dois envios ao mesmo tempo: um passa, o outro é barrado pela trava e nada duplica', async () => {
  seed();
  await withServer(async (url) => {
    const [a, b] = await Promise.all([
      post(`${url}/drafts/d1/append-ads`, { adSetName: 'Imagens', ads: [newAd('I9')] }),
      post(`${url}/drafts/d1/append-ads`, { adSetName: 'Imagens', ads: [newAd('I9')] }),
    ]);
    const codes = [a.status, b.status].sort();
    assert.ok(codes[0] === 200 && [409, 422].includes(codes[1]), `status ${codes}`);
    assert.strictEqual(drafts.get('lf-apple:d1').appendedAds.length, 1);
  });
});
