// node --test test/
// Anúncios novos em campanha publicada, caminho "real" com a Meta de mentira (fetch trocado).
process.env.USE_MOCK_DATA = 'false';
process.env.CAMPAIGNS_PUBLISH_ENABLED = 'true';
process.env.META_SYSTEM_USER_TOKEN = 'token-secreto-de-teste';

const test = require('node:test');
const assert = require('node:assert');
const spec = require('../src/lib/campaignSpec');
const publisher = require('../src/services/campaignPublisher');

const account = { meta: { adAccountId: '2041766169854797', pageId: '111', igBusinessId: '222' } };
const realFetch = global.fetch;
test.afterEach(() => { global.fetch = realFetch; });

function fakeMeta({ existingAds = [], failOn = null } = {}) {
  const state = { calls: [], created: [] };
  let seq = 500;
  const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
  global.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    const p = u.pathname.replace(/^\/v[\d.]+\//, '');
    const params = {};
    if (init.method === 'GET') u.searchParams.forEach((v, k) => { params[k] = v; });
    else if (init.body) new URLSearchParams(String(init.body)).forEach((v, k) => { params[k] = v; });
    state.calls.push({ method: init.method || 'GET', path: p, params });
    if (init.method === 'GET' && /^act_\d+$/.test(p)) return json({ currency: 'BRL', timezone_offset_hours_utc: -3 });
    if (init.method === 'GET' && p === '9001/ads') return json({ data: existingAds.map((name) => ({ name })) });
    if (/^\d+$/.test(p) && init.method === 'GET') return json({ status: { video_status: 'ready' } });
    if (/^\d+\/thumbnails$/.test(p)) return json({ data: [] });
    if (p.endsWith('/adimages')) return json({ images: { b: { hash: 'hashimg' } } });
    if (init.method === 'POST' && /\/(campaigns|adsets|adcreatives|ads)$/.test(p)) {
      const kind = p.split('/').pop();
      if (failOn === kind) return json({ error: { message: 'falha de teste', code: 1 } }, 400);
      seq += 1;
      state.created.push({ kind, params, id: String(seq) });
      return json({ id: String(seq) });
    }
    return json({ error: { message: `rota não prevista: ${p}`, code: 1 } }, 400);
  };
  return state;
}

const draft = () => ({
  id: 'd', platform: 'meta', name: 'C', currency: 'BRL', status: 'published',
  spec: spec.sanitizeMeta({ objective: 'mensagens', budget: 30, startDate: spec.todaySP(), audience: { countries: ['BR'], cities: [] }, placements: { mode: 'auto', positions: [] }, adSets: [{ name: 'Imagens', ads: [] }] }),
  publish: { created: [{ type: 'adset', name: 'Imagens', id: '9001' }] },
});
const images = { 'img-1': { data: Buffer.from('imagem'), size: 100 } };
const adsOf = (names) => spec.prepareAppendAds(draft().spec, names.map((name) => ({ name, creative: { assetId: 'img-1', primaryText: 'p', headline: 'h', whatsappMessage: 'Olá, iPhone 14' } })), { account }).ads;

test('real: sobe a imagem, cria criativo e anúncio PAUSADOS no conjunto existente, com a mensagem pré-preenchida', async () => {
  const state = fakeMeta();
  const r = await publisher.appendAds(draft(), account, { adSetName: 'Imagens', ads: adsOf(['A1']), images, videos: {} });
  assert.strictEqual(r.mock, false);
  assert.deepStrictEqual(state.created.map((c) => c.kind), ['adcreatives', 'ads']);
  const ad = state.created.find((c) => c.kind === 'ads').params;
  assert.strictEqual(ad.adset_id, '9001');
  assert.strictEqual(ad.status, 'PAUSED');
  const link = JSON.parse(state.created[0].params.object_story_spec).link_data;
  assert.strictEqual(link.image_hash, 'hashimg');
  assert.ok(JSON.parse(link.page_welcome_message).text_format.message.autofill_message.content.includes('iPhone 14'));
  assert.ok(!state.created.some((c) => ['campaigns', 'adsets'].includes(c.kind)));
  assert.deepStrictEqual(r.created.map((c) => [c.type, c.name, c.adSetName]), [['creative', 'A1', 'Imagens'], ['ad', 'A1', 'Imagens']]);
});

test('real: nome que já existe no conjunto na Meta não cria nada (sem duplicar)', async () => {
  const state = fakeMeta({ existingAds: ['  a1 '] });
  await assert.rejects(
    () => publisher.appendAds(draft(), account, { adSetName: 'Imagens', ads: adsOf(['A1', 'A2']), images, videos: {} }),
    (err) => err.status === 409 && err.message.includes('A1') && err.message.includes('Nada foi criado'),
  );
  assert.strictEqual(state.created.length, 0);
});

test('real: se a Meta falha no meio, o erro leva o que já foi criado (pausado)', async () => {
  fakeMeta({ failOn: 'ads' });
  await assert.rejects(
    () => publisher.appendAds(draft(), account, { adSetName: 'Imagens', ads: adsOf(['A1']), images, videos: {} }),
    (err) => err.partialCreated.length === 1 && err.partialCreated[0].type === 'creative' && err.adSetName === 'Imagens',
  );
});
