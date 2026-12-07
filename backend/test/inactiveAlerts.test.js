// node --test test/inactiveAlerts.test.js
const test = require('node:test');
const assert = require('node:assert/strict');

const accountsStore = require('../src/data/accountsStore');
const healthStore = require('../src/data/healthStore');
const health = require('../src/services/healthService');
const metaService = require('../src/services/metaService');
const googleService = require('../src/services/googleService');

const ACCOUNTS = [
  { id: 'abmix', name: 'Abmix', status: 'inativo', meta: { status: 'connected', adAccountId: 'act_1' }, google: {} },
  { id: 'arvis', name: 'Arvis', status: 'ativo', meta: { status: 'connected', adAccountId: 'act_2' }, google: {} },
  { id: 'antigo', name: 'Cliente Antigo', status: 'Desativado', meta: { status: 'connected', adAccountId: 'act_3' }, google: {} },
  { id: 'pausado', name: 'Pausado Conectado', status: 'pausado', meta: { status: 'connected', adAccountId: 'act_4' }, google: {} },
];

const SAVED = [
  { clientId: 'abmix', name: 'Abmix', checkedAt: '2026-12-01T12:00:00.000Z', alerts: [{ id: 'meta:balance', severity: 'critical', title: 'Saldo zerado' }], snoozed: {}, errors: [] },
  { clientId: 'arvis', name: 'Arvis', checkedAt: '2026-12-01T12:00:00.000Z', alerts: [{ id: 'meta:ctr', severity: 'warning', title: 'CTR caiu' }], snoozed: {}, errors: [] },
  { clientId: 'antigo', name: 'Cliente Antigo', checkedAt: '2026-12-01T12:00:00.000Z', alerts: [{ id: 'meta:status', severity: 'critical', title: 'Conta parada' }], snoozed: {}, errors: [] },
  { clientId: 'pausado', name: 'Pausado Conectado', checkedAt: '2026-12-01T12:00:00.000Z', alerts: [], snoozed: {}, errors: [] },
];

test('alertas abertos de cliente inativo somem da lista e o histórico não é apagado', async () => {
  const orig = {
    getAll: accountsStore.getAll,
    healthAll: healthStore.getAll,
    remove: healthStore.remove,
    save: healthStore.save,
    meta: metaService.hasRealCredentials,
    google: googleService.hasRealCredentials,
  };
  const removed = [];
  const envKeys = ['ALERT_EMAIL', 'SMTP_HOST', 'SMTP_USER', 'SMTP_PASS'];
  const envBackup = {};
  envKeys.forEach((k) => { envBackup[k] = process.env[k]; delete process.env[k]; });
  accountsStore.getAll = async () => ACCOUNTS;
  healthStore.getAll = async () => SAVED.map((r) => ({ ...r, alerts: r.alerts.map((a) => ({ ...a })) }));
  healthStore.remove = async (id) => { removed.push(id); };
  healthStore.save = async (rec) => rec;
  metaService.hasRealCredentials = () => false;
  googleService.hasRealCredentials = () => false;
  try {
    const listed = await health.list();
    assert.deepEqual(listed.map((r) => r.clientId).sort(), ['arvis', 'pausado']);

    const ran = await health.runAll();
    assert.deepEqual(ran.map((r) => r.clientId).sort(), ['arvis', 'pausado']);
    assert.equal(removed.length, 0);

    const one = await health.runAll({ clientId: 'abmix' });
    assert.deepEqual(one, []);
    assert.equal(removed.length, 0);

    const still = await health.list();
    assert.ok(still.every((r) => r.clientId !== 'abmix' && r.clientId !== 'antigo'));
  } finally {
    accountsStore.getAll = orig.getAll;
    healthStore.getAll = orig.healthAll;
    healthStore.remove = orig.remove;
    healthStore.save = orig.save;
    metaService.hasRealCredentials = orig.meta;
    googleService.hasRealCredentials = orig.google;
    envKeys.forEach((k) => { if (envBackup[k] === undefined) delete process.env[k]; else process.env[k] = envBackup[k]; });
  }
});

test('o texto do gancho de WhatsApp não é montado para quem está inativo', () => {
  const text = health.whatsappAlertText([
    { client: 'Arvis', title: 'CTR caiu' },
  ]);
  assert.match(text, /Arvis/);
  assert.doesNotMatch(text, /Abmix/);
});
