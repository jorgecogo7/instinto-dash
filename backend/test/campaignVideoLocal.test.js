// node --test test/
// Vídeo nos anúncios, expansão de público desligada, busca de cidade e tipo de localização.
// Modo de teste: nada sai do servidor.
process.env.USE_MOCK_DATA = 'true';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const spec = require('../src/lib/campaignSpec');
const probe = require('../src/lib/videoProbe');
const publisher = require('../src/services/campaignPublisher');
const cityLookup = require('../src/services/cityLookup');
const videoUploads = require('../src/services/videoUploads');

const fx = (name) => fs.readFileSync(path.join(__dirname, 'fixtures', name));
const account = { meta: { adAccountId: 'act_2041766169854797', pageId: '111', igBusinessId: '222' } };
const plain = (v) => JSON.parse(JSON.stringify(v));

function scan(buf, step) {
  const sc = probe.createScanner();
  for (let i = 0; i < buf.length; i += step) sc.push(buf.slice(i, i + step));
  return sc.result();
}

/* ---------- leitura do vídeo ---------- */

test('lê codec, duração, tamanho e áudio, com a caixa moov no fim ou no começo e em pedaços de qualquer tamanho', () => {
  for (const step of [1, 7, 1000, 1 << 20]) {
    const a = scan(fx('h264-moov-fim.mp4'), step);
    assert.strictEqual(a.valid, true);
    assert.deepStrictEqual(plain(a.info), { codec: 'h264', codecTag: 'avc1', durationSec: 2, width: 360, height: 640, hasAudio: true });
    const b = scan(fx('hevc-moov-inicio.mov'), step);
    assert.strictEqual(b.info.codec, 'hevc');
    assert.strictEqual(b.brand, 'qt  ');
    assert.strictEqual(b.info.hasAudio, false);
  }
});

test('vídeo girado (iPhone) troca largura e altura', () => {
  const buf = Buffer.from(fx('h264-rotacionado.mp4'));
  const tkhd = buf.indexOf('tkhd') - 4;
  const version = buf[tkhd + 8];
  const m = tkhd + 8 + (version === 1 ? 52 : 40);
  buf.writeInt32BE(0, m); buf.writeInt32BE(0x10000, m + 4); // a = 0, b = 1: 90 graus
  const r = scan(buf, 4096);
  assert.strictEqual(r.info.width, 360);
  assert.strictEqual(r.info.height, 640);
});

test('arquivo que não é MP4 ou MOV é recusado', () => {
  const r = scan(Buffer.from('isto é um texto qualquer e não um vídeo de verdade'), 8);
  assert.strictEqual(r.valid, false);
});

test('avisos em português para HEVC, vídeo longo, resolução baixa e proporção', () => {
  const w = probe.videoWarnings({ codec: 'hevc', durationSec: 99.1, width: 720, height: 1280 });
  assert.ok(w.some((x) => x.includes('HEVC')));
  assert.ok(w.some((x) => x.includes('longo demais') && x.includes('99 s')));
  assert.ok(w.some((x) => x.includes('1080x1920')));
  assert.ok(probe.videoWarnings({ codec: 'h264', durationSec: 62, width: 1080, height: 1920 }).some((x) => x.startsWith('Vídeo longo (62 s)')));
  assert.deepStrictEqual(probe.videoWarnings({ codec: 'h264', durationSec: 20, width: 1080, height: 1920 }), []);
  assert.ok(probe.videoWarnings({ codec: 'h264', durationSec: 20, width: 1920, height: 1080 }).some((x) => x.includes('16:9')));
  assert.ok(probe.videoWarnings(null)[0].includes('Não consegui ler'));
  for (const t of w) assert.ok(!/—/.test(t));
});

/* ---------- rascunho: vídeo e localização ---------- */

function videoSpec(extra = {}) {
  return spec.sanitizeMeta({
    objective: 'mensagens',
    budgetType: 'daily',
    budget: 30,
    startDate: spec.todaySP(),
    creativeEnhancements: 'opt_out',
    urlTags: 'utm_source={{site_source_name}}&utm_campaign={{campaign.name}}',
    audience: {
      countries: ['BR'], cities: ['São Bernardo do Campo, SP', 'Santo André, SP', 'São Caetano do Sul, SP'],
      ageMin: 18, ageMax: 50, gender: 'all', interests: [], advantage: false,
    },
    placements: { mode: 'manual', positions: ['instagram_feed', 'instagram_stories', 'instagram_reels', 'instagram_explore'] },
    adSets: [
      { name: '00 [Insta] [18-50] [ABC] [Vídeos]', ads: [{ name: 'V1', creative: { videoId: 'vid-1', primaryText: 'Texto V1', headline: 'Título V1', description: 'Desc' } }] },
      { name: '01 [Insta] [18-50] [ABC] [Imagens]', ads: [{ name: 'I1', creative: { assetId: 'img-1', primaryText: 'Texto I1', headline: 'Título I1' } }] },
    ],
    ...extra,
  });
}
const videos = { 'vid-1': { id: 'vid-1', name: 'IMG_2937.MOV', metaVideoId: 'SIMULADO-video-1', adAccountId: 'act_2041766169854797', status: 'ready', warnings: ['O vídeo está em HEVC (H.265).'] } };
const images = { 'img-1': { data: Buffer.from('x'), size: 1024 } };

test('anúncio é imagem ou vídeo: o validador pede um dos dois e recusa os dois juntos', () => {
  const cleaned = videoSpec();
  assert.strictEqual(cleaned.adSets[0].ads[0].creative.videoId, 'vid-1');
  assert.deepStrictEqual(spec.validateMeta(cleaned, { account }), []);
  assert.deepStrictEqual(spec.collectVideoIds(cleaned, ''), ['vid-1']);
  assert.deepStrictEqual(spec.collectAssetIds(cleaned, ''), ['img-1']);
  const vazio = spec.sanitizeMeta({ objective: 'mensagens', budget: 10, startDate: spec.todaySP(), adSets: [{ name: 'A', ads: [{ name: 'a', creative: { primaryText: 'p', headline: 'h' } }] }] });
  assert.ok(spec.validateMeta(vazio, { account }).some((p) => p.includes('Envie a imagem ou o vídeo')));
  const dois = spec.sanitizeMeta({ objective: 'mensagens', budget: 10, startDate: spec.todaySP(), adSets: [{ name: 'A', ads: [{ name: 'a', creative: { assetId: 'i', videoId: 'v', primaryText: 'p', headline: 'h' } }] }] });
  assert.ok(spec.validateMeta(dois, { account }).some((p) => p.includes('imagem ou vídeo, não os dois')));
  assert.ok(spec.describeMissingVideos(cleaned, '', ['vid-1'])[0].includes('"V1"'));
});

test('o vídeo do anúncio vence a imagem que a campanha trazia', () => {
  const cleaned = videoSpec({ creative: { assetId: 'img-da-campanha', cta: 'LEARN_MORE' } });
  const plan = spec.expandMetaPlan(cleaned, '');
  assert.strictEqual(plan.adSets[0].ads[0].creative.videoId, 'vid-1');
  assert.strictEqual(plan.adSets[0].ads[0].creative.assetId, '');
  assert.strictEqual(plan.adSets[1].ads[0].creative.assetId, 'img-1');
  assert.deepStrictEqual(spec.collectAssetIds(cleaned, ''), ['img-1']);
});

test('tipo de localização: padrão home e recent, e só valores válidos', () => {
  assert.deepStrictEqual(plain(spec.sanitizeMeta({ audience: {} }).audience.locationTypes), ['home', 'recent']);
  assert.deepStrictEqual(plain(spec.sanitizeMeta({ audience: { locationTypes: ['home'] } }).audience.locationTypes), ['home']);
  assert.deepStrictEqual(plain(spec.sanitizeMeta({ audience: { locationTypes: 'recent,home' } }).audience.locationTypes), ['home', 'recent']);
  assert.deepStrictEqual(plain(spec.sanitizeMeta({ audience: { locationTypes: ['xyz'] } }).audience.locationTypes), ['home', 'recent']);
  const set = spec.sanitizeMeta({ adSets: [{ name: 'A', audience: { locationTypes: ['travel_in'] }, ads: [] }] });
  const plan = spec.expandMetaPlan({ ...set, audience: { ...set.audience, locationTypes: ['home'] } }, '');
  assert.deepStrictEqual(plan.adSets[0].audience.locationTypes, ['travel_in']);
  const herda = spec.sanitizeMeta({ audience: { locationTypes: ['home'] }, adSets: [{ name: 'A', audience: { interests: [] }, ads: [] }] });
  assert.deepStrictEqual(spec.expandMetaPlan(herda, '').adSets[0].audience.locationTypes, ['home']);
});

test('cidade pode vir com estado e chave', () => {
  assert.deepStrictEqual(plain(spec.parseCityRef('São Caetano do Sul, SP')), { name: 'São Caetano do Sul', region: 'SP', key: '', raw: 'São Caetano do Sul, SP' });
  assert.strictEqual(spec.parseCityRef('Santo André - SP').region, 'SP');
  assert.strictEqual(spec.parseCityRef('São Bernardo do Campo, SP #2420395').key, '2420395');
  assert.strictEqual(spec.parseCityRef('Curitiba').region, '');
});

/* ---------- publicação (simulada) ---------- */

test('vídeo vira video_data com miniatura, botão e url_tags no criativo, e tudo sai PAUSADO e só Instagram', async () => {
  const cleaned = videoSpec();
  const draft = { id: 'd', platform: 'meta', name: 'LF Apple ABC', spec: cleaned, currency: 'BRL' };
  const r = await publisher.publish(draft, account, { images, videos });
  assert.strictEqual(r.mock, true);
  assert.ok(r.warnings.some((w) => w.includes('IMG_2937.MOV') && w.includes('HEVC')));
  const byLabel = (l) => r.requests.find((x) => x.label === l).params;
  const creativeV = byLabel('Criativo: V1');
  assert.deepStrictEqual(Object.keys(creativeV.object_story_spec).sort(), ['instagram_user_id', 'page_id', 'video_data']);
  const vd = creativeV.object_story_spec.video_data;
  assert.strictEqual(vd.video_id, 'SIMULADO-video-1');
  assert.ok(vd.image_hash);
  assert.strictEqual(vd.message, 'Texto V1');
  assert.strictEqual(vd.title, 'Título V1');
  assert.strictEqual(vd.link_description, 'Desc');
  assert.deepStrictEqual(plain(vd.call_to_action), { type: 'WHATSAPP_MESSAGE', value: { app_destination: 'WHATSAPP' } });
  assert.strictEqual(creativeV.url_tags, 'utm_source={{site_source_name}}&utm_campaign={{campaign.name}}');
  assert.ok(creativeV.degrees_of_freedom_spec, 'Advantage+ criativo desligado também no vídeo');
  const creativeI = byLabel('Criativo: I1');
  assert.ok(creativeI.object_story_spec.link_data, 'a imagem continua em link_data');
  assert.strictEqual(creativeI.url_tags, undefined);
  // só uma imagem sobe (o vídeo não passa por adimages no publicar)
  assert.strictEqual(r.requests.filter((x) => x.url.endsWith('/adimages')).length, 1);
  for (const x of r.requests) {
    if (x.params && Object.prototype.hasOwnProperty.call(x.params, 'status')) assert.strictEqual(x.params.status, 'PAUSED');
  }
  const campaign = byLabel('Campanha');
  assert.strictEqual(campaign.daily_budget, 3000);
  assert.strictEqual(campaign.bid_strategy, 'LOWEST_COST_WITHOUT_CAP');
  const adsets = r.requests.filter((x) => x.url.endsWith('/adsets')).map((x) => x.params);
  assert.strictEqual(adsets.length, 2);
  for (const a of adsets) {
    assert.strictEqual(a.daily_budget, undefined, 'CBO: verba só na campanha');
    const t = a.targeting;
    assert.deepStrictEqual(plain(t.publisher_platforms), ['instagram']);
    assert.deepStrictEqual(plain(t.instagram_positions).sort(), ['reels', 'story', 'stream']);
    assert.strictEqual(t.facebook_positions, undefined);
    assert.strictEqual(t.age_min, 18);
    assert.strictEqual(t.age_max, 50);
    assert.strictEqual(t.targeting_automation.advantage_audience, 0);
    assert.deepStrictEqual(plain(t.targeting_relaxation_types), { lookalike: 0, custom_audience: 0 });
    assert.deepStrictEqual(plain(t.geo_locations.location_types), ['home', 'recent']);
    assert.strictEqual(t.geo_locations.cities.length, 3);
    assert.strictEqual(t.geo_locations.countries, undefined, 'sem país: não expande além das cidades');
  }
});

test('Advantage+ de público ligado não manda o bloqueio de expansão, e o tipo de localização escolhido vai junto', async () => {
  const cleaned = videoSpec({ audience: { countries: ['BR'], cities: ['Curitiba, PR'], advantage: true, ageMin: 20, ageMax: 65, locationTypes: ['home'] } });
  const draft = { id: 'd', platform: 'meta', name: 'X', spec: cleaned, currency: 'BRL' };
  const r = await publisher.publish(draft, account, { images, videos });
  const t = r.requests.find((x) => x.url.endsWith('/adsets')).params.targeting;
  assert.strictEqual(t.targeting_automation.advantage_audience, 1);
  assert.strictEqual(t.targeting_relaxation_types, undefined);
  assert.deepStrictEqual(plain(t.geo_locations.location_types), ['home']);
});

test('campanha só com países também leva location_types', async () => {
  const cleaned = spec.sanitizeMeta({ objective: 'trafego', budget: 10, startDate: spec.todaySP(), audience: { countries: ['BR'] }, creative: { assetId: 'img-1', primaryText: 'p', headline: 'h', link: 'https://x.com' } });
  const r = await publisher.publish({ id: 'd', platform: 'meta', name: 'N', spec: cleaned, currency: 'BRL' }, account, { images });
  const t = r.requests.find((x) => x.url.endsWith('/adsets')).params.targeting;
  assert.deepStrictEqual(plain(t.geo_locations), { countries: ['BR'], location_types: ['home', 'recent'] });
  assert.deepStrictEqual(plain(t.targeting_relaxation_types), { lookalike: 0, custom_audience: 0 });
});

test('publicar com vídeo que não está no registro falha em português, sem criar nada', async () => {
  const draft = { id: 'd', platform: 'meta', name: 'LF', spec: videoSpec(), currency: 'BRL' };
  await assert.rejects(() => publisher.publish(draft, account, { images, videos: {} }), /Vídeo do anúncio não encontrado/);
});

/* ---------- busca de cidade ---------- */

const opt = (key, name, region, country = 'BR') => cityLookup.toOption({ key, name, region, country_code: country, type: 'city' });

test('cidade: nome único passa, estado resolve a ambiguidade e nome parcial não escolhe o primeiro', () => {
  const sc = [opt('1', 'São Caetano do Sul', 'São Paulo'), opt('2', 'São Caetano de Odivelas', 'Pará'), opt('3', 'São Caetano', 'Pernambuco')];
  assert.strictEqual(cityLookup.pickCity(spec.parseCityRef('São Caetano do Sul, SP'), sc).hit.key, '1');
  assert.strictEqual(cityLookup.pickCity(spec.parseCityRef('sao caetano do sul'), sc).hit.key, '1');
  const parcial = cityLookup.pickCity(spec.parseCityRef('São Caetano, SP'), sc);
  assert.ok(parcial.error && parcial.error.includes('São Caetano do Sul'));
  const sa = [opt('10', 'Santo André', 'Paraíba'), opt('11', 'Santo André', 'São Paulo')];
  const amb = cityLookup.pickCity(spec.parseCityRef('Santo André'), sa);
  assert.ok(amb.error.includes('mais de uma vez') && amb.error.includes('Paraíba') && amb.error.includes('São Paulo') && amb.error.includes('#11'));
  assert.strictEqual(cityLookup.pickCity(spec.parseCityRef('Santo André, SP'), sa).hit.key, '11');
  assert.strictEqual(cityLookup.pickCity(spec.parseCityRef('Santo André, São Paulo'), sa).hit.key, '11');
  assert.ok(cityLookup.pickCity(spec.parseCityRef('Santo André, RJ'), sa).error.includes('no estado "RJ"'));
  assert.ok(cityLookup.pickCity(spec.parseCityRef('Xyz'), []).error.includes('não encontrou'));
  assert.strictEqual(cityLookup.toOption({ key: 9, name: 'A', region: 'São Paulo', country_code: 'BR' }).uf, 'SP');
});

/* ---------- envio de vídeo em pedaços (simulado) ---------- */

test('envio de vídeo simulado: pedaços em ordem, leitura do arquivo e registro pronto', async () => {
  const buf = fx('h264-moov-fim.mp4');
  const s = await videoUploads.startSession({ clientId: 'lf-apple', act: 'act_1', name: 'Vídeo.MP4', size: buf.length, mime: 'video/mp4', mock: true });
  assert.strictEqual(s.chunkSize, 4 * 1024 * 1024);
  await assert.rejects(() => videoUploads.appendChunk({ uploadId: s.uploadId, clientId: 'outro', offset: 0, buffer: buf.slice(0, 10) }), /expirou/);
  await assert.rejects(() => videoUploads.appendChunk({ uploadId: s.uploadId, clientId: 'lf-apple', offset: 5, buffer: buf.slice(0, 10) }), /fora de ordem/);
  let off = 0;
  while (off < buf.length) {
    const end = Math.min(off + 10000, buf.length);
    const r = await videoUploads.appendChunk({ uploadId: s.uploadId, clientId: 'lf-apple', offset: off, buffer: buf.slice(off, end) });
    off = end;
    assert.strictEqual(r.received, off);
  }
  const rec = await videoUploads.finishSession({ uploadId: s.uploadId, clientId: 'lf-apple' });
  assert.strictEqual(rec.status, 'ready');
  assert.strictEqual(rec.mock, true);
  assert.strictEqual(rec.info.codec, 'h264');
  assert.ok(rec.warnings.length === 1 && rec.warnings[0].includes('Resolução baixa'), 'só o aviso de resolução, o fixture é pequeno');
  assert.ok(rec.metaVideoId.startsWith('SIMULADO-video-'));
  assert.strictEqual(videoUploads.sessions.size, 0);
});

test('envio de vídeo: recusa formato, tamanho e arquivo falso, com mensagem em português', async () => {
  const start = (o) => videoUploads.startSession({ clientId: 'c', act: 'act_1', mock: true, name: 'a.mp4', size: 100, mime: 'video/mp4', ...o });
  await assert.rejects(() => start({ name: 'a.avi' }), /MP4 ou MOV/);
  await assert.rejects(() => start({ mime: 'image/png' }), /não parece um vídeo/);
  await assert.rejects(() => start({ size: 0 }), /vazio/);
  await assert.rejects(() => start({ size: 513 * 1024 * 1024 }), /acima de 512 MB/);
  const s = await start({ size: 60 });
  await assert.rejects(() => videoUploads.appendChunk({ uploadId: s.uploadId, clientId: 'c', offset: 0, buffer: Buffer.from('x'.repeat(60)) }), /não parece um vídeo MP4 ou MOV de verdade/);
  const s2 = await start({ size: 100 });
  await assert.rejects(() => videoUploads.appendChunk({ uploadId: s2.uploadId, clientId: 'c', offset: 0, buffer: Buffer.alloc(200, 1) }), /maior do que o informado/);
  const buf = fx('h264-moov-fim.mp4');
  const s3 = await start({ size: buf.length });
  await videoUploads.appendChunk({ uploadId: s3.uploadId, clientId: 'c', offset: 0, buffer: buf.slice(0, 100) });
  await assert.rejects(() => videoUploads.finishSession({ uploadId: s3.uploadId, clientId: 'c' }), /incompleto/);
  videoUploads.cancelSession(s3.uploadId, 'c');
});

test('a tela de Campanhas tem vídeo, busca de cidade e tipo de localização, tudo em português', () => {
  const html = fs.readFileSync(path.join(__dirname, '../../index.html'), 'utf8');
  for (const needle of ['function cpVideoUpload(', 'function cpLoadVideos(', 'function cpCitySearch(', 'function cpCityPick(', 'id="cpLocTypes"', 'Quem entra na localização', 'Tipo de criativo', 'Vídeo (MP4 ou MOV, até 512 MB)']) {
    assert.ok(html.includes(needle), needle);
  }
});

function extractFn(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `função ${name} não encontrada`);
  let i = source.indexOf('{', start);
  let depth = 0;
  for (; i < source.length; i++) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') { depth -= 1; if (depth === 0) return source.slice(start, i + 1); }
  }
  throw new Error(name);
}

test('na tela, o anúncio de vídeo mostra o envio de vídeo e o de imagem segue com a imagem; o spec guarda um ou outro', () => {
  const vm = require('vm');
  const html = fs.readFileSync(path.join(__dirname, '../../index.html'), 'utf8');
  const script = [
    'const cpOpt = (map, cur) => Object.entries(map).map(([v, l]) => `<option value="${v}" ${String(cur) === String(v) ? "selected" : ""}>${l}</option>`).join("");',
    'const cpIn = (id, v, extra = "") => `<input id="${id}" value="${escapeAttr(v ?? "")}" ${extra}>`;',
    'const cpRow = (label, inner, help) => `<div>${label}${inner || ""}${help || ""}</div>`;',
    'const cpSplit = (v) => String(v || "").split("\\n").map(x => x.trim()).filter(Boolean);',
    'const cpVal = (id) => { const el = document.getElementById(id); return el ? el.value : undefined; };',
    ...['escapeHtml', 'escapeAttr', 'cpMetaAdHtml', 'cpCollectAd', 'cpCollectSets'].map((n) => extractFn(html, n)),
  ].join('\n');
  const ctx = { CP_APPEND: 9999, CP_CTA: { LEARN_MORE: 'Saiba mais' }, document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] } };
  vm.createContext(ctx);
  vm.runInContext(script, ctx);
  const videoHtml = vm.runInContext('cpMetaAdHtml({ name: "V1", creative: { videoId: "vid-1" } }, 0, 0, "", "mensagens")', ctx);
  assert.match(videoHtml, /id="cpVFile_0_0"/);
  assert.match(videoHtml, /data-video="vid-1"/);
  assert.match(videoHtml, /<option value="video" selected>Vídeo/);
  assert.doesNotMatch(videoHtml, /id="cpFile_0_0"/);
  const imageHtml = vm.runInContext('cpMetaAdHtml({ name: "I1", creative: { assetId: "img-1" } }, 0, 1, "", "mensagens")', ctx);
  assert.match(imageHtml, /id="cpFile_0_1"/);
  assert.match(imageHtml, /<option value="image" selected>Imagem/);
  assert.doesNotMatch(imageHtml, /cpVFile_/);
  // coleta: sem o seletor na tela mantém o que havia; com o seletor, vale o tipo escolhido
  const values = {
    cpSetName_0: { value: 'Conjunto' }, cpSetInterests_0: { value: '' }, cpSetCustom_0: { checked: false },
    cpAdName_0_0: { value: 'V1' }, cpAdPrimary_0_0: { value: 't' }, cpAdHeadline_0_0: { value: 'h' }, cpAdDesc_0_0: { value: '' }, cpAdLink_0_0: { value: '' }, cpAdCta_0_0: { value: '' },
    cpAdName_0_1: { value: 'I1' }, cpAdPrimary_0_1: { value: 't' }, cpAdHeadline_0_1: { value: 'h' }, cpAdDesc_0_1: { value: '' }, cpAdLink_0_1: { value: '' }, cpAdCta_0_1: { value: '' },
    cpAdMedia_0_1: { value: 'video' },
  };
  ctx.document = { getElementById: (id) => (Object.prototype.hasOwnProperty.call(values, id) ? values[id] : null), querySelector: () => null, querySelectorAll: () => [] };
  ctx.spec = { audience: { countries: ['BR'], cities: [] }, placements: { mode: 'auto', positions: [] }, adSets: [{ name: '', audience: {}, ads: [{ name: '', creative: { videoId: 'vid-1' } }, { name: '', creative: { assetId: 'img-2', videoId: 'vid-9' } }] }] };
  vm.runInContext('cpCollectSets(spec)', ctx);
  const ads = plain(ctx.spec.adSets[0].ads);
  assert.deepStrictEqual([ads[0].creative.videoId, ads[0].creative.assetId], ['vid-1', '']);
  assert.deepStrictEqual([ads[1].creative.videoId, ads[1].creative.assetId], ['vid-9', '']);
});
