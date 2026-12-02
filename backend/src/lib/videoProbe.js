/**
 * Lê MP4 e MOV (caixas ISO BMFF) sem ffmpeg: codec, duração, tamanho do quadro e áudio.
 * O envio de vídeo passa pedaço por pedaço pelo servidor, então o leitor trabalha em
 * fluxo: anda pelas caixas do topo do arquivo e guarda só a caixa "moov" (os metadados).
 *
 *   const sc = createScanner();
 *   sc.push(pedacoEmBuffer); ... (em ordem)
 *   sc.result() -> { valid, info: { codec, durationSec, width, height, hasAudio } | null }
 */

const MAX_MOOV_BYTES = 32 * 1024 * 1024;
const KNOWN_FIRST = new Set(['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip', 'pnot', 'junk']);
const printable = (t) => /^[\x20-\x7e]{4}$/.test(t);

function createScanner({ maxMoov = MAX_MOOV_BYTES } = {}) {
  let pos = 0;
  let nextBox = 0;
  let hdr = Buffer.alloc(0);
  let cur = null;
  let moov = null;
  let broken = false;
  let first = null;
  let brand = '';

  function finishBox() {
    if (cur.type === 'moov' && cur.capture) moov = Buffer.concat(cur.capture);
    if (cur.type === 'ftyp' && cur.capture) brand = Buffer.concat(cur.capture).slice(8, 12).toString('latin1');
    nextBox += cur.size;
    cur = null;
  }

  function push(buf) {
    let off = 0;
    while (off < buf.length && !broken) {
      if (!cur) {
        const large = hdr.length >= 8 && hdr.readUInt32BE(0) === 1;
        const need = hdr.length < 8 ? 8 - hdr.length : (large && hdr.length < 16 ? 16 - hdr.length : 0);
        if (need) {
          const take = Math.min(need, buf.length - off);
          hdr = Buffer.concat([hdr, buf.slice(off, off + take)]);
          off += take;
          continue;
        }
        const size32 = hdr.readUInt32BE(0);
        const type = hdr.toString('latin1', 4, 8);
        const hlen = size32 === 1 ? 16 : 8;
        let size;
        if (size32 === 0) size = Infinity;
        else if (size32 === 1) size = Number(hdr.readBigUInt64BE(8));
        else size = size32;
        if (!printable(type) || size < hlen) { broken = true; break; }
        if (first === null) { first = type; if (!KNOWN_FIRST.has(type)) { broken = true; break; } }
        const keep = (type === 'moov' && size <= maxMoov) || (type === 'ftyp' && size <= 4096);
        cur = { type, size, got: hlen, capture: keep ? [Buffer.from(hdr)] : null };
        hdr = Buffer.alloc(0);
      } else {
        const remain = cur.size === Infinity ? buf.length - off : cur.size - cur.got;
        const take = Math.min(remain, buf.length - off);
        if (cur.capture) cur.capture.push(Buffer.from(buf.slice(off, off + take)));
        cur.got += take;
        off += take;
        if (cur.size !== Infinity && cur.got >= cur.size) finishBox();
      }
    }
    pos += buf.length;
  }

  function result() {
    if (cur && cur.size === Infinity && cur.type === 'moov' && cur.capture) moov = Buffer.concat(cur.capture);
    const valid = !broken && first !== null;
    return { valid, brand, bytes: pos, info: moov ? parseMoov(moov) : null };
  }
  return { push, result };
}

function* boxes(buf, start, end) {
  let i = start;
  while (i + 8 <= end) {
    let size = buf.readUInt32BE(i);
    const type = buf.toString('latin1', i + 4, i + 8);
    let hlen = 8;
    if (size === 1) { if (i + 16 > end) return; size = Number(buf.readBigUInt64BE(i + 8)); hlen = 16; } else if (size === 0) size = end - i;
    if (size < hlen || i + size > end) return;
    yield { type, start: i + hlen, end: i + size };
    i += size;
  }
}
const child = (buf, box, type) => { for (const b of boxes(buf, box.start, box.end)) if (b.type === type) return b; return null; };

const CODECS = {
  avc1: 'h264', avc3: 'h264', hvc1: 'hevc', hev1: 'hevc', dvh1: 'hevc', dvhe: 'hevc',
  av01: 'av1', vp09: 'vp9', mp4v: 'mpeg4', apcn: 'prores', apch: 'prores', ap4h: 'prores',
};

// Interpreta a caixa "moov" inteira (com o cabeçalho de 8 ou 16 bytes).
function parseMoov(moovBuf) {
  const root = { start: 0, end: moovBuf.length };
  const top = [...boxes(moovBuf, 0, moovBuf.length)][0];
  if (!top || top.type !== 'moov') return null;
  void root;
  const info = { codec: null, codecTag: null, durationSec: null, width: null, height: null, hasAudio: false };
  const mvhd = child(moovBuf, top, 'mvhd');
  if (mvhd) {
    const v = moovBuf[mvhd.start];
    const timescale = v === 1 ? moovBuf.readUInt32BE(mvhd.start + 20) : moovBuf.readUInt32BE(mvhd.start + 12);
    const duration = v === 1 ? Number(moovBuf.readBigUInt64BE(mvhd.start + 24)) : moovBuf.readUInt32BE(mvhd.start + 16);
    if (timescale > 0) info.durationSec = Math.round((duration / timescale) * 10) / 10;
  }
  for (const trak of boxes(moovBuf, top.start, top.end)) {
    if (trak.type !== 'trak') continue;
    const mdia = child(moovBuf, trak, 'mdia');
    if (!mdia) continue;
    const hdlr = child(moovBuf, mdia, 'hdlr');
    const handler = hdlr ? moovBuf.toString('latin1', hdlr.start + 8, hdlr.start + 12) : '';
    if (handler === 'soun') { info.hasAudio = true; continue; }
    if (handler !== 'vide' || info.codec) continue;
    const minf = child(moovBuf, mdia, 'minf');
    const stbl = minf && child(moovBuf, minf, 'stbl');
    const stsd = stbl && child(moovBuf, stbl, 'stsd');
    if (stsd && stsd.end - stsd.start >= 16) {
      const tag = moovBuf.toString('latin1', stsd.start + 12, stsd.start + 16);
      info.codecTag = tag;
      info.codec = CODECS[tag] || tag.trim();
    }
    const tkhd = child(moovBuf, trak, 'tkhd');
    if (tkhd) {
      const v = moovBuf[tkhd.start];
      const m = v === 1 ? 52 : 40;
      const wOff = v === 1 ? 88 : 76;
      if (tkhd.end - tkhd.start >= wOff + 8) {
        let w = moovBuf.readUInt32BE(tkhd.start + wOff) / 65536;
        let h = moovBuf.readUInt32BE(tkhd.start + wOff + 4) / 65536;
        const a = moovBuf.readInt32BE(tkhd.start + m) / 65536;
        const b = moovBuf.readInt32BE(tkhd.start + m + 4) / 65536;
        const rot = Math.round((Math.atan2(b, a) * 180) / Math.PI);
        if (Math.abs(rot) === 90) [w, h] = [h, w];
        info.width = Math.round(w);
        info.height = Math.round(h);
      }
    }
  }
  return info;
}

function ratioLabel(width, height) {
  if (!width || !height) return null;
  const r = width / height;
  const near = (x) => Math.abs(r - x) < 0.03;
  if (near(9 / 16)) return '9:16';
  if (near(4 / 5)) return '4:5';
  if (near(1)) return '1:1';
  if (near(16 / 9)) return '16:9';
  return `${width}:${height}`;
}

/**
 * Avisos em português para o gestor (nunca bloqueiam: quem decide é o Jorge).
 * opts.instagramOnly não muda a regra, só o texto de Stories e Reels.
 */
function videoWarnings(info) {
  const out = [];
  if (!info) { out.push('Não consegui ler os dados do vídeo (codec, duração e tamanho). Confira na prévia da Meta.'); return out; }
  if (info.codec === 'hevc') out.push('O vídeo está em HEVC (H.265), o formato padrão do iPhone. A Meta costuma aceitar e converter, mas se der erro ou ficar sem qualidade, converta para MP4 H.264.');
  else if (info.codec && !['h264', 'hevc'].includes(info.codec)) out.push(`O vídeo usa o codec ${info.codec}. O mais seguro é MP4 com H.264.`);
  if (info.durationSec != null) {
    if (info.durationSec > 90) out.push(`Vídeo longo demais para anúncio (${Math.round(info.durationSec)} s). Para Reels e Stories o ideal é até 30 s, e acima de 60 s a Meta pode cortar ou dividir. Considere um corte mais curto.`);
    else if (info.durationSec > 60) out.push(`Vídeo longo (${Math.round(info.durationSec)} s). Para Reels e Stories o ideal é até 30 s, e acima de 60 s a Meta pode cortar ou dividir.`);
    else if (info.durationSec < 1) out.push('O vídeo tem menos de 1 segundo. A Meta pode recusar.');
  }
  if (info.width && info.height) {
    const ratio = ratioLabel(info.width, info.height);
    if (Math.min(info.width, info.height) < 720) out.push(`Resolução baixa (${info.width}x${info.height}). O recomendado é 1080x1920 para Reels e Stories; abaixo de 720 de largura costuma ficar borrado.`);
    else if (Math.min(info.width, info.height) < 1080) out.push(`Resolução ${info.width}x${info.height}. Funciona, mas a Meta recomenda 1080x1920 para Reels e Stories.`);
    if (!['9:16', '4:5', '1:1'].includes(ratio)) out.push(`Proporção ${ratio}. Para Instagram o ideal é 9:16 (Stories e Reels), 4:5 ou 1:1 (Feed).`);
  }
  return out;
}

module.exports = { createScanner, parseMoov, videoWarnings, ratioLabel, MAX_MOOV_BYTES };
