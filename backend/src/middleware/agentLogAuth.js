const crypto = require('crypto');

// Token de serviço dos agentes (variável SID_AGENT_LOG_TOKEN no hPanel).
// Lido a cada pedido: se a variável não existir, a rota recusa. O valor
// nunca entra em log, resposta ou código.
function configuredToken() {
  return String(process.env.SID_AGENT_LOG_TOKEN || '').trim();
}

function safeEqual(given, expected) {
  const left = Buffer.from(String(given));
  const right = Buffer.from(String(expected));
  if (left.length !== right.length) {
    crypto.timingSafeEqual(left, left);
    return false;
  }
  return crypto.timingSafeEqual(left, right);
}

function requireAgentLogToken(req, res, next) {
  const expected = configuredToken();
  if (!expected) {
    return res.status(503).json({
      error: 'Histórico para agentes indisponível: a variável SID_AGENT_LOG_TOKEN não está configurada no servidor.',
      code: 'not_configured',
    });
  }
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) {
    return res.status(401).json({
      error: 'Falta o token. Envie o cabeçalho Authorization: Bearer com o valor de SID_AGENT_LOG_TOKEN.',
      code: 'missing_token',
    });
  }
  if (!safeEqual(token, expected)) {
    return res.status(401).json({ error: 'Token inválido.', code: 'invalid_token' });
  }
  next();
}

module.exports = { requireAgentLogToken, configuredToken };
