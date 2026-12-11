// node --test test/clientHistory.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const express = require('express');

const clientHistory = require('../src/lib/clientHistory');
const historyStore = require('../src/data/clientHistoryStore');
const accountsStore = require('../src/data/accountsStore');
const accountsRoutes = require('../src/routes/accounts');
const agentRoutes = require('../src/routes/agentHistory');
const publicRoutes = require('../src/routes/public');
const clientRoutes = require('../src/routes/client');
const { createSessionToken } = require('../src/lib/auth');
const { requireAdminAuth } = require('../src/middleware/adminAuth');

const html = fs.readFileSync(path.join(__dirname, '../../index.html'), 'utf8');
const serverSrc = fs.readFileSync(path.join(__dirname, '../src/server.js'), 'utf8');
const TOKEN = 'sid-test-token-historico';

test('horário de Brasília e validação da entrada', () => {
  const when = clientHistory.formatBrasilia('2026-12-11T17:30:00.000Z');
  assert.match(when, /11\/12\/2026/);
  assert.match(when, /14:30/);

  const badPlatform = clientHistory.normalize({ author: 'Gestor Arvis', platform: 'tiktok', type: 'campanha', description: 'Mudou a campanha.' });
  assert.match(badPlatform.error, /Plataforma/);
  const badType = clientHistory.normalize({ author: 'Gestor Arvis', platform: 'meta', type: 'lance', description: 'Mudou a campanha.' });
  assert.match(badType.error, /Tipo/);
  const short = clientHistory.normalize({ author: 'A', platform: 'meta', type: 'campanha', description: 'Mudou a campanha.' });
  assert.match(short.error, /autor/);

  const alias = clientHistory.normalize({ author: 'Gestor Arvis', platform: 'Meta Ads', type: 'orçamento', description: 'Orçamento diário da campanha X de R$ 50 para R$ 80.' });
  assert.equal(alias.error, undefined);
  assert.equal(alias.entry.platform, 'meta');
  assert.equal(alias.entry.type, 'orcamento');
  assert.equal(alias.entry.author, 'Gestor Arvis');
});

test('a tela esconde o histórico no link e no login do cliente', () => {
  assert.match(html, /class="cd-pane cnav-admin" id="cdPaneHistory"/);
  assert.match(html, /class="g-tab cnav-admin" id="cdTabBtnHistory"/);
  assert.match(html, /body\.public-mode #cdPaneHistory/);
  assert.match(html, /body\.client-mode #cdPaneHistory/);
  assert.match(html, /CLIENT_MODE && \(tab === 'integrations' \|\| tab === 'history'\)/);
  const start = html.indexOf('function historyWhen');
  const end = html.indexOf('/* ---------- Detalhe do cliente', start);
  const fn = html.slice(start, end);
  assert.ok(start > 0 && end > start);
  assert.equal(fn.includes('.reverse()'), false);
  assert.match(fn, /PUBLIC_TOKEN \|\| CLIENT_MODE/);
  assert.match(fn, /America\/Sao_Paulo/);
  assert.match(fn, /atBrasilia/);
  assert.match(fn, /\/historico/);
  assert.equal(fn.includes('/api/agentes'), false);
  assert.equal(html.includes('SID_AGENT_LOG_TOKEN'), false);
  assert.match(serverSrc, /app\.use\('\/api\/agentes', require\('\.\/routes\/agentHistory'\)\)/);
  assert.equal(/requireAdminAuth,\s*require\('\.\/routes\/agentHistory'\)/.test(serverSrc), false);
  assert.match(serverSrc, /2026-12-11-whatsapp-token-cliente/);
  assert.match(serverSrc, /deactivateAbmix\(accountsStore\)/);
});

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function request(port, method, reqPath, { token, body } = {}) {
  const payload = body === undefined ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch (e) { json = { raw: text }; }
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test('endpoint dos agentes, painel e visão do cliente', async () => {
  const prev = process.env.SID_AGENT_LOG_TOKEN;
  delete process.env.SID_AGENT_LOG_TOKEN;
  historyStore.useMemory();
  let row = {
    id: 'otica',
    name: 'Ótica Visão',
    niche: 'Ótica',
    status: 'ativo',
    shareToken: 'share-do-cliente',
    clientAuth: { username: 'otica' },
    meta: { status: 'not_connected' },
    google: { status: 'not_connected' },
    activityLog: [{ id: 'old', text: 'NOTA-INTERNA-XYZ', author: 'JC', at: '2026-01-01T15:00:00.000Z' }],
  };
  const arvis = { id: 'arvis', name: 'Arvis', status: 'pausado', meta: {}, google: {}, activityLog: [] };
  const orig = {
    getAll: accountsStore.getAll,
    getById: accountsStore.getById,
    update: accountsStore.update,
    getByShareToken: accountsStore.getByShareToken,
  };
  accountsStore.getAll = async () => [row, arvis];
  accountsStore.getById = async (id) => [row, arvis].find((a) => a.id === id) || null;
  accountsStore.update = async (id, changes) => {
    const current = id === 'otica' ? row : arvis;
    const next = { ...current, ...changes };
    if (id === 'otica') row = next;
    return next;
  };
  accountsStore.getByShareToken = async (token) => (token === 'share-do-cliente' ? row : null);

  const app = express();
  app.use(express.json());
  app.use('/api/agentes', agentRoutes);
  app.use('/api/accounts', requireAdminAuth, accountsRoutes);
  app.use('/api/public', publicRoutes);
  app.use('/api/client', (req, res, next) => { req.client = row; next(); }, clientRoutes);
  const server = await listen(app);
  const port = server.address().port;
  const admin = createSessionToken('jc');
  const client = createSessionToken('otica', { role: 'client', clientId: 'otica', v: '1' });

  try {
    const off = await request(port, 'GET', '/api/agentes/clientes/otica/historico');
    assert.equal(off.status, 503);
    assert.match(off.json.error, /SID_AGENT_LOG_TOKEN/);
    assert.equal(off.json.code, 'not_configured');

    process.env.SID_AGENT_LOG_TOKEN = TOKEN;

    const missing = await request(port, 'GET', '/api/agentes/clientes/otica/historico');
    assert.equal(missing.status, 401);
    assert.equal(missing.json.code, 'missing_token');

    const query = await request(port, 'GET', `/api/agentes/clientes/otica/historico?token=${TOKEN}`);
    assert.equal(query.status, 401);

    const wrong = await request(port, 'POST', '/api/agentes/clientes/otica/historico', {
      token: 'token-errado-que-nao-pode-voltar',
      body: { author: 'Gestor Arvis', platform: 'meta', type: 'campanha', description: 'Não deve gravar.' },
    });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.text.includes('token-errado-que-nao-pode-voltar'), false);
    assert.equal(historyStore.memoryRows().length, 0);

    const session = await request(port, 'GET', '/api/agentes/clientes/otica/historico', { token: admin });
    assert.equal(session.status, 401);

    const asClient = await request(port, 'GET', '/api/accounts/otica/historico', { token: client });
    assert.equal(asClient.status, 403);
    assert.equal(JSON.stringify(asClient.json).includes('NOTA-INTERNA-XYZ'), false);

    const pub = await request(port, 'GET', '/api/public/share-do-cliente/info');
    assert.equal(pub.status, 200);
    assert.equal(JSON.stringify(pub.json).includes('NOTA-INTERNA-XYZ'), false);
    assert.equal(pub.json.activityLog, undefined);

    const me = await request(port, 'GET', '/api/client/me');
    assert.equal(me.status, 200);
    assert.equal(JSON.stringify(me.json).includes('NOTA-INTERNA-XYZ'), false);
    assert.equal(me.json.activityLog, undefined);

    const badSlug = await request(port, 'GET', '/api/agentes/clientes/foo.bar/historico', { token: TOKEN });
    assert.equal(badSlug.status, 400);

    const unknown = await request(port, 'GET', '/api/agentes/clientes/nao-existe/historico', { token: TOKEN });
    assert.equal(unknown.status, 404);

    const badBody = await request(port, 'POST', '/api/agentes/clientes/otica/historico', {
      token: TOKEN,
      body: { author: 'Gestor Arvis', platform: 'meta', type: 'campanha', description: 'ok' },
    });
    assert.equal(badBody.status, 400);

    const leaked = await request(port, 'POST', '/api/agentes/clientes/otica/historico', {
      token: TOKEN,
      body: { author: 'Gestor Arvis', platform: 'meta', type: 'campanha', description: `Usou o token ${TOKEN} sem querer.` },
    });
    assert.equal(leaked.status, 400);
    assert.equal(leaked.text.includes(TOKEN), false);

    const backdated = await request(port, 'POST', '/api/agentes/clientes/otica/historico', {
      token: TOKEN,
      body: {
        author: 'Gestor Arvis',
        platform: 'Meta',
        type: 'orçamento',
        description: 'Orçamento diário da campanha X de R$ 50 para R$ 80.',
        at: '2000-01-01T00:00:00.000Z',
      },
    });
    assert.equal(backdated.status, 201);
    assert.equal(backdated.json.author, 'Gestor Arvis');
    assert.equal(backdated.json.platform, 'meta');
    assert.equal(backdated.json.type, 'orcamento');
    assert.equal(backdated.json.platformLabel, 'Meta');
    assert.equal(backdated.json.typeLabel, 'Orçamento');
    assert.notEqual(backdated.json.at.slice(0, 4), '2000');
    assert.match(backdated.json.atBrasilia, /\d{2}\/\d{2}\/\d{4}/);

    const patched = await request(port, 'PATCH', '/api/accounts/otica', { token: admin, body: { status: 'pausado' } });
    assert.equal(patched.status, 200);
    assert.equal(patched.json.status, 'pausado');

    const note = await request(port, 'POST', '/api/accounts/otica/log', { token: admin, body: { text: 'Reunião de alinhamento com o cliente.' } });
    assert.equal(note.status, 201);

    const listed = await request(port, 'GET', '/api/agentes/clientes/otica/historico', { token: TOKEN });
    assert.equal(listed.status, 200);
    assert.equal(listed.json.clientId, 'otica');
    assert.equal(listed.json.name, 'Ótica Visão');
    const texts = listed.json.entries.map((e) => e.description);
    assert.equal(texts.filter((t) => t === 'Orçamento diário da campanha X de R$ 50 para R$ 80.').length, 1);
    assert.equal(texts.filter((t) => t === 'Reunião de alinhamento com o cliente.').length, 1);
    assert.ok(texts.some((t) => t.includes('Status do cliente alterado de ativo para pausado')));
    assert.equal(texts[texts.length - 1], 'NOTA-INTERNA-XYZ');
    assert.equal(listed.json.entries[0].at >= listed.json.entries[listed.json.entries.length - 1].at, true);
    const statusEntry = listed.json.entries.find((e) => e.description.includes('Status do cliente'));
    assert.equal(statusEntry.author, 'Sistema');
    assert.equal(statusEntry.platform, 'outro');
    assert.equal(statusEntry.type, 'configuracao');
    const noteEntry = listed.json.entries.find((e) => e.description.startsWith('Reunião'));
    assert.equal(noteEntry.author, 'jc');

    const panel = await request(port, 'GET', '/api/accounts/otica/historico', { token: admin });
    assert.equal(panel.status, 200);
    assert.equal(panel.json.entries.length, listed.json.entries.length);
    assert.equal(JSON.stringify(panel.json).includes('share-do-cliente'), false);

    const other = await request(port, 'GET', '/api/agentes/clientes/arvis/historico', { token: TOKEN });
    assert.equal(other.status, 200);
    assert.equal(other.json.entries.length, 0);

    const again = await request(port, 'GET', '/api/public/share-do-cliente/info');
    assert.equal(JSON.stringify(again.json).includes('Gestor Arvis'), false);
    assert.equal(JSON.stringify(again.json).includes('Orçamento diário'), false);
  } finally {
    server.close();
    historyStore.resetMemory();
    accountsStore.getAll = orig.getAll;
    accountsStore.getById = orig.getById;
    accountsStore.update = orig.update;
    accountsStore.getByShareToken = orig.getByShareToken;
    if (prev === undefined) delete process.env.SID_AGENT_LOG_TOKEN;
    else process.env.SID_AGENT_LOG_TOKEN = prev;
  }
});
