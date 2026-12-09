const express = require('express');
const nps = require('../services/npsService');
const accountsStore = require('../data/accountsStore');
const clientStatus = require('../lib/clientStatus');

// Customer Success (só a agência): NPS dos clientes.
const router = express.Router();

const fail = (res, err, fallback) => {
  if (err instanceof nps.NpsError) return res.status(err.status).json({ error: err.message });
  console.error(err);
  return res.status(500).json({ error: fallback });
};

router.get('/nps', async (req, res) => {
  try {
    const accounts = (await accountsStore.getAll()).filter((a) => clientStatus.isOperationalClient(a));
    res.json(await nps.overview(accounts.map((a) => a.id)));
  } catch (err) { fail(res, err, 'Não foi possível carregar o NPS agora.'); }
});

router.post('/:clientId/nps', async (req, res) => {
  try {
    const account = await accountsStore.getById(req.params.clientId);
    if (!account) return res.status(404).json({ error: 'Cliente não encontrado.' });
    res.status(201).json(await nps.add(account.id, req.body));
  } catch (err) { fail(res, err, 'Não foi possível salvar o NPS agora.'); }
});

router.delete('/:clientId/nps/:id', async (req, res) => {
  try {
    await nps.remove(req.params.clientId, req.params.id);
    res.status(204).end();
  } catch (err) { fail(res, err, 'Não foi possível excluir o NPS agora.'); }
});

module.exports = router;
