// node --test test/clientStatus.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const vm = require('node:vm');
const express = require('express');

const clientStatus = require('../src/lib/clientStatus');
const accountsStore = require('../src/data/accountsStore');
const accountsRoutes = require('../src/routes/accounts');
const { createSessionToken } = require('../src/lib/auth');
const { requireAdminAuth } = require('../src/middleware/adminAuth');

const html = fs.readFileSync(path.join(__dirname, '../../index.html'), 'utf8');

function extractFunction(src, name) {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `função ${name} não está no painel`);
  let i = src.indexOf('{', start);
  const stack = ['{'];
  i += 1;
  while (i < src.length && stack.length) {
    const c = src[i];
    const top = stack[stack.length - 1];
    if (top === '"' || top === "'" || top === '`') {
      if (c === '\\') { i += 2; continue; }
      if (top === '`' && c === '$' && src[i + 1] === '{') { stack.push('${'); i += 2; continue; }
      if (c === top) stack.pop();
      i += 1;
      continue;
    }
    if (top === '${') {
      if (c === '"' || c === "'" || c === '`') { stack.push(c); i += 1; continue; }
      if (c === '{') { stack.push('{'); i += 1; continue; }
      if (c === '}') { stack.pop(); i += 1; continue; }
      i += 1;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { stack.push(c); i += 1; continue; }
    if (c === '{') { stack.push('{'); i += 1; continue; }
    if (c === '}') { stack.pop(); i += 1; continue; }
    i += 1;
  }
  assert.equal(stack.length, 0, `função ${name} não fechou`);
  return src.slice(start, i);
}

function loadSwitcher() {
  const src = [
    'function sbSetWsLabel(name){ __sbLabel = name; }',
    'function alertsFor(){ return null; }',
    'function openAlerts(){ return []; }',
    'function escapeHtml(s){ return String(s == null ? "" : s); }',
    'const initials = n => String(n || "?").split(" ").slice(0,2).map(w => w[0] || "").join("").toUpperCase();',
    'var rawAccountsById = {};',
    'var operationalIds = null;',
    'var WS = "agency";',
    'var __sbLabel = "";',
    'var __wsList = "";',
    extractFunction(html, 'isInactiveClient'),
    extractFunction(html, 'isInternalClient'),
    extractFunction(html, 'isOutOfOperation'),
    extractFunction(html, 'clientAgency'),
    extractFunction(html, 'ovActiveAccounts'),
    extractFunction(html, 'renderWsMenu'),
    extractFunction(html, 'wsApplyUi'),
  ].join('\n');
  const els = {};
  function makeEl() {
    return {
      style: {},
      textContent: '',
      innerHTML: '',
      classList: { toggle() {}, add() {}, remove() {} },
    };
  }
  const document = {
    body: makeEl(),
    getElementById(id) {
      if (!els[id]) els[id] = makeEl();
      return els[id];
    },
  };
  const ctx = { document, rawAccountsById: {}, WS: 'agency', console };
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  ctx._els = els;
  return ctx;
}

const ACCOUNTS = {
  abmix: { id: 'abmix', name: 'Abmix', status: 'ativo', agency: 'instinto' },
  bios: { id: 'bios', name: 'Biòs Farmacêutica', status: 'ativo', agency: 'instinto' },
  'lf-apple': { id: 'lf-apple', name: 'LF Apple', status: 'onboarding', agency: 'instinto' },
  arvis: { id: 'arvis', name: 'Arvis', status: 'pausado', agency: 'instinto' },
  's-ntese-moema': { id: 's-ntese-moema', name: 'Síntese Moema', status: 'inativo', agency: 'instinto' },
  antigo: { id: 'antigo', name: 'Cliente Antigo', status: ' Desativado ', agency: 'instinto' },
  trafegar: { id: 'trafegar', name: 'Cliente Trafegar', status: 'ativo', agency: 'trafegar-media' },
};

test('status inativo e desativado são o mesmo cadastro fora da operação', () => {
  for (const status of ['inativo', 'Inativo', ' inativa ', 'desativado', 'DESATIVADA', 'Desativado']) {
    assert.equal(clientStatus.isInactiveStatus(status), true, status);
    assert.equal(clientStatus.canonicalStatus(status), 'inativo', status);
  }
  for (const status of ['ativo', 'onboarding', 'pausado', '', null, undefined, 'suspenso']) {
    assert.equal(clientStatus.isInactiveStatus(status), false, String(status));
  }
  assert.equal(clientStatus.canonicalStatus('Ativo'), 'ativo');
  assert.equal(clientStatus.canonicalStatus('pausado'), 'pausado');
  assert.equal(clientStatus.canonicalStatus('onboarding'), 'onboarding');
  assert.equal(clientStatus.canonicalStatus('suspenso'), null);
  assert.equal(clientStatus.isInactiveClient({ status: 'desativado' }), true);
  assert.equal(clientStatus.isInactiveClient({ status: 'ativo', meta: { status: 'not_connected' } }), false);
  assert.equal(clientStatus.isInactiveClient(null), false);
});

test('seletor lista ativos e a agência, e esconde inativos na lista e na busca', () => {
  const ui = loadSwitcher();
  ui.rawAccountsById = ACCOUNTS;
  ui.WS = 'lf-apple';
  ui.renderWsMenu('');
  const all = ui.document.getElementById('wsList').innerHTML;
  assert.match(all, /Instinto Digital \(Agência\)/);
  assert.match(all, />Abmix</);
  assert.match(all, />LF Apple</);
  assert.match(all, />Arvis</);
  assert.doesNotMatch(all, /Síntese Moema/);
  assert.doesNotMatch(all, /Cliente Antigo/);
  assert.doesNotMatch(all, /Cliente Trafegar/);

  ui.renderWsMenu('sintese');
  const search = ui.document.getElementById('wsList').innerHTML;
  assert.match(search, /Instinto Digital \(Agência\)/);
  assert.doesNotMatch(search, /Síntese Moema/);
  assert.match(search, /Nenhum cliente encontrado/);

  ui.renderWsMenu('abmix');
  const hit = ui.document.getElementById('wsList').innerHTML;
  assert.match(hit, /Instinto Digital \(Agência\)/);
  assert.match(hit, />Abmix</);
  assert.doesNotMatch(hit, /Síntese Moema/);

  const names = ui.ovActiveAccounts().map((a) => a.name);
  assert.deepEqual(names, ['Abmix', 'Arvis', 'Biòs Farmacêutica', 'LF Apple']);
  ui.renderWsMenu('bios');
  const accent = ui.document.getElementById('wsList').innerHTML;
  assert.match(accent, /Biòs Farmacêutica/);
  assert.match(accent, /Instinto Digital \(Agência\)/);
});

test('seletor esconde a Abmix inativa, mantém a agência e o selo Interno', () => {
  const ui = loadSwitcher();
  ui.rawAccountsById = {
    ...ACCOUNTS,
    abmix: { id: 'abmix', name: 'Abmix', status: 'inativo', agency: 'instinto' },
    instinto: { id: 'instinto-digital', name: 'Instinto Digital', status: 'ativo', internal: true, agency: 'instinto' },
  };
  ui.WS = 'agency';
  ui.renderWsMenu('');
  const menu = ui.document.getElementById('wsList').innerHTML;
  assert.match(menu, /Instinto Digital \(Agência\)/);
  assert.match(menu, /Interno/);
  assert.match(menu, />Instinto Digital</);
  assert.doesNotMatch(menu, />Abmix</);
  assert.match(menu, />Arvis</);

  ui.renderWsMenu('abmix');
  const search = ui.document.getElementById('wsList').innerHTML;
  assert.match(search, /Instinto Digital \(Agência\)/);
  assert.doesNotMatch(search, />Abmix</);
  assert.match(search, /Nenhum cliente encontrado/);

  // A lista que GET /api/accounts devolve (sem inativos) também manda no seletor.
  ui.rawAccountsById.abmix = { id: 'abmix', name: 'Abmix', status: 'ativo', agency: 'instinto' };
  ui.operationalIds = new Set(['arvis', 'bios', 'lf-apple', 'instinto-digital']);
  ui.renderWsMenu('');
  const fromApi = ui.document.getElementById('wsList').innerHTML;
  assert.match(fromApi, /Instinto Digital \(Agência\)/);
  assert.doesNotMatch(fromApi, />Abmix</);
  assert.match(fromApi, />Arvis</);
});

test('cliente atual inativo continua abrindo no botão, sem entrar na lista', () => {
  const ui = loadSwitcher();
  ui.rawAccountsById = ACCOUNTS;
  ui.WS = 's-ntese-moema';
  assert.doesNotThrow(() => ui.wsApplyUi('s-ntese-moema'));
  assert.equal(ui.document.getElementById('wsName').textContent, 'Síntese Moema');
  assert.equal(ui.__sbLabel, 'Síntese Moema');
  ui.WS = 's-ntese-moema';
  assert.doesNotThrow(() => ui.renderWsMenu(''));
  const htmlMenu = ui.document.getElementById('wsList').innerHTML;
  assert.match(htmlMenu, /Instinto Digital \(Agência\)/);
  assert.doesNotMatch(htmlMenu, /Síntese Moema/);
  assert.doesNotThrow(() => ui.wsApplyUi('sumiu'));
  assert.equal(ui.document.getElementById('wsName').textContent, 'Cliente');
});

test('a lista da sidebar esconde inativo e o número do grupo acompanha', () => {
  const src = [
    'function escapeHtml(s){ return String(s == null ? "" : s); }',
    'const initials = n => String(n || "?").split(" ").slice(0,2).map(w => (w[0] || "")).join("").toUpperCase();',
    'const dotColor = s => s==="on" ? "green" : "gray";',
    'const statusLabel = s => s==="on" ? "Conectado" : "Não conectado";',
    'var rawAccountsById = {};',
    extractFunction(html, 'isInactiveClient'),
    extractFunction(html, 'isInternalClient'),
    extractFunction(html, 'isOutOfOperation'),
    extractFunction(html, 'clientAgency'),
    extractFunction(html, 'sidebarClientRow'),
    extractFunction(html, 'sbItemAvailable'),
    extractFunction(html, 'sbSyncGroupCounts'),
    extractFunction(html, 'renderSidebarAndConnections'),
    extractFunction(html, 'alertRecVisible'),
    extractFunction(html, 'visibleAlertClients'),
  ].join('\n');
  function makeList(){
    const n = { children: [] };
    Object.defineProperty(n, 'innerHTML', { set(v){ if (v === '') n.children.length = 0; }, get(){ return ''; } });
    n.appendChild = (c) => { n.children.push(c); return c; };
    return n;
  }
  function makeGroup(list){
    const count = { textContent: '' };
    return {
      style: { display: '' },
      classList: { contains(){ return false; } },
      querySelector(sel){ return sel === '.nav-group-count' ? count : null; },
      querySelectorAll(sel){ return sel === '.nav-item, .client-item' ? list.children.slice() : []; },
      count,
    };
  }
  const instinto = makeList();
  const trafegar = makeList();
  const groups = [makeGroup(instinto), makeGroup(trafegar)];
  const els = { clientList: instinto, clientListTrafegar: trafegar };
  const document = {
    body: { classList: { contains(){ return false; } } },
    getElementById(id){ return els[id] || null; },
    querySelectorAll(sel){ return sel === '.nav-group' ? groups : []; },
    createElement(){
      const row = { style: { display: '' }, dataset: {}, className: '', innerHTML: '' };
      row.classList = { contains(c){ return String(row.className).split(/\s+/).includes(c); } };
      return row;
    },
  };
  const ctx = { document, rawAccountsById: {}, ALERTS: null, console };
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  ctx.renderSidebarAndConnections([
    { id: 'abmix', name: 'Abmix', status: 'ativo', agency: 'instinto', meta: 'on', google: 'on', ig: 'on' },
    { id: 'arvis', name: 'Arvis', status: 'pausado', agency: 'instinto', meta: 'on', google: 'off', ig: 'on' },
    { id: 'novo', name: 'LF Apple', status: 'onboarding', agency: 'instinto', meta: 'off', google: 'off', ig: 'off' },
    { id: 'sintese', name: 'Síntese Moema', status: 'inativo', agency: 'instinto', meta: 'on', google: 'on', ig: 'on' },
    { id: 'antigo', name: 'Cliente Antigo', status: 'Desativado', agency: 'instinto', meta: 'on', google: 'off', ig: 'off' },
    { id: 'traf', name: 'Cliente Trafegar', status: 'ativo', agency: 'trafegar-media', meta: 'on', google: 'on', ig: 'off' },
    { id: 'traf-off', name: 'Trafegar Saiu', status: 'inativo', agency: 'trafegar-media', meta: 'on', google: 'on', ig: 'on' },
  ]);
  const names = instinto.children.map((row) => row.innerHTML);
  const joined = names.join('\n');
  assert.match(joined, /Abmix/);
  assert.match(joined, /Arvis/);
  assert.match(joined, /LF Apple/);
  assert.doesNotMatch(joined, /Síntese Moema/);
  assert.doesNotMatch(joined, /Cliente Antigo/);
  assert.equal(groups[0].count.textContent, '3');
  assert.match(trafegar.children.map((row) => row.innerHTML).join('\n'), /Cliente Trafegar/);
  assert.doesNotMatch(trafegar.children.map((row) => row.innerHTML).join('\n'), /Trafegar Saiu/);
  assert.equal(groups[1].count.textContent, '1');

  ctx.rawAccountsById = {
    abmix: { id: 'abmix', status: 'inativo' },
    arvis: { id: 'arvis', status: 'ativo' },
    antigo: { id: 'antigo', status: 'desativada' },
  };
  ctx.ALERTS = { clients: [
    { clientId: 'abmix', name: 'Abmix', alerts: [{ id: 'meta:balance', severity: 'critical' }] },
    { clientId: 'arvis', name: 'Arvis', alerts: [{ id: 'meta:status', severity: 'warning' }] },
    { clientId: 'antigo', name: 'Cliente Antigo', alerts: [{ id: 'google:billing', severity: 'critical' }] },
    { clientId: 'sumiu', name: 'Sem ficha', alerts: [{ id: 'meta:ctr', severity: 'warning' }] },
  ] };
  assert.deepEqual(ctx.visibleAlertClients().map((c) => c.clientId), ['arvis', 'sumiu']);
});

test('cliente interno aparece na sidebar com o selo Interno e não entra na contagem', () => {
  const src = [
    'function escapeHtml(s){ return String(s == null ? "" : s); }',
    'const initials = n => String(n || "?").split(" ").slice(0,2).map(w => (w[0] || "")).join("").toUpperCase();',
    'const dotColor = s => "gray";',
    'const statusLabel = s => "Não conectado";',
    'var rawAccountsById = {};',
    extractFunction(html, 'isInactiveClient'),
    extractFunction(html, 'isInternalClient'),
    extractFunction(html, 'isOutOfOperation'),
    extractFunction(html, 'clientAgency'),
    extractFunction(html, 'sidebarClientRow'),
    extractFunction(html, 'sbItemAvailable'),
    extractFunction(html, 'sbSyncGroupCounts'),
    extractFunction(html, 'renderSidebarAndConnections'),
  ].join('\n');
  function makeList(){
    const n = { children: [] };
    Object.defineProperty(n, 'innerHTML', { set(v){ if (v === '') n.children.length = 0; }, get(){ return ''; } });
    n.appendChild = (c) => { n.children.push(c); return c; };
    return n;
  }
  function makeGroup(list){
    const count = { textContent: '' };
    return {
      style: { display: '' },
      classList: { contains(){ return false; } },
      querySelector(sel){ return sel === '.nav-group-count' ? count : null; },
      querySelectorAll(sel){ return sel === '.nav-item, .client-item' ? list.children.slice() : []; },
      count,
    };
  }
  const instinto = makeList();
  const groups = [makeGroup(instinto), makeGroup(makeList())];
  const els = { clientList: instinto, clientListTrafegar: groups[1] };
  const document = {
    body: { classList: { contains(){ return false; } } },
    getElementById(id){ return els[id] || null; },
    querySelectorAll(sel){ return sel === '.nav-group' ? groups : []; },
    createElement(){
      const row = { style: { display: '' }, dataset: {}, className: '', innerHTML: '' };
      row.classList = { contains(c){ return String(row.className).split(/\s+/).includes(c); } };
      return row;
    },
  };
  const ctx = { document, rawAccountsById: {}, console };
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  ctx.renderSidebarAndConnections([
    { id: 'abmix', name: 'Abmix', status: 'ativo', agency: 'instinto', meta: 'on', google: 'on', ig: 'on' },
    { id: 'instinto', name: 'Instinto Digital', status: 'ativo', internal: true, agency: 'instinto', meta: 'on', google: 'off', ig: 'off' },
    { id: 'arvis', name: 'Arvis', status: 'pausado', agency: 'instinto', meta: 'on', google: 'off', ig: 'on' },
  ]);
  const joined = instinto.children.map((row) => row.innerHTML).join('\n');
  assert.match(joined, /Abmix/);
  assert.match(joined, /Arvis/);
  assert.match(joined, /Instinto Digital/);
  assert.match(joined, /Interno/);
  assert.equal(groups[0].count.textContent, '2');
  const internalRow = instinto.children.find((row) => String(row.innerHTML).includes('Instinto Digital'));
  assert.equal(internalRow.classList.contains('client-internal'), true);
});

test('a tela Clientes continua com a aba Desativados e o botão Reativar', () => {
  assert.match(html, /data-status-filter="desativados"/);
  assert.match(html, /match: s => isInactiveClient\(\{ status: s \}\)/);
  assert.match(html, /reactivateClient\(/);
  assert.match(html, /<option value="inativo">Inativo<\/option>/);
});

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}
function request(port, method, urlPath, { token, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request({
      hostname: '127.0.0.1', port, method, path: urlPath,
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
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test('a API devolve inativo para o painel e grava o sinônimo como inativo', async () => {
  const stored = { id: 's-ntese-moema', name: 'Síntese Moema', status: 'Desativado', agency: 'instinto' };
  const orig = { getAll: accountsStore.getAll, update: accountsStore.update };
  accountsStore.getAll = async () => [stored];
  accountsStore.update = async (id, changes) => ({ ...stored, ...changes, id });
  const app = express();
  app.use(express.json());
  app.use('/api/accounts', requireAdminAuth, accountsRoutes);
  const server = await listen(app);
  const port = server.address().port;
  const admin = createSessionToken('jc');
  try {
    const hidden = await request(port, 'GET', '/api/accounts', { token: admin });
    assert.equal(hidden.status, 200);
    assert.deepEqual(hidden.json, []);

    const list = await request(port, 'GET', '/api/accounts?incluirInativos=1', { token: admin });
    assert.equal(list.status, 200);
    assert.equal(list.json[0].status, 'inativo');
    assert.equal(list.json[0].name, 'Síntese Moema');
    assert.equal(stored.status, 'Desativado');

    const patched = await request(port, 'PATCH', '/api/accounts/s-ntese-moema', { token: admin, body: { status: 'desativada' } });
    assert.equal(patched.status, 200);
    assert.equal(patched.json.status, 'inativo');

    const bad = await request(port, 'PATCH', '/api/accounts/s-ntese-moema', { token: admin, body: { status: 'suspenso' } });
    assert.equal(bad.status, 400);

    const marked = await request(port, 'PATCH', '/api/accounts/s-ntese-moema', { token: admin, body: { internal: true } });
    assert.equal(marked.status, 200);
    assert.equal(marked.json.internal, true);
    assert.equal(marked.json.status, 'inativo');

    const unmarked = await request(port, 'PATCH', '/api/accounts/s-ntese-moema', { token: admin, body: { internal: false } });
    assert.equal(unmarked.status, 200);
    assert.equal(unmarked.json.internal, false);

    const nonsense = await request(port, 'PATCH', '/api/accounts/s-ntese-moema', { token: admin, body: { internal: 'talvez' } });
    assert.equal(nonsense.status, 400);
  } finally {
    server.close();
    accountsStore.getAll = orig.getAll;
    accountsStore.update = orig.update;
  }
});
