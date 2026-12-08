// Troca da mensagem padrão do WhatsApp de um anúncio existente, com a Meta de mentira (fetch trocado).
process.env.USE_MOCK_DATA = 'false';
process.env.CAMPAIGNS_PUBLISH_ENABLED = 'true';
process.env.META_SYSTEM_USER_TOKEN = 'token-secreto-de-teste';

const test = require('node:test');
const assert = require('node:assert');
const publisher = require('../src/services/campaignPublisher');

const account = { meta: { adAccountId: '777', pageId: '111' } };
const realFetch = global.fetch;
test.afterEach(() => { global.fetch = realFetch; });

const welcome = (title, greeting = 'Olá! Como posso ajudar?') => JSON.stringify({
  type: 'VISUAL_EDITOR', version: 2, landing_screen_type: 'welcome_message', media_type: 'text',
  text_format: { customer_action_type: 'ice_breakers', message: { text: greeting, ice_breakers: [{ title }] } },
  image_format: { customer_action_type: 'quick_replies', message: { text: greeting, quick_replies: [{ title: 'Gostaria de saber mais' }] } },
  video_format: { customer_action_type: 'quick_replies', message: { text: greeting, quick_replies: [{ title: 'Gostaria de saber mais' }] } },
  template_id: '1',
});

function fakeMeta({ accountId = '777', postAdFails = false } = {}) {
  const state = { calls: [] };
  const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
  global.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    const p = u.pathname.replace(/^\/v[\d.]+\//, '');
    const params = {};
    if (!init.method || init.method === 'GET') u.searchParams.forEach((v, k) => { params[k] = v; });
    else new URLSearchParams(String(init.body)).forEach((v, k) => { params[k] = v; });
    state.calls.push({ method: init.method || 'GET', path: p, params });
    if ((!init.method || init.method === 'GET') && p === '5001') {
      return json({ id: '5001', name: 'VAD04', account_id: accountId, adset_id: '9', status: 'ACTIVE', effective_status: 'ACTIVE',
        creative: { id: 'c1', object_story_spec: { page_id: '111', video_data: { video_id: 'v1', image_hash: 'h1', image_url: 'https://x/y.jpg', message: 'texto', title: 'tit', call_to_action: { type: 'WHATSAPP_MESSAGE', value: { app_destination: 'WHATSAPP' } }, page_welcome_message: welcome('Quero saber mais sobre o conjunto casal') } } } });
    }
    if (init.method === 'POST' && p === 'act_777/adcreatives') return json({ id: 'c2' });
    if (init.method === 'POST' && p === '5001') return postAdFails ? json({ error: { message: 'falha', code: 1 } }, 400) : json({ success: true });
    return json({ error: { message: `rota não prevista: ${p}`, code: 1 } }, 400);
  };
  return state;
}

test('dryRun mostra antes e depois e não escreve nada', async () => {
  const st = fakeMeta();
  const r = await publisher.replaceAdWhatsappMessage(account, { adId: '5001', iceBreakers: ['Qual o valor da base baú?'], dryRun: true });
  assert.strictEqual(r.alterado, false);
  assert.deepStrictEqual(r.antes.iceBreakers, ['Quero saber mais sobre o conjunto casal']);
  assert.deepStrictEqual(r.depois.iceBreakers, ['Qual o valor da base baú?']);
  assert.ok(st.calls.every((c) => c.method === 'GET'));
});

test('troca: cria criativo idêntico com o modelo novo, opt-out, e aponta o mesmo anúncio', async () => {
  const st = fakeMeta();
  const r = await publisher.replaceAdWhatsappMessage(account, { adId: '5001', greeting: 'Oi! Aqui é a Oniflex.', iceBreakers: ['Qual o valor?'] });
  assert.strictEqual(r.alterado, true);
  assert.strictEqual(r.creativeNovoId, 'c2');
  const cr = st.calls.find((c) => c.path === 'act_777/adcreatives');
  const vd = JSON.parse(cr.params.object_story_spec).video_data;
  assert.strictEqual(vd.video_id, 'v1'); assert.strictEqual(vd.image_hash, 'h1'); assert.ok(!('image_url' in vd)); assert.strictEqual(vd.title, 'tit'); assert.strictEqual(vd.message, 'texto');
  const w = JSON.parse(vd.page_welcome_message);
  assert.strictEqual(w.text_format.message.text, 'Oi! Aqui é a Oniflex.');
  assert.strictEqual(w.video_format.message.text, 'Oi! Aqui é a Oniflex.');
  assert.deepStrictEqual(w.text_format.message.ice_breakers, [{ title: 'Qual o valor?' }]);
  assert.strictEqual(w.template_id, '1');
  assert.ok(Object.values(JSON.parse(cr.params.degrees_of_freedom_spec).creative_features_spec).every((f) => f.enroll_status === 'OPT_OUT'));
  const upd = st.calls.find((c) => c.method === 'POST' && c.path === '5001');
  assert.deepStrictEqual(JSON.parse(upd.params.creative), { creative_id: 'c2' });
  assert.ok(!('status' in upd.params));
});

test('anúncio de outra conta é recusado sem escrever', async () => {
  const st = fakeMeta({ accountId: '999' });
  await assert.rejects(() => publisher.replaceAdWhatsappMessage(account, { adId: '5001', iceBreakers: ['x'] }), (e) => e.status === 403);
  assert.ok(st.calls.every((c) => c.method === 'GET'));
});

test('quantidade diferente de perguntas e mensagem igual são recusadas', async () => {
  fakeMeta();
  await assert.rejects(() => publisher.replaceAdWhatsappMessage(account, { adId: '5001', iceBreakers: ['a', 'b'] }), (e) => e.status === 422);
  await assert.rejects(() => publisher.replaceAdWhatsappMessage(account, { adId: '5001', iceBreakers: ['Quero saber mais sobre o conjunto casal'] }), (e) => e.status === 422);
});

test('se apontar o anúncio falha, o erro informa o criativo novo criado', async () => {
  fakeMeta({ postAdFails: true });
  await assert.rejects(() => publisher.replaceAdWhatsappMessage(account, { adId: '5001', iceBreakers: ['Qual o valor?'] }), (e) => e.partialCreated[0].id === 'c2');
});
