const express = require('express');

// Erro dentro de uma rota async (ex.: falha no banco) vira resposta 500 em vez
// de derrubar o processo inteiro — mesmo efeito do pacote express-async-errors.
{
  const Layer = require('express/lib/router/layer');
  const original = Layer.prototype.handle_request;
  Layer.prototype.handle_request = function handleRequest(req, res, next) {
    const fn = this.handle;
    if (fn.length > 3) return original.call(this, req, res, next);
    try {
      const out = fn(req, res, next);
      if (out && typeof out.catch === 'function') out.catch(next);
    } catch (err) {
      next(err);
    }
  };
}
process.on('unhandledRejection', (err) => console.error('Promessa rejeitada sem tratamento:', err));
const config = require('./config');
const { securityHeaders, rateLimit } = require('./middleware/security');
const { requireAdminAuth } = require('./middleware/adminAuth');

const authRoutes = require('./routes/auth');
const accountsRoutes = require('./routes/accounts');
const metaRoutes = require('./routes/meta');
const googleRoutes = require('./routes/google');
const instagramRoutes = require('./routes/instagram');
const insightsRoutes = require('./routes/insights');
const feedbackRoutes = require('./routes/feedback');
const leadsRoutes = require('./routes/leads');
const contractsRoutes = require('./routes/contracts');
const formsRoutes = require('./routes/forms');
const clientRoutes = require('./routes/client');
const mediaRoutes = require('./routes/media');
const reportsRoutes = require('./routes/reports');
const alertsRoutes = require('./routes/alerts');
const campaignsRoutes = require('./routes/campaigns');
const adStatusRoutes = require('./routes/adStatus');
const gtmRoutes = require('./routes/gtm');
const sheetsOauth = require('./routes/sheetsOauth');
const gestorRoutes = require('./routes/gestor');
const healthService = require('./services/healthService');
const reportService = require('./services/reportService');
const { requireClientAuth } = require('./middleware/clientAuth');
const publicRoutes = require('./routes/public');
const crmRoutes = require('./routes/crm');
const { syncAllAccounts } = require('./lib/syncQueue');
const metaSync = require('./lib/metaSync');
const accountsStore = require('./data/accountsStore');
const { deactivateAbmix } = require('./lib/deactivateAbmix');

const app = express();
// Upload da imagem do criativo (Campanhas) é a única rota com corpo grande.
// Confere o login ANTES de ler os 8 MB; as demais seguem com o limite de 100 kb.
const bigJson = express.json({ limit: '8mb' });
app.use((req, res, next) => {
  if (req.method === 'POST' && /^\/api\/campaigns\/[^/]+\/assets\/?$/.test(req.path)) {
    return requireAdminAuth(req, res, () => bigJson(req, res, next));
  }
  next();
});
// Histórico da coexistência chega em blocos grandes. Só /api/whatsapp/ sobe
// para 10 MB. A assinatura continua em cima dos bytes originais (rawBody).
const whatsappJson = express.json({
  limit: '10mb',
  verify: (req, res, buf) => { req.rawBody = buf; },
});
app.use((req, res, next) => {
  if ((req.originalUrl || '').startsWith('/api/whatsapp/')) return whatsappJson(req, res, next);
  next();
});
// Áudio gravado no CRM (Conversas) chega em bytes, até 3 MB. O login vem
// antes de ler o corpo: admin em /api/crm/, cliente em /api/client/crm/.
const audioRaw = express.raw({ type: () => true, limit: '3mb' });
app.use((req, res, next) => {
  if (req.method !== 'POST' || !/\/conversations\/[^/]+\/audio\/?$/.test(req.path)) return next();
  const gate = req.path.startsWith('/api/client/') ? require('./middleware/clientAuth').requireClientAuth : requireAdminAuth;
  return Promise.resolve(gate(req, res, () => audioRaw(req, res, next))).catch(next);
});
app.use(express.json({ limit: '100kb', verify: (req, res, buf) => {
  const url = req.originalUrl || '';
  if (url.startsWith('/api/meta/webhook')) req.rawBody = buf;
} }));

app.use(securityHeaders);
// Webhooks da Meta antes do limite por IP: ela manda rajadas e tenta de novo se não receber 200.
app.use('/api/whatsapp', require('./routes/whatsapp'));
app.use('/api/meta/webhook', require('./routes/metaWebhook'));

// CORS vem ANTES do limite de requisições: se o limite responder 429 sem esses
// cabeçalhos, o navegador esconde a resposta e o painel só vê "Failed to fetch".
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', config.allowedOrigin);
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Vary', 'Origin');
  if (req.method === 'OPTIONS') {
    // Guarda o preflight no navegador por 10 min: bem menos idas ao servidor
    // (e ao CDN, que às vezes devolve 307 e derruba o preflight).
    res.setHeader('Access-Control-Max-Age', '600');
    return res.sendStatus(204);
  }
  next();
});
app.use(rateLimit);

// Embedded Signup (coexistência). O webhook continua acima, sem login.
// Este GET é público de propósito: o config_id não é segredo e o painel
// precisa dele antes do FB.login. O POST exige o login da agência.
const whatsappRoutes = require('./routes/whatsapp');
app.get('/api/whatsapp/embedded-signup', whatsappRoutes.publicEsConfig);
app.post('/api/whatsapp/embedded-signup', requireAdminAuth, whatsappRoutes.completeEs);

// Login — a única rota administrativa que NÃO exige estar logado (óbvio, é ela que gera o login).
app.use('/api/auth', authRoutes);

// Rota pública — o link que o cliente abre. Sem login, sem chave, só
// enxerga o cliente daquele token específico.
app.use('/api/public', publicRoutes);
// Imagens da Meta com CORS (pro PDF). Sem login: só repassa imagens públicas dos CDNs da Meta.
app.use('/api/media', mediaRoutes);
// Volta do Google no "Autorizar Tag Manager" (sem login; protegido pelo state assinado e de uso único).
app.use('/api/gtm-oauth', gtmRoutes.callbackRouter);
// Volta do Google no "Conectar Google Sheets" (sem login; state assinado e de uso único).
app.use('/api/sheets-oauth', sheetsOauth.callbackRouter);

// Tudo abaixo daqui exige o dono estar logado (token de sessão válido).
app.use('/api/accounts', requireAdminAuth, accountsRoutes);
app.use('/api/meta', requireAdminAuth, metaRoutes);
app.use('/api/google', requireAdminAuth, googleRoutes);
app.use('/api/instagram', requireAdminAuth, instagramRoutes);
app.use('/api/insights', requireAdminAuth, insightsRoutes);
app.use('/api/feedback', requireAdminAuth, feedbackRoutes);
app.use('/api/leads', requireAdminAuth, leadsRoutes);
app.use('/api/contracts', requireAdminAuth, contractsRoutes);
app.use('/api/forms', requireAdminAuth, formsRoutes);
app.use('/api/reports', requireAdminAuth, reportsRoutes);
app.use('/api/alerts', requireAdminAuth, alertsRoutes);
app.use('/api/crm-overview', requireAdminAuth, crmRoutes.overviewRouter);
app.use('/api/crm/:clientId', requireAdminAuth, crmRoutes.adminRouter);
app.use('/api/campaigns/:clientId', requireAdminAuth, campaignsRoutes);
// Pausar/ativar campanhas, conjuntos e anúncios que já existem (só a agência).
app.use('/api/ad-status/:clientId', requireAdminAuth, adStatusRoutes);
// Google Tag Manager por cliente: só a agência (cliente recebe 403).
app.use('/api/gtm', requireAdminAuth, gtmRoutes.adminRouter);
// Análise do gestor: só a agência (login de cliente recebe 403).
app.use('/api/analyses', requireAdminAuth, gestorRoutes.adminRouter);
// Customer Success (NPS): só a agência.
app.use('/api/cs', requireAdminAuth, require('./routes/cs'));
app.use('/api/gestor-access', requireAdminAuth, gestorRoutes.keysRouter);
// API dos gestores (IA): chave própria, só ler métricas e gravar análises.
app.use('/api/gestor', gestorRoutes.machineRouter);
// Histórico para agentes externos. Token próprio (SID_AGENT_LOG_TOKEN), sem o login da agência.
app.use('/api/agentes', require('./routes/agentHistory'));
// Área do cliente (login próprio de cada cliente).
app.use('/api/client/crm', requireClientAuth, crmRoutes.clientRouter);
app.use('/api/client', requireClientAuth, clientRoutes);

app.post('/api/sync', requireAdminAuth, async (req, res) => {
  try {
    const results = await syncAllAccounts();
    res.json({ syncedAccounts: results.length, results });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Não foi possível sincronizar as contas agora.' });
  }
});

const RELEASE = '2026-12-22-crm-audio-avatars';
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    // Muda a cada entrega: serve para conferir se o deploy da Hostinger já está no ar.
    versao: RELEASE,
    mockData: config.useMockData,
    loginConfigured: !!(config.auth.username && config.auth.passwordHash),
    aiConfigured: !!config.anthropic.apiKey,
  });
});

// Rota que não existe: resposta em português (o padrão do Express é "Cannot GET ...").
app.use('/api', (req, res) => res.status(404).json({ error: 'Endereço não encontrado no Sistema.' }));
// Qualquer outro endereço (fora de /api): também em português.
app.use((req, res) => res.status(404).json({ error: 'Endereço não encontrado no Sistema.' }));

app.use((err, req, res, next) => {
  // Erros do leitor de JSON do Express vêm em inglês; devolve em português.
  if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Os dados enviados não estão em um formato válido.' });
  if (err && err.type === 'entity.too.large') return res.status(413).json({ error: 'O arquivo ou os dados enviados são grandes demais.' });
  console.error(err);
  res.status(500).json({ error: 'Erro interno. Tente novamente em instantes.' });
});

// Sincronização automática em segundo plano — sem isso, o cache só "esquenta"
// se alguém chamar POST /api/sync manualmente. Assim, na maioria das vezes o
// dashboard já abre com dado pronto. O Google fica em cache por horas (ver
// googleService), então este ciclo de 20 min quase sempre só relê o cache
// e não gasta a cota da API. Roda pouco depois de o servidor subir.
const SYNC_INTERVAL_MS = 20 * 60 * 1000;
function runBackgroundSync() {
  syncAllAccounts().catch((err) => console.error('Sincronização automática falhou:', err));
}

// Renovação automática de contratos — roda no mesmo ritmo da sincronização
// de contas. Só mexe em contratos com autoRenew=true que já venceram.
function runContractAutoRenew() {
  contractsRoutes.autoRenewExpiredContracts()
    .then((renewed) => { if (renewed) console.log(`Renovação automática de contratos: ${renewed} contrato(s) renovado(s).`); })
    .catch((err) => console.error('Renovação automática de contratos falhou:', err));
}

// Relatórios automáticos: confere de hora em hora quem tem relatório vencendo hoje.
function runScheduledReports() {
  reportService.runDue()
    .then((made) => { if (made.length) console.log(`Relatórios automáticos: ${made.length} gerado(s).`); })
    .catch((err) => console.error('Relatórios automáticos falharam:', err));
}
// Sincronização da conta de anúncios da Meta, a cada 3h, para quem ligou "Ativar sync"
// na aba Integrações. Confere a cada 10 min quem já passou de 3h desde a última tentativa
// (a data da última tentativa fica no banco, então reiniciar o servidor não dispara tudo de novo).
function runMetaSyncs() {
  metaSync.runDue()
    .then((ids) => { if (ids.length) console.log(`Sync Meta: ${ids.length} conta(s) sincronizada(s).`); })
    .catch((err) => console.error('Sync Meta falhou:', err));
}
setTimeout(runMetaSyncs, 45 * 1000);
setInterval(runMetaSyncs, 10 * 60 * 1000);

setTimeout(runScheduledReports, 2 * 60 * 1000);
setInterval(runScheduledReports, 60 * 60 * 1000);

// Alertas das contas (saldo, pagamento, reprovação, sem veicular): a cada hora.
function runHealthChecks() {
  healthService.runAll()
    .then((r) => { const n = r.reduce((s, c) => s + c.alerts.length, 0); if (n) console.log(`Alertas: ${n} aberto(s) em ${r.length} conta(s).`); })
    .catch((err) => console.error('Verificação de alertas falhou:', err));
}
setTimeout(runHealthChecks, 60 * 1000);
setInterval(runHealthChecks, 60 * 60 * 1000);

function runAbmixDeactivation(attempt) {
  const n = attempt || 1;
  deactivateAbmix(accountsStore)
    .then((result) => {
      if (result.changed.length) console.log(`Abmix marcada como inativa (${result.changed.length}).`);
      else if (!result.found) console.log('Abmix: nenhuma conta com esse nome ou slug.');
    })
    .catch((err) => {
      console.error('Marcação da Abmix como inativa falhou:', err.message);
      if (n < 4) setTimeout(() => runAbmixDeactivation(n + 1), 5000);
    });
}

app.listen(config.port, () => {
  console.log(`Sistema Instinto Digital (API) rodando em http://localhost:${config.port}`);
  console.log(`Modo mock: ${config.useMockData ? 'ativado (dados de exemplo)' : 'desativado'}`);
  console.log(`Login configurado: ${config.auth.username ? 'sim' : 'não (defina ADMIN_USERNAME/ADMIN_PASSWORD_HASH)'}`);
  runAbmixDeactivation();
  // WhatsApp por QR code: reabre as sessões salvas (a Hostinger reinicia o app a cada deploy).
  setTimeout(() => {
    require('./services/whatsappQr').restoreAll().catch((err) => console.error('WhatsApp QR: restauração falhou:', err && err.message));
  }, 8 * 1000);
  setTimeout(runBackgroundSync, 10 * 1000);
  setInterval(runBackgroundSync, SYNC_INTERVAL_MS);
  setTimeout(runContractAutoRenew, 15 * 1000);
  setInterval(runContractAutoRenew, SYNC_INTERVAL_MS);
});
