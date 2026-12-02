// node --test test/
// Rotas de vídeo e de busca de cidade de Campanhas, com banco de mentira (modo de teste).
process.env.USE_MOCK_DATA = 'true';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const express = require('express');

// Banco de mentira: troca os módulos de dados antes de carregar a rota.
const videosDb = new Map();
const accountsStore = require('../src/data/accountsStore');
accountsStore.getAll = async () => [
  { id: 'lf-apple', name: 'LF Apple', meta: { adAccountId: 'act_2041766169854797', pageId: '1', igBusinessId: '2' } },
  { id: 'sem-conta', name: 'Sem conta', meta: {} },
];
const store = require('../src/data/campaignsStore');
store.addVideo = async (clientId, v) => { videosDb.set(`${clientId}:${v.id}`, { ...v, clientId }); return v; };
store.getVideo = async (clientId, id) => videosDb.get(`${clientId}:${id}`) || null;
store.listVideos = async (clientId) => [...videosDb.values()].filter((v) => v.clientId === clientId);
store.saveVideo = async (clientId, v) => { videosDb.set(`${clientId}:${v.id}`, v); return v; };
const router = require('../src/routes/campaigns');

async function withServer(fn) {
  const app = express();
  app.use(express.json({ limit: '100kb' }));
  app.use('/api/campaigns/:clientId', (req, res, next) => { req.user = { username: 'jorge', role: 'admin' }; next(); }, router);
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api/campaigns`;
  try { await fn(base); } finally { server.close(); }
}
const post = (url, body, headers = {}) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body) });

test('envio de vídeo pelas rotas: abre, manda pedaços binários, fecha, consulta e lista', async () => {
  const buf = fs.readFileSync(path.join(__dirname, 'fixtures', 'hevc-moov-inicio.mov'));
  await withServer(async (base) => {
    const c = `${base}/lf-apple`;
    const start = await post(`${c}/video-uploads`, { name: 'IMG_2937.MOV', size: buf.length, mime: 'video/quicktime' });
    assert.strictEqual(start.status, 201);
    const { uploadId, chunkSize } = await start.json();
    assert.strictEqual(chunkSize, 4 * 1024 * 1024);
    const bad = await post(`${c}/video-uploads/${uploadId}/chunk?offset=3`, buf.slice(0, 100), { 'Content-Type': 'application/octet-stream' });
    assert.strictEqual(bad.status, 409);
    assert.match((await bad.json()).error, /fora de ordem/);
    let off = 0;
    while (off < buf.length) {
      const end = Math.min(off + 4000, buf.length);
      const r = await post(`${c}/video-uploads/${uploadId}/chunk?offset=${off}`, buf.slice(off, end), { 'Content-Type': 'application/octet-stream' });
      assert.strictEqual(r.status, 200);
      off = end;
    }
    const fin = await post(`${c}/video-uploads/${uploadId}/finish`, {});
    assert.strictEqual(fin.status, 201);
    const video = await fin.json();
    assert.strictEqual(video.codec, 'hevc');
    assert.strictEqual(video.status, 'ready');
    assert.ok(video.warnings.some((w) => w.includes('HEVC')));
    assert.strictEqual(JSON.stringify(video).includes('metaVideoId'), false, 'o ID da Meta não vai para a tela');
    const one = await (await fetch(`${c}/videos/${video.id}`)).json();
    assert.strictEqual(one.name, 'IMG_2937.MOV');
    const list = await (await fetch(`${c}/videos`)).json();
    assert.strictEqual(list.videos.length, 1);
    // outro cliente não enxerga o vídeo
    assert.strictEqual((await fetch(`${base}/sem-conta/videos/${video.id}`)).status, 404);
    assert.strictEqual((await fetch(`${c}/videos/nao-existe`)).status, 404);
  });
});

test('rotas de vídeo: erros em português para formato, cliente sem conta e sessão perdida', async () => {
  await withServer(async (base) => {
    const bad = await post(`${base}/lf-apple/video-uploads`, { name: 'filme.avi', size: 100, mime: 'video/avi' });
    assert.strictEqual(bad.status, 400);
    assert.match((await bad.json()).error, /MP4 ou MOV/);
    const nope = await post(`${base}/sem-conta/video-uploads`, { name: 'a.mp4', size: 100, mime: 'video/mp4' });
    assert.strictEqual(nope.status, 422);
    assert.match((await nope.json()).error, /conta de anúncios/);
    const lost = await post(`${base}/lf-apple/video-uploads/inexistente/finish`, {});
    assert.strictEqual(lost.status, 404);
    assert.match((await lost.json()).error, /expirou/);
    const big = await post(`${base}/lf-apple/video-uploads`, { name: 'a.mp4', size: 600 * 1024 * 1024, mime: 'video/mp4' });
    assert.strictEqual(big.status, 413);
  });
});

test('busca de cidades: exige 2 letras e em modo de teste explica que precisa da Meta', async () => {
  await withServer(async (base) => {
    assert.strictEqual((await fetch(`${base}/lf-apple/locations?q=a`)).status, 400);
    const r = await (await fetch(`${base}/lf-apple/locations?q=Santo%20Andr%C3%A9&region=SP`)).json();
    assert.deepStrictEqual(r.options, []);
    assert.match(r.note, /Modo de teste/);
  });
});
