const db = require('./db');

// Registros de NPS (nota 0 a 10 que o cliente deu para a agência). Só a agência usa.
const parse = (v) => (typeof v === 'string' ? JSON.parse(v) : v);

async function listAll() {
  await db.ensureNpsTable();
  const [rows] = await db.getPool().query('SELECT data FROM cs_nps ORDER BY answered_at DESC, id DESC LIMIT 2000');
  return rows.map((r) => parse(r.data));
}

async function save(rec) {
  await db.ensureNpsTable();
  await db.getPool().query(
    'INSERT INTO cs_nps (id, client_id, answered_at, data) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE answered_at = VALUES(answered_at), data = VALUES(data)',
    [rec.id, rec.clientId, rec.date, JSON.stringify(rec)],
  );
  return rec;
}

async function remove(clientId, id) {
  await db.ensureNpsTable();
  const [r] = await db.getPool().query('DELETE FROM cs_nps WHERE client_id = ? AND id = ?', [clientId, id]);
  return r.affectedRows > 0;
}

module.exports = { listAll, save, remove };
