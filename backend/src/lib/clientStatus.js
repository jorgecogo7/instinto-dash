/**
 * Status de cadastro do cliente (ficha da agência), não o status da conta
 * de anúncios na Meta/Google.
 *
 * O botão "Desativar" grava `inativo`. A aba Desativados da tela Clientes
 * usa o mesmo valor. Variações que o Jorge chama de desativado (`desativado`,
 * `inativa`, maiúsculas, espaço) contam como o mesmo estado, para o seletor
 * da sidebar não listar quem saiu da operação.
 */
const INACTIVE = new Set(['inativo', 'inativa', 'desativado', 'desativada']);
const KNOWN = new Set(['onboarding', 'ativo', 'pausado', 'inativo']);

function foldStatus(status) {
  return String(status == null ? '' : status)
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

function isInactiveStatus(status) {
  return INACTIVE.has(foldStatus(status));
}

function isInactiveClient(account) {
  return !!(account && isInactiveStatus(account.status));
}

// Conta da própria agência (ex.: Instinto Digital). Continua com CRM e
// conversas, mas não entra em KPI, carteira, NPS, alerta nem sincronização.
function isInternalClient(account) {
  if (!account) return false;
  const v = account.internal;
  return v === true || v === 1 || v === '1' || v === 'true';
}

// Quem conta na operação. Pausado continua (só inativo e interno saem).
function isOperationalClient(account) {
  return !!(account && !isInactiveClient(account) && !isInternalClient(account));
}

// null = vazio ou valor que o sistema não reconhece (não reescreve o que está salvo).
function canonicalStatus(status) {
  const folded = foldStatus(status);
  if (!folded) return null;
  if (INACTIVE.has(folded)) return 'inativo';
  return KNOWN.has(folded) ? folded : null;
}

module.exports = {
  INACTIVE,
  KNOWN,
  foldStatus,
  isInactiveStatus,
  isInactiveClient,
  isInternalClient,
  isOperationalClient,
  canonicalStatus,
};
