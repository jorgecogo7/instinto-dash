// node --test test/deactivateAbmix.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { isAbmixAccount, needsDeactivation, deactivateAbmix } = require('../src/lib/deactivateAbmix');
const historyStore = require('../src/data/clientHistoryStore');

test('reconhece a Abmix pelo nome ou pelo slug, sem pegar nome parecido', () => {
  assert.equal(isAbmixAccount({ id: 'abmix', name: 'Abmix' }), true);
  assert.equal(isAbmixAccount({ id: 'x', name: ' ABMIX ' }), true);
  assert.equal(isAbmixAccount({ id: 'Abmix', name: 'Outro' }), true);
  assert.equal(isAbmixAccount({ id: 'x', name: 'Abmix.' }), true);
  assert.equal(isAbmixAccount({ id: 'abmix-seguros', name: 'Abmix Seguros' }), false);
  assert.equal(isAbmixAccount({ id: 'arvis', name: 'Arvis' }), false);
  assert.equal(isAbmixAccount(null), false);
  assert.equal(needsDeactivation({ id: 'abmix', name: 'Abmix', status: 'ativo' }), true);
  assert.equal(needsDeactivation({ id: 'abmix', name: 'Abmix', status: 'inativo' }), false);
  assert.equal(needsDeactivation({ id: 'arvis', name: 'Arvis', status: 'ativo' }), false);
});

test('a subida grava só status inativo na Abmix e a segunda vez não regrava', async () => {
  const rows = [
    { id: 'abmix', name: 'Abmix', status: 'ativo', meta: { adAccountId: 'act_1' }, contractValue: 1000 },
    { id: 'abmix-seguros', name: 'Abmix Seguros', status: 'ativo' },
    { id: 'arvis', name: 'Arvis', status: 'pausado' },
    { id: 'instinto-digital', name: 'Instinto Digital', status: 'ativo', internal: true },
  ];
  historyStore.useMemory();
  const updates = [];
  const store = {
    async getAll() { return rows.map((r) => ({ ...r })); },
    async update(id, changes) {
      updates.push({ id, changes });
      const row = rows.find((r) => r.id === id);
      Object.assign(row, changes);
      return { ...row };
    },
  };

  const first = await deactivateAbmix(store);
  assert.deepEqual(first.changed, ['abmix']);
  const logged = historyStore.memoryRows();
  assert.equal(logged.length, 1);
  assert.equal(logged[0].clientId, 'abmix');
  assert.equal(logged[0].author, 'Sistema');
  assert.match(logged[0].description, /inativo/);
  assert.deepEqual(updates, [{ id: 'abmix', changes: { status: 'inativo' } }]);
  assert.equal(rows.find((r) => r.id === 'abmix').status, 'inativo');
  assert.equal(rows.find((r) => r.id === 'abmix').meta.adAccountId, 'act_1');
  assert.equal(rows.find((r) => r.id === 'abmix').contractValue, 1000);
  assert.equal(rows.find((r) => r.id === 'abmix-seguros').status, 'ativo');
  assert.equal(rows.find((r) => r.id === 'arvis').status, 'pausado');
  assert.equal(rows.find((r) => r.id === 'instinto-digital').status, 'ativo');
  assert.equal(rows.find((r) => r.id === 'instinto-digital').internal, true);

  const second = await deactivateAbmix(store);
  assert.deepEqual(second.changed, []);
  assert.equal(second.found, true);
  assert.equal(updates.length, 1);
  assert.equal(historyStore.memoryRows().length, 1);
  historyStore.resetMemory();
});

test('a API sobe chamando a marcação da Abmix e publica a versão no ar', () => {
  const server = fs.readFileSync(path.join(__dirname, '../src/server.js'), 'utf8');
  assert.match(server, /deactivateAbmix\(accountsStore\)/);
  assert.match(server, /2026-12-11-whatsapp-token-cliente/);
});
