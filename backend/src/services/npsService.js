/**
 * NPS simples dos clientes da agência (Customer Success).
 * A agência registra a nota (0 a 10) que o cliente deu, com comentário e data.
 * Nada aqui envia mensagem para cliente: só guarda o que a agência anotou.
 */
const crypto = require('crypto');
const npsStore = require('../data/npsStore');

class NpsError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

const str = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
const todaySP = () => new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);

// 9-10 promotor, 7-8 neutro, 0-6 detrator.
const kindOf = (score) => (score >= 9 ? 'promotor' : score >= 7 ? 'neutro' : 'detrator');

// NPS = % promotores - % detratores (de -100 a 100). Usa a última nota de cada cliente.
function npsOf(latest) {
  if (!latest.length) return null;
  const p = latest.filter((r) => r.score >= 9).length, d = latest.filter((r) => r.score <= 6).length;
  return Math.round(((p - d) / latest.length) * 100);
}

function clean(input) {
  const b = input || {};
  const score = Number(b.score);
  if (!Number.isInteger(score) || score < 0 || score > 10) throw new NpsError(400, 'A nota precisa ser um número inteiro de 0 a 10.');
  const date = str(b.date, 10) || todaySP();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T12:00:00Z`))) throw new NpsError(400, 'Data inválida.');
  if (date > todaySP()) throw new NpsError(400, 'A data não pode ser no futuro.');
  return { score, date, comment: str(b.comment, 1000) || null, by: str(b.by, 80) || null };
}

async function add(clientId, input) {
  const f = clean(input);
  const rec = { id: 'nps_' + crypto.randomBytes(8).toString('hex'), clientId, ...f, kind: kindOf(f.score), createdAt: new Date().toISOString() };
  return npsStore.save(rec);
}

async function remove(clientId, id) {
  const ok = await npsStore.remove(clientId, id);
  if (!ok) throw new NpsError(404, 'Registro de NPS não encontrado.');
}

// Resumo: histórico por cliente (mais recente primeiro) e o NPS da carteira.
async function overview(clientIds) {
  const allowed = new Set(clientIds);
  const all = (await npsStore.listAll()).filter((r) => allowed.has(r.clientId));
  const byClient = {};
  all.forEach((r) => { (byClient[r.clientId] = byClient[r.clientId] || []).push(r); });
  Object.values(byClient).forEach((list) => list.sort((a, b) => String(b.date).localeCompare(String(a.date)) || String(b.createdAt).localeCompare(String(a.createdAt))));
  const latest = Object.values(byClient).map((l) => l[0]);
  return {
    nps: npsOf(latest),
    answered: latest.length,
    promoters: latest.filter((r) => r.score >= 9).length,
    passives: latest.filter((r) => r.score >= 7 && r.score <= 8).length,
    detractors: latest.filter((r) => r.score <= 6).length,
    clients: byClient,
  };
}

module.exports = { add, remove, overview, npsOf, kindOf, NpsError };
