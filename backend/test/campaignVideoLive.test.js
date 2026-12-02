// node --test test/
// Caminho "real" com a Meta de mentira (fetch trocado): envio do vídeo em pedaços, espera do
// processamento, miniatura, busca de cidade e criação de tudo PAUSADO. Nada sai da máquina.
process.env.USE_MOCK_DATA = 'false';
process.env.CAMPAIGNS_PUBLISH_ENABLED = 'true';
process.env.META_SYSTEM_USER_TOKEN = 'token-secreto-de-teste';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const spec = require('../src/lib/campaignSpec');
const publisher = require('../src/services/campaignPublisher');
const metaVideo = require('../src/services/metaVideo');
const cityLookup = require('../src/services/cityLookup');
const videoUploads = require('../src/services/videoUploads');

const account = { meta: { adAccountId: '2041766169854797', pageId: '111', igBusinessId: '222' } };
const realFetch = global.fetch;
const plain = (v) => JSON.parse(JSON.stringify(v));

// Meta de mentira. `state` guarda o que foi chamado; `handlers` deixa cada teste mudar respostas.
function fakeMeta(overrides = {}) {
  const state = { calls: [], created: [], chunks: [], leaked: false };
  const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body, arrayBuffer: async () => Buffer.from('JPEGBYTES') });
  const cities = overrides.cities || {
    'São Bernardo do Campo': [{ key: '1001', name: 'São Bernardo do Campo', type: 'city', country_code: 'BR', region: 'São Paulo' }],
    'Santo André': [
      { key: '2001', name: 'Santo André', type: 'city', country_code: 'BR', region: 'Paraíba' },
      { key: '2002', name: 'Santo André', type: 'city', country_code: 'BR', region: 'São Paulo' },
    ],
    'São Caetano do Sul': [{ key: '3001', name: 'São Caetano do Sul', type: 'city', country_code: 'BR', region: 'São Paulo' }],
  };
  let seq = 100;
  global.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    const p = u.pathname.replace(/^\/v[\d.]+\//, '');
    const isForm = init.body instanceof FormData;
    const params = {};
    if (init.method === 'GET') u.searchParams.forEach((v, k) => { params[k] = v; });
    else if (isForm) init.body.forEach((v, k) => { if (typeof v === 'string') params[k] = v; });
    else if (init.body) new URLSearchParams(String(init.body)).forEach((v, k) => { params[k] = v; });
    if (String(url).includes('token-secreto') || Object.values(params).some((v) => String(v).includes('token-secreto'))) state.leaked = true;
    state.calls.push({ method: init.method || 'GET', host: u.host, path: p, params });
    if (u.host === 'cdn.example') return json({});
    if (p === 'search') {
      if (params.type === 'adgeolocation') return json({ data: cities[params.q] || [] });
      return json({ data: [] });
    }
    if (init.method === 'GET' && /^act_\d+$/.test(p)) return json({ currency: 'BRL', timezone_offset_hours_utc: -3, account_status: 1 });
    if (p.endsWith('/advideos')) {
      if (overrides.advideos) return overrides.advideos(params, init, state);
      return json({});
    }
    if (/^\d+\/thumbnails$/.test(p)) return json({ data: [{ uri: 'https://cdn.example/t1.jpg', is_preferred: false }, { uri: 'https://cdn.example/t2.jpg', is_preferred: true }] });
    if (/^\d+$/.test(p) && init.method === 'GET') return json(overrides.video || { status: { video_status: 'ready' }, length: 62.4 });
    if (p.endsWith('/adimages')) return json({ images: { b: { hash: 'hashminiatura' } } });
    if (init.method === 'POST' && /\/(campaigns|adsets|adcreatives|ads)$/.test(p)) {
      const kind = p.split('/').pop();
      if (overrides.onCreate) {
        const r = overrides.onCreate(kind, params, state);
        if (r) return r;
      }
      seq += 1;
      state.created.push({ kind, params, id: String(seq) });
      return json({ id: String(seq) });
    }
    return json({ error: { message: `rota não prevista no teste: ${p}`, code: 1 } }, 400);
  };
  return state;
}
test.afterEach(() => { global.fetch = realFetch; });

function abcSpec(cities) {
  return spec.sanitizeMeta({
    objective: 'mensagens', budgetType: 'daily', budget: 30, startDate: spec.todaySP(), creativeEnhancements: 'opt_out',
    audience: { countries: ['BR'], cities, ageMin: 18, ageMax: 50, advantage: false },
    placements: { mode: 'manual', positions: ['instagram_feed', 'instagram_stories', 'instagram_reels', 'instagram_explore'] },
    adSets: [
      { name: 'Vídeos', ads: [{ name: 'V1', creative: { videoId: 'vid-1', primaryText: 'T', headline: 'H' } }] },
      { name: 'Imagens', ads: [{ name: 'I1', creative: { assetId: 'img-1', primaryText: 'T', headline: 'H' } }] },
    ],
  });
}
const videos = { 'vid-1': { id: 'vid-1', name: 'IMG_2937.MOV', metaVideoId: '777', adAccountId: 'act_2041766169854797', status: 'processing', warnings: [] } };
const images = { 'img-1': { data: Buffer.from('imagem'), size: 100 } };

test('publicação real: cidades resolvidas com estado, vídeo pronto com miniatura da conta, tudo PAUSADO e nada com token à mostra', async () => {
  const state = fakeMeta();
  const cleaned = abcSpec(['São Bernardo do Campo, SP', 'Santo André, SP', 'São Caetano do Sul']);
  const r = await publisher.publish({ id: 'd', platform: 'meta', name: 'LF Apple ABC', spec: cleaned, currency: 'BRL' }, account, { images, videos });
  assert.strictEqual(r.mock, false);
  assert.strictEqual(state.leaked, false);
  const adsets = state.created.filter((c) => c.kind === 'adsets');
  assert.strictEqual(adsets.length, 2);
  const targeting = JSON.parse(adsets[0].params.targeting);
  assert.deepStrictEqual(targeting.geo_locations.cities, [{ key: '1001' }, { key: '2002' }, { key: '3001' }]);
  assert.deepStrictEqual(targeting.geo_locations.location_types, ['home', 'recent']);
  assert.deepStrictEqual(targeting.targeting_relaxation_types, { lookalike: 0, custom_audience: 0 });
  assert.strictEqual(targeting.targeting_automation.advantage_audience, 0);
  assert.ok(r.warnings.some((w) => w.includes('Santo André, SP') && w.includes('São Paulo')));
  // miniatura: a preferida foi baixada e subiu como imagem da conta
  assert.ok(state.calls.some((c) => c.host === 'cdn.example' && c.path === '/t2.jpg'));
  assert.ok(state.calls.some((c) => c.path === 'act_2041766169854797/adimages' && c.params.bytes));
  const creative = state.created.filter((c) => c.kind === 'adcreatives').map((c) => JSON.parse(c.params.object_story_spec));
  const v = creative.find((c) => c.video_data);
  assert.strictEqual(v.video_data.video_id, '777');
  assert.strictEqual(v.video_data.image_hash, 'hashminiatura');
  assert.ok(creative.find((c) => c.link_data));
  for (const c of state.created.filter((x) => ['campaigns', 'adsets', 'ads'].includes(x.kind))) assert.strictEqual(c.params.status, 'PAUSED');
  assert.ok(!state.created.some((c) => c.params.status === 'ACTIVE'));
});

test('cidade ambígua para antes de criar qualquer coisa e mostra as opções', async () => {
  const state = fakeMeta();
  const cleaned = abcSpec(['Santo André']);
  await assert.rejects(
    () => publisher.publish({ id: 'd', platform: 'meta', name: 'LF', spec: cleaned, currency: 'BRL' }, account, { images, videos }),
    (err) => err.message.includes('mais de uma vez') && err.message.includes('Paraíba') && err.message.includes('#2002'),
  );
  assert.strictEqual(state.created.length, 0);
});

test('chave informada dispensa a busca', async () => {
  const state = fakeMeta();
  const r = await cityLookup.resolveCities(['Santo André, SP #2002'], () => 'BR');
  assert.deepStrictEqual(plain(r.keys), { 'Santo André, SP #2002': '2002' });
  assert.ok(!state.calls.some((c) => c.path === 'search'));
});

test('a Meta recusa o campo de expansão: o conjunto é criado de novo sem ele, com aviso, e segue PAUSADO', async () => {
  let recused = 0;
  const state = fakeMeta({
    onCreate: (kind, params) => {
      if (kind === 'adsets' && params.targeting.includes('targeting_relaxation_types') && recused === 0) {
        recused += 1;
        return { ok: false, status: 400, json: async () => ({ error: { message: 'Invalid parameter: lookalike in targeting_relaxation_types is not supported for this objective', code: 100 } }) };
      }
      return null;
    },
  });
  const cleaned = abcSpec(['São Caetano do Sul, SP']);
  const r = await publisher.publish({ id: 'd', platform: 'meta', name: 'LF', spec: cleaned, currency: 'BRL' }, account, { images, videos });
  assert.strictEqual(recused, 1);
  assert.ok(r.warnings.some((w) => w.includes('não aceitou desligar a expansão')));
  const first = JSON.parse(state.created.find((c) => c.kind === 'adsets').params.targeting);
  assert.strictEqual(first.targeting_relaxation_types, undefined);
  assert.strictEqual(first.targeting_automation.advantage_audience, 0);
});

test('vídeo de outra conta de anúncios ou ainda processando não publica', async () => {
  fakeMeta();
  const cleaned = abcSpec(['São Caetano do Sul, SP']);
  const other = { 'vid-1': { ...videos['vid-1'], adAccountId: 'act_999' } };
  await assert.rejects(() => publisher.publish({ id: 'd', platform: 'meta', name: 'LF', spec: cleaned, currency: 'BRL' }, account, { images, videos: other }), /outra conta de anúncios/);
  fakeMeta({ video: { status: { video_status: 'error' } } });
  await assert.rejects(() => publisher.publish({ id: 'd', platform: 'meta', name: 'LF', spec: cleaned, currency: 'BRL' }, account, { images, videos }), /não conseguiu processar o vídeo/);
  fakeMeta({ video: { status: { video_status: 'processing' } } });
  await assert.rejects(() => metaVideo.waitUntilReady('777', { timeoutMs: 30, intervalMs: 10 }), /ainda está sendo processado/);
});

test('envio real em pedaços: a Meta recebe os bytes certos, na ordem que ela pede, e o fim só uma vez', async () => {
  const buf = fs.readFileSync(path.join(__dirname, 'fixtures', 'h264-moov-fim.mp4'));
  const received = Buffer.alloc(buf.length);
  const plan = [{ start: 0, end: 9000 }, { start: 9000, end: 21000 }, { start: 21000, end: buf.length }];
  let step = 0; let finished = 0; let started = 0;
  const state = fakeMeta({
    advideos: (params, init) => {
      const json = (b) => ({ ok: true, status: 200, json: async () => b });
      if (params.upload_phase === 'start') { started += 1; assert.strictEqual(params.file_size, String(buf.length)); return json({ upload_session_id: 'S1', video_id: '555', start_offset: String(plan[0].start), end_offset: String(plan[0].end) }); }
      if (params.upload_phase === 'transfer') {
        assert.strictEqual(params.upload_session_id, 'S1');
        const want = plan[step];
        assert.strictEqual(Number(params.start_offset), want.start);
        const file = init.body.get('video_file_chunk');
        return file.arrayBuffer().then((ab) => {
          const chunk = Buffer.from(ab);
          assert.strictEqual(chunk.length, want.end - want.start);
          chunk.copy(received, want.start);
          step += 1;
          const next = plan[step];
          return json(next ? { start_offset: String(next.start), end_offset: String(next.end) } : { start_offset: String(buf.length), end_offset: String(buf.length) });
        });
      }
      if (params.upload_phase === 'finish') { finished += 1; return json({ success: true }); }
      return json({});
    },
  });
  const s = await videoUploads.startSession({ clientId: 'lf', act: 'act_2041766169854797', name: 'Vídeo.mp4', size: buf.length, mime: 'video/mp4', mock: false });
  for (let off = 0; off < buf.length; off += 5000) {
    await videoUploads.appendChunk({ uploadId: s.uploadId, clientId: 'lf', offset: off, buffer: buf.slice(off, Math.min(off + 5000, buf.length)) });
  }
  const rec = await videoUploads.finishSession({ uploadId: s.uploadId, clientId: 'lf' });
  assert.strictEqual(started, 1);
  assert.strictEqual(finished, 1);
  assert.strictEqual(step, 3);
  assert.ok(received.equals(buf), 'a Meta recebeu o arquivo idêntico');
  assert.strictEqual(rec.metaVideoId, '555');
  assert.strictEqual(rec.status, 'processing');
  assert.strictEqual(rec.adAccountId, 'act_2041766169854797');
  assert.strictEqual(state.leaked, false);
  assert.ok(state.calls.filter((c) => c.path.endsWith('/advideos')).every((c) => c.host === 'graph-video.facebook.com'));
});

test('erro da Meta no envio vem em português e encerra a sessão', async () => {
  const buf = fs.readFileSync(path.join(__dirname, 'fixtures', 'h264-moov-fim.mp4'));
  fakeMeta({
    advideos: (params) => {
      if (params.upload_phase === 'start') return { ok: true, status: 200, json: async () => ({ upload_session_id: 'S2', video_id: '556', start_offset: '0', end_offset: '4000' }) };
      return { ok: false, status: 403, json: async () => ({ error: { message: '(#200) Requires ads_management permission', code: 200 } }) };
    },
  });
  const s = await videoUploads.startSession({ clientId: 'lf', act: 'act_1', name: 'a.mp4', size: buf.length, mime: 'video/mp4', mock: false });
  await assert.rejects(() => videoUploads.appendChunk({ uploadId: s.uploadId, clientId: 'lf', offset: 0, buffer: buf.slice(0, 4000) }), (err) => err.message.startsWith('Meta: ') && /permissão/i.test(err.message));
  await assert.rejects(() => videoUploads.finishSession({ uploadId: s.uploadId, clientId: 'lf' }), /expirou/);
});
