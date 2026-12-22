const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const config = require('../config');

/**
 * Cache em disco de áudio e foto de perfil do CRM.
 * Fica fora da pasta do deploy (a Hostinger troca hbuilds/current).
 * Teto de tamanho, de arquivos e de idade: o disco não cresce sem limite.
 */

const LIMITS = {
  maxAudioBytes: 8 * 1024 * 1024,
  maxAvatarBytes: 512 * 1024,
  maxFiles: 800,
  maxTotalBytes: 220 * 1024 * 1024,
  audioTtlMs: 14 * 24 * 60 * 60 * 1000,
  avatarTtlMs: 24 * 60 * 60 * 1000,
  avatarMissTtlMs: 6 * 60 * 60 * 1000,
};

let baseOverride = null;

function mediaBase() {
  if (baseOverride) return baseOverride;
  if (config.whatsapp && config.whatsapp.mediaDir) return config.whatsapp.mediaDir;
  const qr = (config.whatsapp && config.whatsapp.qrDir) || path.join(os.homedir(), 'sid-data', 'whatsapp-qr');
  return path.join(path.dirname(qr), 'crm-media');
}

function safePart(v, label) {
  const s = String(v || '');
  if (!/^[A-Za-z0-9_-]{1,191}$/.test(s)) {
    const err = new Error(`${label} inválido.`);
    err.status = 400;
    throw err;
  }
  return s;
}

function clientDir(clientId) {
  return path.join(mediaBase(), `c_${safePart(clientId, 'Cliente')}`);
}

function audioPath(clientId, messageId) {
  return path.join(clientDir(clientId), 'audio', `${safePart(messageId, 'Mensagem')}.bin`);
}

function audioMetaPath(clientId, messageId) {
  return path.join(clientDir(clientId), 'audio', `${safePart(messageId, 'Mensagem')}.json`);
}

function avatarPath(clientId, contactId) {
  return path.join(clientDir(clientId), 'avatars', `${safePart(contactId, 'Contato')}.bin`);
}

function avatarMetaPath(clientId, contactId) {
  return path.join(clientDir(clientId), 'avatars', `${safePart(contactId, 'Contato')}.json`);
}

function ensureDir(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function writeJson(file, data) {
  ensureDir(file);
  fs.writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
}

function ageMs(file) {
  try { return Date.now() - fs.statSync(file).mtimeMs; } catch { return Infinity; }
}

function walkFiles(dir, out) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkFiles(p, out);
    else if (e.isFile() && !e.name.endsWith('.json')) {
      try {
        const st = fs.statSync(p);
        out.push({ path: p, size: st.size, mtime: st.mtimeMs });
      } catch { /* arquivo sumiu */ }
    }
  }
}

function prune() {
  const files = [];
  walkFiles(mediaBase(), files);
  const now = Date.now();
  for (const f of files) {
    const ttl = f.path.includes(`${path.sep}avatars${path.sep}`) ? LIMITS.avatarTtlMs : LIMITS.audioTtlMs;
    if (now - f.mtime > ttl) {
      try { fs.unlinkSync(f.path); } catch { /* já foi */ }
      try { fs.unlinkSync(f.path.replace(/\.bin$/, '.json')); } catch { /* sem meta */ }
    }
  }
  const kept = [];
  walkFiles(mediaBase(), kept);
  kept.sort((a, b) => a.mtime - b.mtime);
  let total = kept.reduce((s, f) => s + f.size, 0);
  while (kept.length && (kept.length > LIMITS.maxFiles || total > LIMITS.maxTotalBytes)) {
    const f = kept.shift();
    total -= f.size;
    try { fs.unlinkSync(f.path); } catch { /* já foi */ }
    try { fs.unlinkSync(f.path.replace(/\.bin$/, '.json')); } catch { /* sem meta */ }
  }
}

function saveAudio(clientId, messageId, buffer, mime) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) return null;
  if (buffer.length > LIMITS.maxAudioBytes) return null;
  const file = audioPath(clientId, messageId);
  ensureDir(file);
  fs.writeFileSync(file, buffer, { mode: 0o600 });
  writeJson(audioMetaPath(clientId, messageId), { mime: mime || 'audio/ogg', bytes: buffer.length, at: Date.now() });
  prune();
  return { mime: mime || 'audio/ogg', bytes: buffer.length };
}

function readAudio(clientId, messageId) {
  const file = audioPath(clientId, messageId);
  try {
    if (ageMs(file) > LIMITS.audioTtlMs) return null;
    const body = fs.readFileSync(file);
    const meta = readJson(audioMetaPath(clientId, messageId)) || {};
    return { body, mime: meta.mime || 'audio/ogg' };
  } catch {
    return null;
  }
}

function saveAvatar(clientId, contactId, buffer, mime) {
  const metaFile = avatarMetaPath(clientId, contactId);
  if (!buffer) {
    writeJson(metaFile, { miss: true, at: Date.now() });
    return null;
  }
  if (!Buffer.isBuffer(buffer) || !buffer.length || buffer.length > LIMITS.maxAvatarBytes) {
    writeJson(metaFile, { miss: true, at: Date.now() });
    return null;
  }
  const file = avatarPath(clientId, contactId);
  ensureDir(file);
  fs.writeFileSync(file, buffer, { mode: 0o600 });
  writeJson(metaFile, { miss: false, mime: mime || 'image/jpeg', bytes: buffer.length, at: Date.now() });
  prune();
  return { mime: mime || 'image/jpeg', bytes: buffer.length };
}

function readAvatar(clientId, contactId) {
  const meta = readJson(avatarMetaPath(clientId, contactId));
  if (!meta) return { status: 'unknown' };
  const age = Date.now() - (meta.at || 0);
  if (meta.miss) {
    if (age > LIMITS.avatarMissTtlMs) return { status: 'unknown' };
    return { status: 'miss' };
  }
  if (age > LIMITS.avatarTtlMs) return { status: 'unknown' };
  try {
    const body = fs.readFileSync(avatarPath(clientId, contactId));
    return { status: 'hit', body, mime: meta.mime || 'image/jpeg' };
  } catch {
    return { status: 'unknown' };
  }
}

function sniffMime(buf, fallback) {
  if (!buf || buf.length < 12) return fallback || 'application/octet-stream';
  if (buf[0] === 0xFF && buf[1] === 0xD8) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50) return 'image/png';
  if (buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP') return 'image/webp';
  if (buf.slice(0, 4).toString() === 'OggS') return 'audio/ogg';
  if (buf.slice(0, 4).toString() === 'fLaC') return 'audio/flac';
  if (buf[0] === 0x1A && buf[1] === 0x45) return 'audio/webm';
  if (buf.slice(4, 8).toString() === 'ftyp') return 'audio/mp4';
  return fallback || 'application/octet-stream';
}

function isOggOpus(buf, mime) {
  const m = String(mime || '').toLowerCase();
  if (buf && buf.slice(0, 4).toString() === 'OggS') return true;
  return m.includes('ogg') && m.includes('opus');
}

function ffmpegToOgg(buffer) {
  return new Promise((resolve) => {
    const ff = spawn('ffmpeg', [
      '-hide_banner', '-loglevel', 'error',
      '-i', 'pipe:0', '-vn', '-ac', '1', '-ar', '16000',
      '-c:a', 'libopus', '-b:a', '32k', '-f', 'ogg', 'pipe:1',
    ], { stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks = [];
    let size = 0;
    const timer = setTimeout(() => { try { ff.kill('SIGKILL'); } catch { /* já saiu */ } }, 12000);
    ff.stdout.on('data', (c) => {
      size += c.length;
      if (size <= LIMITS.maxAudioBytes) chunks.push(c);
    });
    ff.on('error', () => { clearTimeout(timer); resolve(null); });
    ff.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0 || !chunks.length || size > LIMITS.maxAudioBytes) return resolve(null);
      resolve(Buffer.concat(chunks));
    });
    ff.stdin.on('error', () => {});
    ff.stdin.end(buffer);
  });
}

async function toVoiceNote(buffer, mime) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) return null;
  if (buffer.length > LIMITS.maxAudioBytes) return null;
  if (isOggOpus(buffer, mime)) {
    return { buffer, mime: 'audio/ogg; codecs=opus', ptt: true };
  }
  const converted = await ffmpegToOgg(buffer);
  if (converted && converted.length) {
    return { buffer: converted, mime: 'audio/ogg; codecs=opus', ptt: true };
  }
  const sniffed = sniffMime(buffer, mime || 'audio/webm');
  return { buffer, mime: sniffed, ptt: sniffed.includes('ogg') };
}

function publicAudio(media) {
  if (!media || media.kind !== 'audio') return null;
  return {
    kind: 'audio',
    ptt: !!media.ptt,
    seconds: Number(media.seconds) > 0 ? Number(media.seconds) : 0,
    mime: media.mime || null,
    available: media.available !== false,
  };
}

module.exports = {
  LIMITS,
  mediaBase,
  saveAudio, readAudio,
  saveAvatar, readAvatar,
  sniffMime, toVoiceNote, publicAudio, prune,
  _setBase(dir) { baseOverride = dir; },
  _limits() { return { ...LIMITS }; },
  _setLimits(patch) {
    const before = { ...LIMITS };
    if (patch) Object.assign(LIMITS, patch);
    return before;
  },
};
