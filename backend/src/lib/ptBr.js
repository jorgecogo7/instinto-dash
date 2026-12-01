/**
 * Mensagens em português para erros que chegam em inglês das APIs externas
 * (Meta Graph API, Google Ads API, OAuth do Google). A mensagem original
 * continua disponível em `raw` (e nos logs) para diagnóstico, mas o que
 * aparece no painel é sempre em português.
 */

const ACCENTS = /[áéíóúãõçâêôà]/i;
const ENGLISH = /\b(the|is|are|not|was|has|have|does|cannot|can't|invalid|error|failed|please|request|permission|unsupported|exceeded|missing|must|should|unknown|object|field|account|user|session|expired|reached)\b/i;

// Texto em inglês? (heurística simples: palavras comuns em inglês e nenhum acento)
function looksEnglish(text) {
  const s = String(text || '');
  if (!s.trim()) return false;
  if (ACCENTS.test(s)) return false;
  return ENGLISH.test(s);
}

/* ===================== Meta ===================== */

const META_BY_CODE = {
  1: 'A Meta teve um erro temporário. Tente de novo em alguns minutos.',
  2: 'A Meta está instável agora. Tente de novo em alguns minutos.',
  4: 'A Meta limitou as consultas por excesso de requisições. Tente de novo em alguns minutos.',
  17: 'A Meta limitou as consultas por excesso de requisições. Tente de novo em alguns minutos.',
  32: 'A Meta limitou as consultas desta Página por excesso de requisições. Tente de novo em alguns minutos.',
  613: 'A Meta limitou as consultas por excesso de requisições. Tente de novo em alguns minutos.',
  80000: 'A Meta limitou as consultas desta conta de anúncios. Tente de novo em alguns minutos.',
  80004: 'A Meta limitou as consultas desta conta de anúncios. Tente de novo em alguns minutos.',
  10: 'O usuário do sistema "Dash Instinto Backend" não tem permissão para isso. Confira a atribuição no Gerenciador de Negócios.',
  200: 'O usuário do sistema "Dash Instinto Backend" não tem permissão para isso. Confira a atribuição no Gerenciador de Negócios.',
  294: 'O usuário do sistema "Dash Instinto Backend" não tem permissão de gerenciar anúncios nessa conta.',
  190: 'O token da Meta é inválido ou expirou. Gere um novo token do usuário do sistema e atualize no hPanel.',
  102: 'A sessão da Meta expirou. Gere um novo token do usuário do sistema e atualize no hPanel.',
  368: 'A Meta bloqueou temporariamente esta ação por política. Abra o Gerenciador de Anúncios para ver o aviso.',
  2500: 'A Meta não entendeu o pedido (consulta inválida).',
  2635: 'Esta versão da API da Meta foi descontinuada. É preciso atualizar a versão no Sistema.',
  1487390: 'A conta de anúncios não aceita mais este tipo de pedido (a Meta mudou a regra).',
};

const META_BY_TEXT = [
  [/nonexisting field|tried accessing nonexisting field/i, 'A Meta não reconheceu um dos campos pedidos (a API mudou). É preciso ajustar o Sistema.'],
  [/does not exist|cannot be loaded due to missing permissions/i, 'A Meta não encontrou esse item, ou ele não foi atribuído ao usuário do sistema "Dash Instinto Backend". Confira o ID e a atribuição no Gerenciador de Negócios.'],
  [/access token|session has expired|session is invalid|error validating/i, 'O token da Meta é inválido ou expirou. Gere um novo token do usuário do sistema e atualize no hPanel.'],
  [/permission|not authorized|requires .* permission|insufficient/i, 'Falta permissão na Meta para isso. Confira se o usuário do sistema "Dash Instinto Backend" está atribuído ao ativo e se o token tem a permissão necessária.'],
  [/rate limit|too many calls|request limit|user request limit/i, 'A Meta limitou as consultas por excesso de requisições. Tente de novo em alguns minutos.'],
  [/unknown error|unexpected error|an unexpected error has occurred/i, 'A Meta teve um erro temporário. Tente de novo em alguns minutos.'],
  [/please reduce the amount of data/i, 'A Meta pediu para consultar menos dados de uma vez. Tente um período menor.'],
  [/invalid parameter/i, 'A Meta recusou um dos dados enviados (parâmetro inválido).'],
  [/ad account .* disabled|account is disabled|account has been disabled/i, 'A conta de anúncios está desativada na Meta.'],
  [/payment|billing|funding/i, 'A Meta apontou um problema de pagamento na conta de anúncios. Abra o Gerenciador de Anúncios para ver o aviso.'],
  [/timeout|timed out|aborted/i, 'A Meta demorou demais para responder. Tente de novo em instantes.'],
];

/**
 * Recebe o objeto `error` da Graph API (ou um Error com .code/.raw) e devolve
 * uma frase em português. Usa error_user_msg quando a Meta já mandou em
 * português (pedimos locale=pt_BR em todas as chamadas).
 */
function metaErrorPt(e) {
  const err = e || {};
  const code = Number(err.code) || null;
  const raw = String(err.raw || err.message || '');
  const userMsg = [err.error_user_title, err.error_user_msg].filter(Boolean).join(': ');
  if (userMsg && !looksEnglish(userMsg)) return userMsg;
  if (raw && !looksEnglish(raw)) return raw;
  if (code === 100) {
    const hit = META_BY_TEXT.find(([re]) => re.test(raw));
    if (hit) return hit[1];
  }
  if (code && META_BY_CODE[code]) return META_BY_CODE[code];
  const hit = META_BY_TEXT.find(([re]) => re.test(raw));
  if (hit) return hit[1];
  return `A Meta recusou o pedido${code ? ` (código ${code})` : ''}. Tente de novo; se continuar, confira o aviso no Gerenciador de Anúncios.`;
}

/* ===================== Google Ads ===================== */

const GOOGLE_BY_CODE = {
  USER_PERMISSION_DENIED: 'A conta de login do Google não tem acesso a essa conta do Google Ads. Confira se ela está vinculada à MCC da Instinto.',
  CUSTOMER_NOT_ENABLED: 'Essa conta do Google Ads não está ativa (pode estar cancelada ou sem configuração de pagamento).',
  CUSTOMER_NOT_FOUND: 'O Google não encontrou essa conta. Confira o ID (000-000-0000).',
  NOT_ADS_USER: 'O login do Google usado pelo Sistema não é usuário do Google Ads.',
  DEVELOPER_TOKEN_NOT_APPROVED: 'O token de desenvolvedor do Google Ads só tem acesso de teste. Peça acesso Básico no Centro de API do Google Ads.',
  DEVELOPER_TOKEN_PROHIBITED: 'O token de desenvolvedor do Google Ads foi bloqueado para este projeto.',
  DEVELOPER_TOKEN_PARAMETER_MISSING: 'Falta o token de desenvolvedor do Google Ads no servidor.',
  OAUTH_TOKEN_EXPIRED: 'O acesso ao Google expirou. Conecte o Google de novo.',
  OAUTH_TOKEN_INVALID: 'O acesso ao Google é inválido. Conecte o Google de novo.',
  OAUTH_TOKEN_REVOKED: 'O acesso ao Google foi revogado. Conecte o Google de novo.',
  INVALID_LOGIN_CUSTOMER_ID_SERVING_CUSTOMER_ID_COMBINATION: 'Essa conta não está debaixo da MCC usada pelo Sistema. Vincule a conta à MCC "Jorge Cogo".',
  CUSTOMER_NOT_ACTIVE: 'Essa conta do Google Ads não está ativa.',
  RESOURCE_EXHAUSTED: 'Limite diário da API do Google Ads atingido. Os dados voltam sozinhos depois que a cota renova.',
  RESOURCE_TEMPORARILY_EXHAUSTED: 'O Google limitou as consultas por alguns instantes. Tente de novo em 1 minuto.',
  INTERNAL_ERROR: 'O Google Ads teve um erro interno. Tente de novo em instantes.',
  TRANSIENT_ERROR: 'O Google Ads teve um erro temporário. Tente de novo em instantes.',
  DEADLINE_EXCEEDED: 'O Google Ads demorou demais para responder. Tente de novo em instantes.',
  UNRECOGNIZED_FIELD: 'O Google Ads não reconheceu um campo da consulta (a API mudou). É preciso ajustar o Sistema.',
  PROHIBITED_RESOURCE_TYPE_IN_FROM_CLAUSE: 'A consulta ao Google Ads não é permitida nessa versão da API. É preciso ajustar o Sistema.',
  INVALID_CUSTOMER_ID: 'O ID da conta do Google Ads é inválido. Use o formato 000-000-0000.',
};

const GOOGLE_BY_STATUS = {
  PERMISSION_DENIED: 'O Google recusou o acesso a essa conta. Confira se ela está vinculada à MCC da Instinto.',
  UNAUTHENTICATED: 'O acesso ao Google expirou ou é inválido. Conecte o Google de novo.',
  INVALID_ARGUMENT: 'O Google Ads recusou a consulta (dado inválido).',
  NOT_FOUND: 'O Google não encontrou esse item.',
  RESOURCE_EXHAUSTED: GOOGLE_BY_CODE.RESOURCE_EXHAUSTED,
  UNAVAILABLE: 'O Google Ads está fora do ar agora. Tente de novo em instantes.',
  INTERNAL: GOOGLE_BY_CODE.INTERNAL_ERROR,
  DEADLINE_EXCEEDED: GOOGLE_BY_CODE.DEADLINE_EXCEEDED,
};

// Códigos que vêm em error.details[].errors[].errorCode (ex.: { authorizationError: 'USER_PERMISSION_DENIED' }).
function googleErrorCodes(json) {
  const out = [];
  try {
    (json.error.details || []).forEach((d) => (d.errors || []).forEach((e) => {
      if (e.errorCode && typeof e.errorCode === 'object') Object.values(e.errorCode).forEach((v) => out.push(String(v)));
    }));
  } catch (_) { /* sem detalhes */ }
  return out;
}

function googleErrorPt(json) {
  const err = (json && json.error) || {};
  for (const c of googleErrorCodes(json)) if (GOOGLE_BY_CODE[c]) return GOOGLE_BY_CODE[c];
  if (err.status && GOOGLE_BY_STATUS[err.status]) return GOOGLE_BY_STATUS[err.status];
  const msg = String(err.message || '');
  if (msg && !looksEnglish(msg)) return msg;
  return `O Google Ads recusou a consulta${err.code ? ` (código ${err.code})` : ''}. Tente de novo em instantes.`;
}

// Erros do OAuth do Google (renovar o token de acesso).
function googleOauthErrorPt(json) {
  const e = String((json && json.error) || '');
  if (e === 'invalid_grant') return 'O acesso do Sistema ao Google expirou ou foi revogado. É preciso gerar um novo GOOGLE_REFRESH_TOKEN e atualizar no hPanel.';
  if (e === 'invalid_client' || e === 'unauthorized_client') return 'As credenciais do app do Google (GOOGLE_CLIENT_ID e GOOGLE_CLIENT_SECRET) estão erradas no hPanel.';
  return `Não foi possível renovar o acesso ao Google${e ? ` (${e})` : ''}. Tente de novo em instantes.`;
}

module.exports = { looksEnglish, metaErrorPt, googleErrorPt, googleOauthErrorPt, googleErrorCodes };
