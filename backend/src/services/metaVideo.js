/**
 * Vídeos na conta de anúncios da Meta (Marketing API, edge advideos).
 * Envio em 3 fases (start, transfer, finish), espera do processamento e miniatura.
 * Subir vídeo para a biblioteca da conta não cria campanha nem gasta verba.
 */
const { metaRequest, publishError, META_VIDEO_BASE, TIMEOUT_MS } = require('./metaApi');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const UPLOAD_TIMEOUT_MS = 120000;

async function startUpload(act, fileSize) {
  const r = await metaRequest('POST', `${act}/advideos`, { upload_phase: 'start', file_size: fileSize }, { base: META_VIDEO_BASE });
  if (!r.upload_session_id || !r.video_id) throw publishError('Meta: a Meta não iniciou o envio do vídeo (resposta sem identificador).');
  return { sessionId: String(r.upload_session_id), videoId: String(r.video_id), start: Number(r.start_offset), end: Number(r.end_offset) };
}

// Um pedaço. Repete até 2 vezes se a falha for passageira.
async function transferChunk(act, sessionId, startOffset, buffer) {
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const r = await metaRequest('POST', `${act}/advideos`, { upload_phase: 'transfer', upload_session_id: sessionId, start_offset: startOffset },
        { base: META_VIDEO_BASE, timeoutMs: UPLOAD_TIMEOUT_MS, file: { field: 'video_file_chunk', buffer, filename: 'video' } });
      return { start: Number(r.start_offset), end: Number(r.end_offset) };
    } catch (err) {
      lastErr = err;
      if (!err.transient) break;
      await sleep(1000 * (attempt + 1));
    }
  }
  throw lastErr;
}

async function finishUpload(act, sessionId, title) {
  const r = await metaRequest('POST', `${act}/advideos`, { upload_phase: 'finish', upload_session_id: sessionId, title: String(title || 'Vídeo').slice(0, 200) }, { base: META_VIDEO_BASE });
  if (r.success === false) throw publishError('Meta: a Meta não confirmou o fim do envio do vídeo. Envie de novo.');
  return true;
}

// 'ready' | 'processing' | 'error'
function stateOf(video) {
  const st = (video && video.status && video.status.video_status) || '';
  if (st === 'ready') return 'ready';
  if (st === 'error' || st === 'expired') return 'error';
  return 'processing';
}

async function videoStatus(videoId) {
  const v = await metaRequest('GET', videoId, { fields: 'status,length,picture' });
  return {
    state: stateOf(v),
    progress: v.status && v.status.processing_progress != null ? Number(v.status.processing_progress) : null,
    lengthSec: v.length != null ? Math.round(Number(v.length) * 10) / 10 : null,
  };
}

async function waitUntilReady(videoId, { timeoutMs = 120000, intervalMs = 3000 } = {}) {
  const t0 = Date.now();
  for (;;) {
    const st = await videoStatus(videoId);
    if (st.state === 'ready') return st;
    if (st.state === 'error') throw publishError('Meta: a Meta não conseguiu processar o vídeo. Converta para MP4 H.264 e envie de novo.');
    if (Date.now() - t0 + intervalMs > timeoutMs) throw publishError('Meta: o vídeo ainda está sendo processado. Aguarde alguns minutos e tente publicar de novo.', { processing: true });
    await sleep(intervalMs);
  }
}

async function download(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const ab = await res.arrayBuffer();
  if (ab.byteLength > 5 * 1024 * 1024) throw new Error('miniatura grande demais');
  return Buffer.from(ab);
}

/**
 * Miniatura do vídeo como imagem da própria conta (image_hash). A Meta recusa URL do CDN dela
 * em video_data, então baixamos a miniatura que ela gerou e enviamos como imagem da conta.
 */
async function thumbnailHash(act, videoId) {
  const t = await metaRequest('GET', `${videoId}/thumbnails`, { fields: 'uri,is_preferred,width,height' });
  const list = (t.data || []).slice().sort((a, b) => Number(!!b.is_preferred) - Number(!!a.is_preferred));
  let urls = list.map((x) => x.uri).filter(Boolean);
  if (!urls.length) {
    const v = await metaRequest('GET', videoId, { fields: 'picture' });
    if (v.picture) urls = [v.picture];
  }
  let bytes = null;
  for (const u of urls) {
    try { bytes = await download(u); break; } catch (_) { /* tenta a próxima */ }
  }
  if (!bytes) throw publishError('Meta: não consegui pegar a miniatura do vídeo. Tente publicar de novo em alguns minutos.');
  const up = await metaRequest('POST', `${act}/adimages`, { bytes: bytes.toString('base64') });
  const hash = Object.values(up.images || {})[0]?.hash;
  if (!hash) throw publishError('Meta: a Meta não aceitou a miniatura do vídeo.');
  return hash;
}

module.exports = { startUpload, transferChunk, finishUpload, videoStatus, waitUntilReady, thumbnailHash, stateOf };
