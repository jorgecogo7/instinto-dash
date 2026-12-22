const express = require('express');
const crm = require('../services/crmService');
const wa = require('../services/whatsappService');
const waTemplates = require('../services/waTemplates');
const clientHistory = require('../lib/clientHistory');
const accountsStore = require('../data/accountsStore');
const attribution = require('../lib/attribution');
const { visibilityOf } = require('../lib/clientAccess');
const clientStatus = require('../lib/clientStatus');

/**
 * Rotas do CRM de um cliente. O mesmo conjunto de rotas serve dois lugares,
 * mudando só DE ONDE vem o clientId:
 *   - admin:   /api/crm/:clientId/...  (requireAdminAuth, qualquer cliente)
 *   - cliente: /api/client/crm/...     (requireClientAuth, sempre req.client.id;
 *              o cliente não tem como escolher outro id)
 * Toda função do serviço recebe esse clientId e só lê/grava dados dele.
 */
function buildRouter(resolve, { admin }) {
  const router = express.Router({ mergeParams: true });

  router.use(async (req, res, next) => {
    try {
      const ctx = await resolve(req);
      if (ctx.error) return res.status(ctx.status).json({ error: ctx.error });
      req.crmClientId = ctx.clientId;
      req.crmActor = ctx.actor;
      next();
    } catch (err) { next(err); }
  });

  const wrap = (fn) => async (req, res) => {
    try { await fn(req, res); } catch (err) {
      if (err instanceof crm.CrmError) return res.status(err.status).json({ error: err.message });
      console.error(err);
      res.status(500).json({ error: 'Não foi possível concluir agora. Tente novamente.' });
    }
  };
  const cid = (req) => req.crmClientId;
  const role = admin ? 'admin' : 'client';

  /* ---- Funil de vendas ---- */
  router.get('/', wrap(async (req, res) => {
    const board = await crm.getBoard(cid(req));
    res.json({ ...board, me: req.crmActor.name, role, whatsapp: await wa.connectionView(cid(req), role), mock: wa.isMock() });
  }));

  router.put('/pipeline', wrap(async (req, res) => {
    const b = req.body || {};
    res.json(await crm.saveStages(cid(req), b.stages, req.crmActor, b.funnelId, b.funnelName));
  }));
  router.post('/funnels', wrap(async (req, res) => res.status(201).json(await crm.createFunnel(cid(req), req.body))));
  router.delete('/funnels/:funnelId', wrap(async (req, res) => {
    await crm.deleteFunnel(cid(req), req.params.funnelId);
    res.status(204).end();
  }));

  router.post('/deals', wrap(async (req, res) => {
    res.status(201).json(await crm.createDeal(cid(req), req.body, req.crmActor));
  }));
  router.patch('/deals/:dealId', wrap(async (req, res) => {
    res.json(await crm.updateDeal(cid(req), req.params.dealId, req.body, req.crmActor));
  }));
  router.post('/deals/:dealId/comments', wrap(async (req, res) => {
    res.status(201).json(await crm.addComment(cid(req), req.params.dealId, req.body && req.body.text, req.crmActor));
  }));
  /* ---- Tarefas (follow-up) e leads novos ---- */
  router.post('/deals/:dealId/tasks', wrap(async (req, res) => res.status(201).json(await crm.addTask(cid(req), req.params.dealId, req.body, req.crmActor))));
  router.patch('/deals/:dealId/tasks/:taskId', wrap(async (req, res) => res.json(await crm.updateTask(cid(req), req.params.dealId, req.params.taskId, req.body, req.crmActor))));
  router.delete('/deals/:dealId/tasks/:taskId', wrap(async (req, res) => res.json(await crm.removeTask(cid(req), req.params.dealId, req.params.taskId))));
  router.post('/deals/:dealId/seen', wrap(async (req, res) => res.json(await crm.markSeen(cid(req), req.params.dealId))));
  router.post('/seen-all', wrap(async (req, res) => res.json(await crm.markAllSeen(cid(req)))));
  router.delete('/deals/:dealId', wrap(async (req, res) => {
    await crm.removeDeal(cid(req), req.params.dealId);
    res.status(204).end();
  }));

  /* ---- Contatos ---- */
  router.get('/contacts', wrap(async (req, res) => res.json({ contacts: await crm.listContacts(cid(req)) })));
  router.post('/contacts', wrap(async (req, res) => res.status(201).json(await crm.createContact(cid(req), req.body))));
  router.post('/contacts/import', wrap(async (req, res) => {
    res.json(await crm.importContacts(cid(req), req.body && req.body.rows));
  }));
  router.patch('/contacts/:contactId', wrap(async (req, res) => res.json(await crm.updateContact(cid(req), req.params.contactId, req.body))));
  router.delete('/contacts/:contactId', wrap(async (req, res) => {
    await crm.deleteContact(cid(req), req.params.contactId);
    res.status(204).end();
  }));

  /* ---- Etiquetas ---- */
  router.get('/tags', wrap(async (req, res) => res.json({ tags: await crm.listTags(cid(req)) })));
  router.post('/tags', wrap(async (req, res) => res.status(201).json(await crm.createTag(cid(req), req.body))));
  router.patch('/tags/:tagId', wrap(async (req, res) => res.json(await crm.updateTag(cid(req), req.params.tagId, req.body))));
  router.delete('/tags/:tagId', wrap(async (req, res) => {
    await crm.deleteTag(cid(req), req.params.tagId);
    res.status(204).end();
  }));

  /* ---- Relatórios ---- */
  router.get('/reports', wrap(async (req, res) => res.json(await crm.report(cid(req), req.query || {}))));

  /* ---- Conversas (WhatsApp) ---- */
  router.get('/conversations', wrap(async (req, res) => {
    const [conversations, whatsapp] = await Promise.all([
      wa.listConversations(cid(req)),
      wa.connectionView(cid(req), role),
    ]);
    res.json({ conversations, me: req.crmActor.name, whatsapp, mock: wa.isMock() });
  }));
  router.post('/conversations', wrap(async (req, res) => {
    res.status(201).json(await wa.openForContact(cid(req), req.body && req.body.contactId));
  }));
  router.get('/conversations/:convId', wrap(async (req, res) => {
    res.json(await wa.getConversation(cid(req), req.params.convId, { markRead: req.query.read === '1' }));
  }));
  router.patch('/conversations/:convId', wrap(async (req, res) => {
    res.json(await wa.updateConversation(cid(req), req.params.convId, req.body));
  }));
  router.post('/conversations/:convId/messages', wrap(async (req, res) => {
    res.status(201).json(await wa.sendMessage(cid(req), req.params.convId, req.body && req.body.text, req.crmActor));
  }));
  router.post('/conversations/:convId/audio', wrap(async (req, res) => {
    const buf = Buffer.isBuffer(req.body) ? req.body : null;
    const mime = String(req.headers['content-type'] || '').split(';')[0].trim();
    res.status(201).json(await wa.sendAudioMessage(cid(req), req.params.convId, buf, mime, req.crmActor));
  }));
  router.get('/conversations/:convId/messages/:msgId/media', wrap(async (req, res) => {
    const file = await wa.getMessageMedia(cid(req), req.params.convId, req.params.msgId);
    res.setHeader('Content-Type', file.mime || 'audio/ogg');
    res.setHeader('Cache-Control', 'private, max-age=120');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(file.body);
  }));
  router.get('/contacts/:contactId/avatar', wrap(async (req, res) => {
    const file = await wa.getContactAvatar(cid(req), req.params.contactId);
    res.setHeader('Content-Type', file.mime || 'image/jpeg');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(file.body);
  }));

  /* ---- Modelos de mensagem do WhatsApp (whatsapp_business_management) ---- */
  router.get('/templates', wrap(async (req, res) => res.json({ templates: await waTemplates.listTemplates(cid(req)), mock: wa.isMock() })));
  router.post('/templates', wrap(async (req, res) => {
    const t = await waTemplates.createTemplate(cid(req), req.body);
    await clientHistory.systemChange(cid(req), {
      platform: 'meta',
      type: 'configuracao',
      description: `Criou o modelo de mensagem do WhatsApp "${t.name}" (${t.category}, ${t.language}), enviado para análise da Meta. Por: ${req.crmActor.name}.`,
    });
    res.status(201).json(t);
  }));

  if (admin) {
    // Só a agência liga o número (os IDs da conta da Meta são internos).
    router.put('/whatsapp', wrap(async (req, res) => res.json(await crm.saveWhatsappConfig(cid(req), req.body))));
    // WhatsApp por QR code (não oficial, só a agência). O QR volta como data URL.
    const qr = require('../services/whatsappQr');
    router.get('/whatsapp/qr', wrap(async (req, res) => res.json(qr.getStatus(cid(req)))));
    router.post('/whatsapp/qr/start', wrap(async (req, res) => {
      const b = req.body || {};
      res.json(await qr.start(cid(req), { replace: b.replace === true, fresh: b.fresh === true }));
    }));
    router.post('/whatsapp/qr/pairing', wrap(async (req, res) => {
      const b = req.body || {};
      if (!b.phone) return res.status(400).json({ error: 'Digite o número do WhatsApp.' });
      res.json(await qr.start(cid(req), { phone: String(b.phone), replace: b.replace === true }));
    }));
    router.post('/whatsapp/qr/logout', wrap(async (req, res) => res.json(await qr.logout(cid(req)))));
    // Modo de teste: simula uma mensagem chegando, pelo mesmo caminho do webhook.
    router.post('/whatsapp/simulate', wrap(async (req, res) => {
      if (!wa.isMock()) return res.status(404).json({ error: 'Disponível só em modo de teste.' });
      const b = req.body || {};
      let referral = null;
      if (b.referral && typeof b.referral === 'object') referral = b.referral;
      else if (b.referral === true) referral = attribution.MOCK_CTWA_REFERRAL;
      const r = await wa.receiveInbound(cid(req), { from: b.from, profileName: b.name, text: b.text || 'Olá!', type: 'text', waId: null, referral });
      if (!r) return res.status(400).json({ error: 'Informe o telefone.' });
      res.status(201).json({ conversationId: r.conversation.id, contactId: r.contact.id, dealId: r.deal.id });
    }));
    router.post('/instant-form/simulate', wrap(async (req, res) => {
      if (!wa.isMock()) return res.status(404).json({ error: 'Disponível só em modo de teste.' });
      const n = String(Date.now()).slice(-8);
      const deal = await crm.addFromInstantForm(cid(req), {
        id: `lead_mock_${n}`,
        ad_id: 'ad_mock_1',
        created_time: new Date().toISOString(),
        field_data: [
          { name: 'full_name', values: ['Lead Instant Form'] },
          { name: 'phone_number', values: [`55119${n}`] },
          { name: 'email', values: [`instant${n}@example.com`] },
        ],
      });
      res.status(201).json({ dealId: deal.id, contactId: deal.contactId });
    }));
  }

  return router;
}

// Admin: escolhe o cliente pela URL, mas só se ele existir.
const adminRouter = buildRouter(async (req) => {
  const account = await accountsStore.getById(req.params.clientId);
  if (!account) return { status: 404, error: 'Cliente não encontrado.' };
  return { clientId: account.id, actor: { role: 'admin', name: 'Instinto Digital' } };
}, { admin: true });

// Cliente: sempre o próprio, e só se a agência liberou o CRM pra ele.
const clientRouter = buildRouter(async (req) => {
  if (!visibilityOf(req.client).crm) return { status: 403, error: 'Esta seção não está liberada para você.' };
  return { clientId: req.client.id, actor: { role: 'client', name: req.client.clientAuth?.username || req.client.name } };
}, { admin: false });

// Agência: leads novos e tarefas de todos os clientes (tela Hoje). Só leitura.
const overviewRouter = express.Router();
overviewRouter.get('/', async (req, res) => {
  try {
    const accounts = (await accountsStore.getAll()).filter((a) => clientStatus.isOperationalClient(a));
    const names = new Map(accounts.map((a) => [a.id, a.name]));
    const rows = await crm.overview(accounts.map((a) => a.id));
    res.json({ clients: rows.map((r) => ({ ...r, name: names.get(r.clientId) || r.clientId })) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Não foi possível montar o resumo do CRM agora.' });
  }
});

module.exports = { adminRouter, clientRouter, overviewRouter };
