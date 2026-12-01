const test = require('node:test');
const assert = require('node:assert');
const crmStore = require('../src/data/crmStore');
const accountsStore = require('../src/data/accountsStore');
const crm = require('../src/services/crmService');

// Banco em memória só para o teste.
function memory() {
  const db = { deals: new Map(), contacts: new Map(), settings: null, pipeline: null };
  Object.assign(crmStore, {
    getPipeline: async () => db.pipeline,
    savePipeline: async (c, p) => { db.pipeline = p; return p; },
    listDeals: async () => [...db.deals.values()].map((d) => JSON.parse(JSON.stringify(d))),
    getDeal: async (c, id) => (db.deals.has(id) ? JSON.parse(JSON.stringify(db.deals.get(id))) : null),
    addDeal: async (c, d) => { db.deals.set(d.id, JSON.parse(JSON.stringify(d))); },
    saveDeal: async (c, d) => { db.deals.set(d.id, JSON.parse(JSON.stringify(d))); },
    getSettings: async () => db.settings,
    saveSettings: async (c, s) => { db.settings = s; },
    listContacts: async () => [...db.contacts.values()],
    findContactByPhone: async () => null,
    addContact: async (c, x) => { db.contacts.set(x.id, x); },
    saveContact: async (c, x) => { db.contacts.set(x.id, x); },
    getContact: async (c, id) => db.contacts.get(id) || null,
    listConversations: async () => [],
  });
  accountsStore.getById = async () => null;
  return db;
}
const actor = { role: 'admin', name: 'Instinto Digital' };

test('motivo de perda: só aceita a lista e some ao voltar para etapa aberta', async () => {
  memory();
  const d = await crm.createDeal('c1', { name: 'Ana', value: '1.500' }, actor);
  await assert.rejects(crm.updateDeal('c1', d.id, { lostReason: 'qualquer' }, actor), /Motivo de perda inválido/);
  let u = await crm.updateDeal('c1', d.id, { stageId: 'perdido', lostReason: 'preco', lostReasonDetail: 'achou caro' }, actor);
  assert.strictEqual(u.lostReason, 'preco');
  assert.match(u.history.at(-1).text, /motivo: Preço \(achou caro\)/);
  u = await crm.updateDeal('c1', d.id, { stageId: 'em_contato' }, actor);
  assert.strictEqual(u.lostReason, null);
});

test('venda: ao ganhar, guarda data de hoje e valor vendido = valor do negócio', async () => {
  memory();
  const d = await crm.createDeal('c1', { name: 'Bia', value: '2000' }, actor);
  const u = await crm.updateDeal('c1', d.id, { stageId: 'ganho' }, actor);
  assert.strictEqual(u.saleValue, 2000);
  assert.match(u.saleDate, /^\d{4}-\d{2}-\d{2}$/);
  const v = await crm.updateDeal('c1', d.id, { saleValue: '1.800,50', saleDate: '2026-11-30' }, actor);
  assert.strictEqual(v.saleValue, 1800.5);
  assert.strictEqual(v.saleDate, '2026-11-30');
  await assert.rejects(crm.updateDeal('c1', d.id, { saleDate: '30/11/2026' }, actor), /Data da venda inválida/);
});

test('campos novos: produto, cidade, bairro e consentimento', async () => {
  memory();
  const d = await crm.createDeal('c1', { name: 'Caio', productInterest: 'Implante', city: 'São Paulo', neighborhood: 'Moema', consent: true }, actor);
  assert.strictEqual(d.productInterest, 'Implante');
  assert.strictEqual(d.neighborhood, 'Moema');
  assert.strictEqual(d.consent.given, true);
  assert.ok(d.consent.at);
});

test('tarefas: criar, próxima ação, concluir e resumo de vencidas', async () => {
  memory();
  const d = await crm.createDeal('c1', { name: 'Davi' }, actor);
  const past = new Date(Date.now() - 2 * 864e5).toISOString();
  const future = new Date(Date.now() + 3 * 864e5).toISOString();
  let u = await crm.addTask('c1', d.id, { text: 'Ligar de novo', dueAt: future }, actor);
  u = await crm.addTask('c1', d.id, { text: 'Mandar proposta', dueAt: past }, actor);
  assert.strictEqual(u.nextTask.text, 'Mandar proposta');
  const s = crm.summaryOf(await crmStore.listDeals('c1'));
  assert.strictEqual(s.overdueTasks, 1);
  const t = u.tasks.find((x) => x.text === 'Mandar proposta');
  u = await crm.updateTask('c1', d.id, t.id, { done: true }, actor);
  assert.strictEqual(u.nextTask.text, 'Ligar de novo');
  assert.match(u.history.at(-1).text, /Concluiu a tarefa/);
  await assert.rejects(crm.addTask('c1', d.id, { text: '' }, actor), /Escreva/);
  u = await crm.removeTask('c1', d.id, t.id);
  assert.strictEqual(u.tasks.length, 1);
});

test('lead novo: formulário entra como novo, abrir marca como visto', async () => {
  memory();
  const deal = await crm.addFromForm('c1', { form: { id: 'f1', slug: 'f', name: 'Form', privacyUrl: 'https://x.com/p' }, contact: { name: 'Eva', phone: '11999990000', city: 'Santos' }, readable: [], meta: {} });
  assert.strictEqual(deal.unseen, true);
  assert.strictEqual(deal.city, 'Santos');
  assert.strictEqual(deal.consent.given, true);
  let board = await crm.getBoard('c1');
  assert.strictEqual(board.newCount, 1);
  await crm.markSeen('c1', deal.id);
  board = await crm.getBoard('c1');
  assert.strictEqual(board.newCount, 0);
  await crm.addFromForm('c1', { form: { id: 'f1', slug: 'f', name: 'Form' }, contact: { name: 'Fred' }, readable: [], meta: {} });
  const r = await crm.markAllSeen('c1');
  assert.strictEqual(r.marked, 1);
});

test('relatório: receita usa o valor vendido e lista motivos de perda', async () => {
  memory();
  const a = await crm.createDeal('c1', { name: 'G', value: '1000' }, actor);
  await crm.updateDeal('c1', a.id, { stageId: 'ganho', saleValue: '900' }, actor);
  const b = await crm.createDeal('c1', { name: 'H' }, actor);
  await crm.updateDeal('c1', b.id, { stageId: 'perdido', lostReason: 'sem_retorno' }, actor);
  const from = new Date(Date.now() - 864e5).toISOString().slice(0, 10);
  const to = new Date(Date.now() + 2 * 864e5).toISOString().slice(0, 10);
  const r = await crm.report('c1', { from, to });
  assert.strictEqual(r.current.revenue, 900);
  assert.deepStrictEqual(r.lostReasons.map((x) => [x.label, x.count]), [['Não respondeu', 1]]);
});
