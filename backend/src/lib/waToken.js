const crypto = require('crypto');
const config = require('../config');

/**
 * Token próprio do WhatsApp de um cliente (opcional). Fica cifrado
 * (AES-256-GCM) dentro das configurações do CRM e nunca volta para o painel:
 * o painel só sabe se existe. Sem token próprio, vale o WHATSAPP_TOKEN do
 * servidor. A chave vem de WHATSAPP_TOKEN_KEY (ou do segredo do app da Meta).
 */

function keyMaterial() {
  return String(process.env.WHATSAPP_TOKEN_KEY || config.meta.appSecret || config.whatsapp.appSecret || '').trim();
}

function key() {
  const m = keyMaterial();
  if (!m) return null;
  return crypto.createHash('sha256').update(`sid-wa-token:${m}`).digest();
}

const TOKEN_RE = /^[A-Za-z0-9_\-|.]{20,1024}$/;

function validToken(t) {
  return TOKEN_RE.test(String(t || ''));
}

function encrypt(plain) {
  const k = key();
  if (!k) return null;
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', k, iv);
  const enc = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return `v1:${iv.toString('base64')}:${c.getAuthTag().toString('base64')}:${enc.toString('base64')}`;
}

function decrypt(blob) {
  const k = key();
  if (!k || typeof blob !== 'string' || !blob.startsWith('v1:')) return null;
  try {
    const [, iv, tag, data] = blob.split(':');
    const d = crypto.createDecipheriv('aes-256-gcm', k, Buffer.from(iv, 'base64'));
    d.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([d.update(Buffer.from(data, 'base64')), d.final()]).toString('utf8');
  } catch (e) {
    return null;
  }
}

// Token usado para falar com a Meta em nome deste cliente.
function tokenFor(wa) {
  const own = wa && wa.tokenEnc ? decrypt(wa.tokenEnc) : null;
  return own || config.whatsapp.token || '';
}

function sourceOf(wa) {
  if (wa && wa.tokenEnc && decrypt(wa.tokenEnc)) return 'cliente';
  return config.whatsapp.token ? 'servidor' : null;
}

module.exports = { encrypt, decrypt, tokenFor, sourceOf, validToken, canEncrypt: () => !!key() };
