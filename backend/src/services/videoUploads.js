/**
 * Envio de vídeo do navegador para a conta de anúncios da Meta, em pedaços.
 *
 * O navegador corta o arquivo em pedaços de 4 MB e manda um por vez para o Sistema. O Sistema
 * repassa à Meta (advideos: start, transfer, finish) assim que juntar os bytes que ela pede, e lê
 * o codec e a duração pelo caminho. O arquivo nunca fica no banco nem no disco do servidor.
 *
 * O estado do envio fica na memória (uma sessão por vídeo, some em 2 horas). Se o servidor
 * reiniciar no meio, o envio recomeça. Em modo de teste (USE_MOCK_DATA) nada sai do servidor.
 */
const crypto = require('crypto');
const metaVideo = require('./metaVideo');
const probe = require('../lib/videoProbe');
const { publishError } = require('./metaApi');

const MB = 1024 * 1024;
const MAX_VIDEO_BYTES = 512 * MB;
const CHUNK_BYTES = 4 * MB;
const MAX_PENDING_BYTES = 160 * MB;
const TTL_MS = 2 * 60 * 60 * 1000;
const EXTENSIONS = ['.mp4', '.mov'];
const MIMES = ['video/mp4', 'video/quicktime', 'application/octet-stream', ''];

const sessions = new Map();

function badRequest(message, status = 400, extra = {}) { return publishError(message, { status, ...extra }); }

const sweep = setInterval(() => {
  const now = Date.now();
  for (const [id, s] of sessions) if (now - s.createdAt > TTL_MS) sessions.delete(id);
}, 10 * 60 * 1000);
if (sweep.unref) sweep.unref();

function checkFile({ name, size, mime }) {
  const lower = String(name || '').toLowerCase();
  if (!EXTENSIONS.some((e) => lower.endsWith(e))) throw badRequest('Envie um vídeo MP4 ou MOV.');
  if (!MIMES.includes(String(mime || '').toLowerCase())) throw badRequest('Esse arquivo não parece um vídeo MP4 ou MOV.');
  if (!Number.isFinite(size) || size <= 0) throw badRequest('O arquivo está vazio.');
  if (size > MAX_VIDEO_BYTES) throw badRequest(`Vídeo acima de ${Math.round(MAX_VIDEO_BYTES / MB)} MB. Comprima ou corte o vídeo antes de enviar.`, 413);
}

/** Abre a sessão. `act`: conta de anúncios (act_123). `mock`: nada sai do servidor. */
async function startSession({ clientId, act, name, size, mime, mock }) {
  checkFile({ name, size, mime });
  const session = {
    id: crypto.randomUUID(), clientId, act, name: String(name).slice(0, 190), size, mime: mime || '', mock: !!mock,
    createdAt: Date.now(), received: 0, pending: [], pendingBytes: 0, nextStart: 0, nextEnd: 0,
    scanner: probe.createScanner(), busy: false, metaSessionId: null, metaVideoId: null, checked: false,
  };
  if (mock) {
    session.metaSessionId = `SIMULADO-sessao-${session.id.slice(0, 8)}`;
    session.metaVideoId = `SIMULADO-video-${session.id.slice(0, 8)}`;
    session.nextEnd = size;
  } else {
    const st = await metaVideo.startUpload(act, size);
    session.metaSessionId = st.sessionId;
    session.metaVideoId = st.videoId;
    session.nextStart = st.start;
    session.nextEnd = st.end;
  }
  sessions.set(session.id, session);
  return { uploadId: session.id, chunkSize: CHUNK_BYTES, size };
}

function load(uploadId, clientId) {
  const s = sessions.get(uploadId);
  if (!s || s.clientId !== clientId) throw badRequest('O envio do vídeo expirou ou não existe. Envie o vídeo de novo.', 404);
  return s;
}

function takePending(s, n) {
  const all = s.pending.length === 1 ? s.pending[0] : Buffer.concat(s.pending);
  const head = all.slice(0, n);
  const rest = all.slice(n);
  s.pending = rest.length ? [rest] : [];
  s.pendingBytes = rest.length;
  return head;
}

// Manda à Meta tudo o que já dá para mandar (ela diz qual faixa quer a cada vez).
async function flush(s) {
  while (!s.mock && s.nextEnd > s.nextStart && s.pendingBytes >= s.nextEnd - s.nextStart) {
    const need = s.nextEnd - s.nextStart;
    const chunk = takePending(s, need);
    const next = await metaVideo.transferChunk(s.act, s.metaSessionId, s.nextStart, chunk);
    s.nextStart = next.start;
    s.nextEnd = next.end;
  }
}

/** Recebe o pedaço que começa em `offset`. Os pedaços têm que chegar em ordem. */
async function appendChunk({ uploadId, clientId, offset, buffer }) {
  const s = load(uploadId, clientId);
  if (s.busy) throw badRequest('Já estou processando um pedaço deste vídeo. Aguarde.', 409);
  if (offset !== s.received) throw badRequest('Pedaço fora de ordem. Recomece o envio do vídeo.', 409, { expected: s.received });
  if (!buffer || !buffer.length) throw badRequest('Pedaço vazio.');
  if (s.received + buffer.length > s.size) throw badRequest('O arquivo enviado é maior do que o informado. Envie de novo.');
  s.busy = true;
  try {
    s.scanner.push(buffer);
    if (!s.checked) {
      s.checked = true;
      if (!s.scanner.result().valid) { sessions.delete(uploadId); throw badRequest('Esse arquivo não parece um vídeo MP4 ou MOV de verdade. Confira o arquivo.'); }
    }
    s.pending.push(buffer);
    s.pendingBytes += buffer.length;
    s.received += buffer.length;
    if (s.pendingBytes > MAX_PENDING_BYTES) { sessions.delete(uploadId); throw badRequest('A Meta pediu um pedaço grande demais para o servidor. Envie um vídeo menor.'); }
    await flush(s);
    return { received: s.received, size: s.size, done: s.received === s.size };
  } catch (err) {
    if (!err.status) sessions.delete(uploadId);
    throw err;
  } finally {
    s.busy = false;
  }
}

/** Fecha o envio na Meta e devolve os dados do vídeo (o registro é gravado pela rota). */
async function finishSession({ uploadId, clientId }) {
  const s = load(uploadId, clientId);
  if (s.busy) throw badRequest('Ainda estou processando um pedaço deste vídeo. Aguarde.', 409);
  if (s.received !== s.size) throw badRequest(`O envio está incompleto (${Math.round((s.received / s.size) * 100)}%). Envie o vídeo de novo.`, 409);
  s.busy = true;
  try {
    if (!s.mock) {
      await flush(s);
      if (s.nextStart < s.size) throw badRequest('A Meta não recebeu o vídeo inteiro. Envie de novo.');
      await metaVideo.finishUpload(s.act, s.metaSessionId, s.name);
    }
    const scan = s.scanner.result();
    const info = scan.info;
    sessions.delete(uploadId);
    return {
      id: crypto.randomUUID(),
      name: s.name,
      size: s.size,
      mime: s.mime || (s.name.toLowerCase().endsWith('.mov') ? 'video/quicktime' : 'video/mp4'),
      metaVideoId: s.metaVideoId,
      adAccountId: s.act,
      info: info || null,
      warnings: probe.videoWarnings(info),
      status: s.mock ? 'ready' : 'processing',
      mock: s.mock,
      createdAt: new Date().toISOString(),
    };
  } catch (err) {
    if (!err.status) sessions.delete(uploadId);
    throw err;
  } finally {
    s.busy = false;
  }
}

function cancelSession(uploadId, clientId) {
  const s = sessions.get(uploadId);
  if (s && s.clientId === clientId) sessions.delete(uploadId);
}

module.exports = { startSession, appendChunk, finishSession, cancelSession, checkFile, MAX_VIDEO_BYTES, CHUNK_BYTES, sessions };
