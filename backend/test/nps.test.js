const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

// Store em memória no lugar do MySQL.
const mem = [];
require.cache[path.resolve(__dirname, '../src/data/npsStore.js')] = { exports: {
  listAll: async () => [...mem],
  save: async (r) => { mem.push(r); return r; },
  remove: async (cid, id) => { const i = mem.findIndex((r) => r.clientId === cid && r.id === id); if (i < 0) return false; mem.splice(i, 1); return true; },
} };
const nps = require('../src/services/npsService');

test('NPS: valida a nota', async () => {
  await assert.rejects(nps.add('a', { score: 11 }), /0 a 10/);
  await assert.rejects(nps.add('a', { score: 7.5 }), /0 a 10/);
  await assert.rejects(nps.add('a', { score: 8, date: '2999-01-01' }), /futuro/);
});

test('NPS: calcula pela última nota de cada cliente', async () => {
  await nps.add('a', { score: 3, date: '2026-01-10' });
  await nps.add('a', { score: 10, date: '2026-06-10' }); // a mais recente vale
  await nps.add('b', { score: 5, date: '2026-05-01' });
  await nps.add('c', { score: 8, date: '2026-05-01' });
  await nps.add('x', { score: 0, date: '2026-05-01' }); // cliente fora da lista
  const o = await nps.overview(['a', 'b', 'c']);
  assert.strictEqual(o.answered, 3);
  assert.strictEqual(o.promoters, 1);
  assert.strictEqual(o.detractors, 1);
  assert.strictEqual(o.nps, 0);
  assert.strictEqual(o.clients.a[0].score, 10);
  assert.ok(!o.clients.x);
});

test('NPS: excluir', async () => {
  const r = await nps.add('d', { score: 9, comment: 'Ótimo atendimento' });
  assert.strictEqual(r.kind, 'promotor');
  await nps.remove('d', r.id);
  await assert.rejects(nps.remove('d', r.id), /não encontrado/);
});
