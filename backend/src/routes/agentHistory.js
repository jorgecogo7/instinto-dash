/**
 * Histórico do cliente para agentes externos (assistente e gestores).
 * Não usa o login do Jorge. O token é a variável SID_AGENT_LOG_TOKEN.
 *
 *   GET  /api/agentes/clientes/:slug/historico
 *   POST /api/agentes/clientes/:slug/historico
 *        { author, platform, type, description }
 *
 * O slug é o id do cliente (o mesmo da URL do painel). A hora é a do
 * servidor, em America/Sao_Paulo na leitura. Nada daqui vai para o
 * link de compartilhamento.
 */
const express = require('express');
const accountsStore = require('../data/accountsStore');
const clientHistory = require('../lib/clientHistory');
const { requireAgentLogToken } = require('../middleware/agentLogAuth');

const router = express.Router();
router.use(requireAgentLogToken);

function cleanSlug(value) {
  const slug = String(value || '').trim().slice(0, 191);
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,190}$/.test(slug)) return null;
  return slug;
}

async function findClient(raw) {
  const slug = cleanSlug(raw);
  if (!slug) return { status: 400, error: 'Slug do cliente inválido.' };
  let account = await accountsStore.getById(slug);
  if (!account && slug !== slug.toLowerCase()) account = await accountsStore.getById(slug.toLowerCase());
  if (!account) return { status: 404, error: 'Cliente não encontrado.' };
  return { account };
}

router.get('/clientes/:slug/historico', async (req, res) => {
  try {
    const found = await findClient(req.params.slug);
    if (!found.account) return res.status(found.status).json({ error: found.error });
    const entries = await clientHistory.listMerged(found.account, req.query.limit);
    res.json({
      clientId: found.account.id,
      name: found.account.name,
      entries: entries.map(clientHistory.present),
    });
  } catch (err) {
    if (err.status === 400) return res.status(400).json({ error: err.message });
    console.error('Histórico dos agentes:', err.message);
    res.status(503).json({ error: 'Não foi possível ler o histórico agora.' });
  }
});

router.post('/clientes/:slug/historico', async (req, res) => {
  try {
    const found = await findClient(req.params.slug);
    if (!found.account) return res.status(found.status).json({ error: found.error });
    const body = req.body || {};
    const entry = await clientHistory.record(found.account.id, {
      author: body.author,
      platform: body.platform,
      type: body.type,
      description: body.description,
    });
    res.status(201).json(clientHistory.present(entry));
  } catch (err) {
    if (err.status === 400) return res.status(400).json({ error: err.message });
    console.error('Histórico dos agentes:', err.message);
    res.status(503).json({ error: 'Não foi possível gravar o histórico agora.' });
  }
});

// Diagnóstico do WhatsApp do servidor: o token tem acesso a este WABA e número?
// Só sim/não, tipo, validade e códigos da Meta. Nunca devolve o token.
//   GET /api/agentes/whatsapp/diagnostico?waba=<id>&phone=<phone_number_id>[&client=<slug>]
// Com client, usa o token daquele cliente (próprio ou o do servidor).
router.get('/whatsapp/diagnostico', async (req, res) => {
  try {
    let deps = {};
    let client = null;
    if (req.query.client) {
      const found = await findClient(req.query.client);
      if (!found.account) return res.status(found.status).json({ error: found.error });
      client = found.account.id;
      const crm = require('../services/crmService');
      const wa = (await crm.getSettings(client)).whatsapp || null;
      const waToken = require('../lib/waToken');
      deps = { token: waToken.tokenFor(wa) };
      if (!req.query.waba && wa && wa.wabaId) req.query.waba = wa.wabaId;
      if (!req.query.phone && wa && wa.phoneNumberId) req.query.phone = wa.phoneNumberId;
      deps.tokenSource = waToken.sourceOf(wa);
    }
    const out = await require('../services/waDiagnostics').diagnose({ wabaId: req.query.waba, phoneNumberId: req.query.phone }, deps);
    if (client) { out.client = client; out.tokenSource = deps.tokenSource; }
    res.json(out);
  } catch (err) {
    console.error('Diagnóstico do WhatsApp:', err.message);
    res.status(503).json({ error: 'Não foi possível rodar o diagnóstico agora.' });
  }
});

module.exports = router;
