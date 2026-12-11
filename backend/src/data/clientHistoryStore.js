const db = require('./db');
const config = require('../config');

/**
 * Histórico de mudanças da conta do cliente (Meta, Google, Tag Manager,
 * status e o que os agentes registram). Tabela própria: não vive dentro
 * do JSON da ficha, então um salvamento da conta não apaga o histórico.
 * Só a agência e o endpoint dos agentes leem. O link do cliente não.
 */
let memory = null;

function useMemory() {
  memory = [];
  return memory;
}

function resetMemory() {
  memory = null;
}

function memoryRows() {
  return memory ? memory.map((row) => ({ ...row })) : [];
}

function noDb() {
  const err = new Error('Banco de dados não configurado.');
  err.code = 'no_db';
  return err;
}

async function add(clientId, entry) {
  const row = { ...entry, clientId: String(clientId) };
  if (memory) {
    memory.push(row);
    return { ...row };
  }
  if (!config.db.host) throw noDb();
  await db.ensureClientHistoryTable();
  await db.getPool().query(
    'INSERT INTO client_history (id, client_id, created_at, data) VALUES (?, ?, ?, ?)',
    [row.id, row.clientId, new Date(row.at), JSON.stringify(row)],
  );
  return { ...row };
}

async function list(clientId, limit = 500) {
  const cap = Math.min(Math.max(Number(limit) || 500, 1), 500);
  const id = String(clientId);
  if (memory) {
    return memory
      .filter((row) => row.clientId === id)
      .sort((a, b) => String(b.at).localeCompare(String(a.at)))
      .slice(0, cap)
      .map((row) => ({ ...row }));
  }
  if (!config.db.host) throw noDb();
  await db.ensureClientHistoryTable();
  const [rows] = await db.getPool().query(
    'SELECT data FROM client_history WHERE client_id = ? ORDER BY created_at DESC LIMIT ?',
    [id, cap],
  );
  return rows.map((r) => (typeof r.data === 'string' ? JSON.parse(r.data) : r.data));
}

module.exports = { add, list, useMemory, resetMemory, memoryRows };
