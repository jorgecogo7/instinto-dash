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

module.exports = router;
