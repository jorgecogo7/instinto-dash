require('dotenv').config();

module.exports = {
  port: process.env.PORT || 4000,
  useMockData: process.env.USE_MOCK_DATA !== 'false',
  apiSecret: process.env.API_SECRET || '',
  allowedOrigin: process.env.ALLOWED_ORIGIN || 'https://dash.instintodigital.com.br',

  auth: {
    username: process.env.ADMIN_USERNAME || '',
    passwordHash: process.env.ADMIN_PASSWORD_HASH || '',
  },
  tokenSecret: process.env.TOKEN_SECRET || '',

  db: {
    host: process.env.DB_HOST || '',
    port: process.env.DB_PORT || 3306,
    user: process.env.DB_USER || '',
    password: process.env.DB_PASSWORD || '',
    name: process.env.DB_NAME || '',
  },

  meta: {
    appId: process.env.META_APP_ID || '',
    appSecret: process.env.META_APP_SECRET || '',
    systemUserToken: process.env.META_SYSTEM_USER_TOKEN || '',
    apiVersion: process.env.META_API_VERSION || 'v23.0',
  },

  google: {
    clientId: process.env.GOOGLE_CLIENT_ID || '',
    clientSecret: process.env.GOOGLE_CLIENT_SECRET || '',
    refreshToken: process.env.GOOGLE_REFRESH_TOKEN || '',
    developerToken: process.env.GOOGLE_DEVELOPER_TOKEN || '',
    loginCustomerId: process.env.GOOGLE_LOGIN_CUSTOMER_ID || '',
  },

  // Google Tag Manager por cliente (docs/TAG_MANAGER.md). GOOGLE_GTM_CLIENT_ID/SECRET
  // só são necessários se o cliente OAuth do GOOGLE_CLIENT_ID for do tipo Desktop.
  gtm: {
    clientId: process.env.GOOGLE_GTM_CLIENT_ID || '',
    clientSecret: process.env.GOOGLE_GTM_CLIENT_SECRET || '',
    refreshToken: process.env.GOOGLE_GTM_REFRESH_TOKEN || '',
    redirectUri: process.env.GTM_OAUTH_REDIRECT_URI || 'https://api.instintodigital.com.br/api/gtm-oauth/callback',
    agencyEmail: process.env.GTM_AGENCY_EMAIL || '',
  },

  // Planilha de respostas dos formulários (docs/GOOGLE_SHEETS.md).
  // Token próprio: não reaproveita o do Tag Manager, para um reconsentimento
  // de Planilhas não derrubar o GTM nem o Google Ads.
  sheets: {
    clientId: process.env.GOOGLE_SHEETS_CLIENT_ID || '',
    clientSecret: process.env.GOOGLE_SHEETS_CLIENT_SECRET || '',
    refreshToken: process.env.GOOGLE_SHEETS_REFRESH_TOKEN || '',
    redirectUri: process.env.SHEETS_OAUTH_REDIRECT_URI || 'https://api.instintodigital.com.br/api/sheets-oauth/callback',
    agencyEmail: process.env.SHEETS_AGENCY_EMAIL || process.env.GTM_AGENCY_EMAIL || '',
  },

  // WhatsApp Cloud API (oficial da Meta). Os valores ficam só nas variáveis
  // de ambiente do hPanel, nunca no código.
  whatsapp: {
    token: process.env.WHATSAPP_TOKEN || '',
    verifyToken: process.env.WHATSAPP_VERIFY_TOKEN || '',
    appSecret: process.env.WHATSAPP_APP_SECRET || process.env.META_APP_SECRET || '',
    apiVersion: process.env.WHATSAPP_API_VERSION || process.env.META_API_VERSION || 'v23.0',
    // ID da configuração do Embedded Signup. Não é segredo (o painel precisa dele).
    esConfigId: process.env.WHATSAPP_ES_CONFIG_ID || '',
    // WhatsApp por QR code (não oficial): pasta da sessão, fora do deploy. Padrão ~/sid-data/whatsapp-qr.
    qrDir: process.env.WHATSAPP_QR_DIR || '',
    // Áudio e fotos do CRM. Padrão: pasta irmã de WHATSAPP_QR_DIR ( ~/sid-data/crm-media ).
    mediaDir: process.env.CRM_MEDIA_DIR || '',
  },

  // Módulo Campanhas (criar campanhas na Meta/Google a partir do sistema).
  campaigns: {
    // Trava geral: sem CAMPAIGNS_PUBLISH_ENABLED=true, nada é enviado de verdade
    // pras plataformas (mesmo com o modo mock desligado).
    publishEnabled: process.env.CAMPAIGNS_PUBLISH_ENABLED === 'true',
    // Versão da Marketing API usada só pra CRIAR campanhas (as leituras seguem META_API_VERSION).
    metaApiVersion: process.env.META_ADS_API_VERSION || 'v25.0',
  },

  anthropic: {
    apiKey: process.env.ANTHROPIC_API_KEY || '',
    model: process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5',
  },
};
