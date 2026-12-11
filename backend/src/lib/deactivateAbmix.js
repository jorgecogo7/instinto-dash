/**
 * Na subida da API, marca só a Abmix como inativa.
 * Idempotente: se o status já é `inativo`, não grava de novo.
 * Não apaga ficha, campanha, CRM nem outro cliente.
 */
function foldLabel(value) {
  return String(value == null ? '' : value)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
}

function isAbmixAccount(account) {
  if (!account || typeof account !== 'object') return false;
  return foldLabel(account.name) === 'abmix' || foldLabel(account.id) === 'abmix';
}

async function deactivateAbmix(store) {
  const clientHistory = require('./clientHistory');
  const accounts = await store.getAll();
  const changed = [];
  for (const account of accounts) {
    if (!isAbmixAccount(account)) continue;
    if (account.status === 'inativo') continue;
    const before = account.status;
    const saved = await store.update(account.id, { status: 'inativo' });
    if (!saved) continue;
    changed.push(account.id);
    await clientHistory.systemChange(account.id, {
      platform: 'outro',
      type: 'configuracao',
      description: `Status do cliente alterado de ${before || 'sem status'} para inativo.`,
    });
  }
  return { changed, found: accounts.some(isAbmixAccount) };
}

// Só para o teste saber que o sinônimo também entra na condição de "já inativo"
// depois da gravação canônica. Quem está ativo ou com outro texto é reescrito.
function needsDeactivation(account) {
  return isAbmixAccount(account) && account.status !== 'inativo';
}

module.exports = { foldLabel, isAbmixAccount, needsDeactivation, deactivateAbmix };
