// node --test test/internalClient.test.js
const test = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const path = require('node:path');

const clientStatus = require('../src/lib/clientStatus');
const accountsStore = require('../src/data/accountsStore');
const syncQueue = require('../src/lib/syncQueue');

test('cliente interno fica fora dos números, como o inativo, e o pausado continua', () => {
  const rows = [
    { id: 'a', status: 'ativo' },
    { id: 'b', status: 'inativo' },
    { id: 'c', status: 'ativo', internal: true },
    { id: 'd', status: 'pausado' },
    { id: 'e', status: 'ativo', internal: 'true' },
  ];
  assert.deepEqual(rows.filter(clientStatus.isOperationalClient).map((a) => a.id), ['a', 'd']);
  assert.equal(clientStatus.isInternalClient({ internal: false }), false);
  assert.equal(clientStatus.isInternalClient(null), false);
  assert.equal(clientStatus.isOperationalClient(null), false);
});

test('a rodada de sincronização pula cliente interno e inativo', async () => {
  const idle = { status: 'not_connected' };
  const orig = accountsStore.getAll;
  accountsStore.getAll = async () => [
    { id: 'loja', status: 'ativo', meta: idle, google: idle },
    { id: 'agencia', status: 'ativo', internal: true, meta: { status: 'connected' }, google: { status: 'connected' } },
    { id: 'saiu', status: 'inativo', meta: { status: 'connected' }, google: { status: 'connected' } },
  ];
  try {
    const results = await syncQueue.syncAllAccounts();
    assert.deepEqual(results.map((r) => r.accountId), ['loja']);
  } finally {
    accountsStore.getAll = orig;
  }
});

test('META_API_VERSION vazio usa v23.0', () => {
  const backend = path.join(__dirname, '..');
  const env = { ...process.env, META_API_VERSION: '', WHATSAPP_API_VERSION: '', WHATSAPP_ES_CONFIG_ID: '' };
  const out = execFileSync(process.execPath, ['-e', `
    const cfg = require('./src/config');
    if (cfg.meta.apiVersion !== 'v23.0') process.exit(2);
    if (cfg.whatsapp.apiVersion !== 'v23.0') process.exit(3);
    if (cfg.whatsapp.esConfigId !== '') process.exit(4);
  `], { cwd: backend, env, encoding: 'utf8' });
  assert.equal(out, '');
});
