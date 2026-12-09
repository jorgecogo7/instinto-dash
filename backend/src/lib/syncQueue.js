/**
 * Sincroniza os dados de todas as contas em sequência (não em paralelo).
 *
 * Com 17+ contas de clientes, disparar tudo ao mesmo tempo é a forma
 * mais rápida de tomar rate limit tanto do Meta quanto do Google. Esta
 * fila processa uma conta por vez, com uma pequena pausa entre elas,
 * e guarda o resultado no cache — assim o dashboard sempre lê dados já
 * prontos, em vez de esperar a chamada à API na hora de abrir a tela.
 */

const accountsStore = require('../data/accountsStore');
const metaService = require('../services/metaService');
const googleService = require('../services/googleService');
const kpiPreference = require('./kpiPreference');
const clientStatus = require('./clientStatus');

const DELAY_MS = 400;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function syncAllAccounts() {
  const results = [];

  for (const account of await accountsStore.getAll()) {
    if (!clientStatus.isOperationalClient(account)) continue;
    const entry = { accountId: account.id, meta: null, google: null, errors: [] };

    // Contas com "Ativar sync" (a cada 3h) são tratadas por lib/metaSync.js.
    if (account.meta.status === 'connected' && !(account.meta.sync && account.meta.sync.enabled)) {
      try {
        entry.meta = await metaService.getCampaignsWithAds(account.meta.adAccountId, undefined, null, kpiPreference.reportOptions(account));
      } catch (err) {
        entry.errors.push(`meta: ${err.message}`);
      }
      await sleep(DELAY_MS);
    }

    if (account.google.status === 'connected') {
      try {
        entry.google = await googleService.getAccountReport(account.google.customerId, kpiPreference.reportOptions(account));
      } catch (err) {
        entry.errors.push(`google: ${err.message}`);
      }
      await sleep(DELAY_MS);
    }

    results.push(entry);
  }

  return results;
}

module.exports = { syncAllAccounts };
