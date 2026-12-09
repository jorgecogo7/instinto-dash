const express = require('express');
const wa = require('../services/whatsappService');
const crm = require('../services/crmService');

/**
 * Webhook da WhatsApp Cloud API (configurado no app da Meta):
 *   URL de retorno:  https://<api>/api/whatsapp/webhook
 *   Token de verificação: o mesmo valor de WHATSAPP_VERIFY_TOKEN
 *   Campos: messages, smb_message_echoes, history, smb_app_state_sync, account_update
 * Sem login (quem chama é a Meta). O POST só é aceito com a assinatura
 * X-Hub-Signature-256 válida (WHATSAPP_APP_SECRET / META_APP_SECRET).
 * A resposta 200 sai na hora; o corpo (histórico grande) é processado depois,
 * para a Meta não reenviar o mesmo pacote.
 */
const router = express.Router();

router.get('/webhook', (req, res) => {
  const challenge = wa.verifyChallenge(req.query || {});
  if (challenge === null) return res.sendStatus(403);
  res.status(200).type('text/plain').send(challenge);
});

router.post('/webhook', (req, res) => {
  if (!wa.signatureOk(req.rawBody, req.headers['x-hub-signature-256'])) return res.sendStatus(401);
  const body = req.body;
  res.sendStatus(200);
  setImmediate(() => {
    wa.handleWebhook(body).then((r) => {
      const n = (r.messages || 0) + (r.statuses || 0) + (r.echoes || 0) + (r.history || 0) + (r.contacts || 0) + (r.disconnected || 0);
      if (n) console.log(`WhatsApp: ${r.messages || 0} mensagem(ns), ${r.statuses || 0} status, ${r.echoes || 0} eco(s), ${r.history || 0} do histórico, ${r.contacts || 0} contato(s), ${r.disconnected || 0} desconexão(ões).`);
    }).catch((err) => console.error('WhatsApp webhook falhou:', err));
  });
});

function publicEsConfig(req, res) {
  res.json(wa.embeddedSignupPublic());
}

async function completeEs(req, res) {
  try {
    const out = await wa.completeEmbeddedSignup(req.body || {});
    res.json(out);
  } catch (err) {
    if (err instanceof crm.CrmError) return res.status(err.status).json({ error: err.message });
    console.error('WhatsApp coexistência falhou:', err && err.message);
    res.status(500).json({ error: 'Não foi possível conectar o WhatsApp agora.' });
  }
}

module.exports = router;
module.exports.publicEsConfig = publicEsConfig;
module.exports.completeEs = completeEs;
