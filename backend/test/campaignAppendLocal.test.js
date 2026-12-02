// node --test test/
// Mensagem pré-preenchida do WhatsApp por anúncio, conjunto sem anúncio, anúncios novos em campanha
// publicada e Explorar fora das opções. Modo de teste: nada sai da máquina.
process.env.USE_MOCK_DATA = 'true';

const test = require('node:test');
const assert = require('node:assert');
const spec = require('../src/lib/campaignSpec');
const publisher = require('../src/services/campaignPublisher');

const account = { meta: { adAccountId: '2041766169854797', pageId: '111', igBusinessId: '222' } };
const plain = (v) => JSON.parse(JSON.stringify(v));
const base = (extra = {}) => ({
  objective: 'mensagens', budgetType: 'daily', budget: 30, startDate: spec.todaySP(),
  audience: { countries: ['BR'], cities: ['Santo André, SP'], ageMin: 18, ageMax: 50, advantage: false },
  placements: { mode: 'manual', positions: ['instagram_feed', 'instagram_stories', 'instagram_reels', 'instagram_explore'] },
  ...extra,
});
const videos = { 'vid-1': { id: 'vid-1', name: 'v.mp4', metaVideoId: 'SIMULADO-video-1', adAccountId: 'act_2041766169854797', status: 'ready', warnings: [] } };
const images = { 'img-1': { data: Buffer.from('x'), size: 1024 } };

test('Explorar saiu das opções: o rascunho descarta e a Meta nunca recebe explore', async () => {
  assert.ok(!spec.META_POSITIONS.includes('instagram_explore'));
  const cleaned = spec.sanitizeMeta(base({ adSets: [{ name: 'A', ads: [{ name: 'a', creative: { assetId: 'img-1', primaryText: 'p', headline: 'h' } }] }] }));
  assert.deepStrictEqual(cleaned.placements.positions, ['instagram_feed', 'instagram_stories', 'instagram_reels']);
  const r = await publisher.publish({ id: 'd', platform: 'meta', name: 'C', spec: cleaned, currency: 'BRL' }, account, { images });
  const t = r.requests.find((x) => x.url.endsWith('/adsets')).params.targeting;
  assert.deepStrictEqual(plain(t.instagram_positions).sort(), ['reels', 'story', 'stream']);
});

test('mensagem pré-preenchida: cada anúncio leva a sua em page_welcome_message, imagem e vídeo, e herda a da campanha', async () => {
  const cleaned = spec.sanitizeMeta(base({
    creative: { whatsappMessage: 'Olá, quero saber mais', whatsappGreeting: 'Oi! Já te respondemos.' },
    adSets: [
      { name: 'Vídeos', ads: [{ name: 'V1', creative: { videoId: 'vid-1', primaryText: 'p', headline: 'h', whatsappMessage: 'Olá, gostaria de saber mais sobre o iPhone 14' } }] },
      { name: 'Imagens', ads: [
        { name: 'I1', creative: { assetId: 'img-1', primaryText: 'p', headline: 'h', whatsappMessage: 'Olá, gostaria do iPhone 15', whatsappGreeting: 'Bem-vindo!' } },
        { name: 'I2', creative: { assetId: 'img-1', primaryText: 'p', headline: 'h' } },
      ] },
    ],
  }));
  assert.deepStrictEqual(spec.validateMeta(cleaned, { account }), []);
  const r = await publisher.publish({ id: 'd', platform: 'meta', name: 'C', spec: cleaned, currency: 'BRL' }, account, { images, videos });
  const story = (label) => r.requests.find((x) => x.label === `Criativo: ${label}`).params.object_story_spec;
  const welcome = (txt) => JSON.parse(txt);
  const v = welcome(story('V1').video_data.page_welcome_message);
  assert.deepStrictEqual(v, {
    type: 'VISUAL_EDITOR', version: 2, landing_screen_type: 'welcome_message', media_type: 'text',
    text_format: { customer_action_type: 'autofill_message', message: { text: 'Oi! Já te respondemos.', autofill_message: { content: 'Olá, gostaria de saber mais sobre o iPhone 14' } } },
  });
  const i1 = welcome(story('I1').link_data.page_welcome_message);
  assert.strictEqual(i1.text_format.message.autofill_message.content, 'Olá, gostaria do iPhone 15');
  assert.strictEqual(i1.text_format.message.text, 'Bem-vindo!');
  const i2 = welcome(story('I2').link_data.page_welcome_message);
  assert.strictEqual(i2.text_format.message.autofill_message.content, 'Olá, quero saber mais');
  assert.strictEqual(i2.text_format.message.text, 'Oi! Já te respondemos.');
  assert.strictEqual(typeof story('I1').link_data.page_welcome_message, 'string', 'a Meta recebe o JSON como texto');
  assert.deepStrictEqual(plain(story('I1').link_data.call_to_action), { type: 'WHATSAPP_MESSAGE', value: { app_destination: 'WHATSAPP' } });
});

test('sem saudação própria usa a padrão e avisa; sem mensagem não manda page_welcome_message; fora de mensagens não manda', async () => {
  const cleaned = spec.sanitizeMeta(base({
    adSets: [{ name: 'A', ads: [
      { name: 'a1', creative: { assetId: 'img-1', primaryText: 'p', headline: 'h', whatsappMessage: 'Oi' } },
      { name: 'a2', creative: { assetId: 'img-1', primaryText: 'p', headline: 'h' } },
    ] }],
  }));
  const r = await publisher.publish({ id: 'd', platform: 'meta', name: 'C', spec: cleaned, currency: 'BRL' }, account, { images });
  const a1 = r.requests.find((x) => x.label === 'Criativo: a1').params.object_story_spec.link_data;
  assert.strictEqual(JSON.parse(a1.page_welcome_message).text_format.message.text, 'Olá! Como podemos ajudar?');
  assert.ok(r.warnings.some((w) => w.includes('"a1"') && w.includes('saudação')));
  assert.strictEqual(r.requests.find((x) => x.label === 'Criativo: a2').params.object_story_spec.link_data.page_welcome_message, undefined);
  const site = spec.sanitizeMeta(base({ objective: 'trafego', creative: { link: 'https://x.com.br', cta: 'LEARN_MORE', whatsappMessage: 'ignorado' }, adSets: [{ name: 'A', ads: [{ name: 'a', creative: { assetId: 'img-1', primaryText: 'p', headline: 'h' } }] }] }));
  const r2 = await publisher.publish({ id: 'd', platform: 'meta', name: 'C', spec: site, currency: 'BRL' }, account, { images });
  assert.strictEqual(r2.requests.find((x) => x.label === 'Criativo: a').params.object_story_spec.link_data.page_welcome_message, undefined);
});

test('conjunto sem anúncio: valida, publica só a estrutura pausada e não exige a Página', async () => {
  const cleaned = spec.sanitizeMeta(base({
    adSets: [
      { name: 'Vídeos', ads: [] },
      { name: 'Imagens', ads: [{ name: 'I1', creative: { assetId: 'img-1', primaryText: 'p', headline: 'h' } }] },
    ],
  }));
  assert.deepStrictEqual(spec.validateMeta(cleaned, { account }), []);
  const r = await publisher.publish({ id: 'd', platform: 'meta', name: 'C', spec: cleaned, currency: 'BRL' }, account, { images });
  assert.strictEqual(r.requests.filter((x) => x.url.endsWith('/adsets')).length, 2);
  assert.strictEqual(r.requests.filter((x) => x.url.endsWith('/ads')).length, 1);
  assert.deepStrictEqual(r.created.filter((c) => c.type === 'adset').map((c) => c.name), ['Vídeos', 'Imagens']);

  const nenhum = spec.sanitizeMeta(base({ adSets: [{ name: 'Vídeos', ads: [] }, { name: 'Imagens', ads: [] }] }));
  const semPagina = { meta: { adAccountId: '2041766169854797' } };
  assert.deepStrictEqual(spec.validateMeta(nenhum, { account: semPagina }), []);
  const r2 = await publisher.publish({ id: 'd', platform: 'meta', name: 'C', spec: nenhum, currency: 'BRL' }, account, {});
  assert.deepStrictEqual(r2.requests.map((x) => x.label), ['Campanha', 'Conjunto: Vídeos', 'Conjunto: Imagens']);
  for (const x of r2.requests) assert.strictEqual(x.params.status, 'PAUSED');
});

test('anúncios novos: pede mídia, texto e nome, e recusa nome repetido sem duplicar', () => {
  const cleaned = spec.sanitizeMeta(base({ adSets: [{ name: 'A', ads: [{ name: 'Existente', creative: { assetId: 'img-1', primaryText: 'p', headline: 'h' } }] }] }));
  const ok = spec.prepareAppendAds(cleaned, [{ name: 'Novo', creative: { videoId: 'vid-1', primaryText: 'p', headline: 'h' } }], { existingNames: ['Existente'], account });
  assert.deepStrictEqual(ok.problems, []);
  const bad = spec.prepareAppendAds(cleaned, [
    { name: 'existente', creative: { assetId: 'img-1', primaryText: 'p', headline: 'h' } },
    { name: 'Dois', creative: { primaryText: 'p' } },
    { name: 'Dois', creative: { assetId: 'img-1', primaryText: 'p', headline: 'h' } },
  ], { existingNames: ['Existente'], account });
  assert.ok(bad.problems.some((p) => p.includes('Já existe um anúncio chamado "existente"')));
  assert.ok(bad.problems.some((p) => p.includes('Envie a imagem ou o vídeo')));
  assert.ok(bad.problems.some((p) => p.includes('Já existe um anúncio chamado "Dois"')));
  assert.ok(spec.prepareAppendAds(cleaned, [], { account }).problems[0].includes('pelo menos um anúncio'));
});

const published = (extra = {}) => ({
  id: 'd', platform: 'meta', name: 'C', currency: 'BRL', status: 'published',
  spec: spec.sanitizeMeta(base({ adSets: [{ name: 'Vídeos', ads: [] }, { name: 'Imagens', ads: [{ name: 'I1', creative: { assetId: 'img-1', primaryText: 'p', headline: 'h' } }] }] })),
  publish: { mock: true, created: [{ type: 'campaign', name: 'C', id: 'SIMULADO-c' }, { type: 'adset', name: 'Vídeos', id: 'SIMULADO-s1' }, { type: 'adset', name: 'Imagens', id: 'SIMULADO-s2' }, { type: 'ad', name: 'I1', id: 'SIMULADO-a' }] },
  ...extra,
});

test('adicionar anúncio ao conjunto publicado: só criativo e anúncio, PAUSADOS, no conjunto certo, sem tocar campanha nem conjunto', async () => {
  const draft = published();
  const { ads, problems } = spec.prepareAppendAds(draft.spec, [{ name: 'V1', creative: { videoId: 'vid-1', primaryText: 'p', headline: 'h', whatsappMessage: 'Olá, iPhone 14' } }], { existingNames: ['I1'], account });
  assert.deepStrictEqual(problems, []);
  const r = await publisher.appendAds(draft, account, { adSetName: 'Vídeos', ads, images, videos });
  assert.strictEqual(r.mock, true);
  assert.deepStrictEqual(r.requests.map((x) => x.label), ['Criativo: V1', 'Anúncio: V1']);
  const ad = r.requests[1].params;
  assert.strictEqual(ad.adset_id, 'SIMULADO-s1');
  assert.strictEqual(ad.status, 'PAUSED');
  const vd = r.requests[0].params.object_story_spec.video_data;
  assert.strictEqual(vd.video_id, 'SIMULADO-video-1');
  assert.ok(JSON.parse(vd.page_welcome_message).text_format.message.autofill_message.content.includes('iPhone 14'));
  assert.ok(!r.requests.some((x) => /\/(campaigns|adsets)$/.test(x.url)));
  await assert.rejects(() => publisher.appendAds(draft, account, { adSetName: 'Inexistente', ads, images, videos }), /não está entre os que esta campanha criou/);
});

test('tela: campos da mensagem do WhatsApp por anúncio, bloco de anúncios novos e sem Explorar', () => {
  const html = require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'index.html'), 'utf8');
  assert.match(html, /id="cpAdWpp_\$\{i\}_\$\{j\}"/);
  assert.ok(html.includes("cpIn(`cpAdGreet_${i}_${j}`"));
  assert.match(html, /id="cpWppMsg"/);
  assert.match(html, /function cpAppendHtml\(/);
  assert.match(html, /append-ads/);
  assert.match(html, /Conjunto sem anúncio por enquanto/);
  assert.doesNotMatch(html, /O conjunto precisa de pelo menos um anúncio/);
  const pos = /const CP_POS = \{[^}]*\}/.exec(html)[0];
  assert.ok(!pos.includes('explore'));
});
