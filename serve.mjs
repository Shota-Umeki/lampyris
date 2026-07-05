// serve.mjs — 依存ゼロの静的サーバ。HTTP Range 対応（音声のシーク=スライダーに必須）。
// 使い方: web/ で `node serve.mjs`（ポートは引数で変更可: `node serve.mjs 8080`）
// Python の http.server は Range 非対応のため、音声を途中シークできない。これはその代替。

import { createServer } from 'node:http';
import { stat, open, writeFile, mkdir } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const PORT = Number(process.argv[2]) || 8000;

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js':   'text/javascript; charset=utf-8',
  '.mjs':  'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.css':  'text/css; charset=utf-8',
  '.mp3':  'audio/mpeg',
  '.wav':  'audio/wav',
  '.flac': 'audio/flac',
  '.png':  'image/png',
  '.jpg':  'image/jpeg',
  '.svg':  'image/svg+xml',
};

createServer(async (req, res) => {
  try {
    let urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);

    // 記録の受け口: ブラウザが特徴量ログを POST -> web/rec/<name>.json に保存（私が読んで解析する用）
    if (req.method === 'POST' && urlPath === '/rec') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = Buffer.concat(chunks).toString('utf8');
      let name = (new URL(req.url, 'http://x').searchParams.get('name') || 'rec').replace(/[^\w.\-]/g, '_');
      if (!name.endsWith('.json')) name += '.json';
      await mkdir(join(ROOT, 'rec'), { recursive: true });
      const out = join(ROOT, 'rec', name);
      if (!normalize(out).startsWith(join(ROOT, 'rec'))) { res.writeHead(403).end('Forbidden'); return; }
      await writeFile(out, body);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, saved: `rec/${name}`, bytes: body.length }));
      return;
    }

    if (urlPath === '/') urlPath = '/index.html';
    // ルート外への参照を防ぐ
    const filePath = normalize(join(ROOT, urlPath));
    if (!filePath.startsWith(ROOT)) { res.writeHead(403).end('Forbidden'); return; }

    const info = await stat(filePath);
    if (info.isDirectory()) { res.writeHead(403).end('Forbidden'); return; }

    const type = TYPES[extname(filePath).toLowerCase()] || 'application/octet-stream';
    const total = info.size;
    const range = req.headers.range;

    if (range) {
      // "bytes=START-END" を解釈して 206 Partial Content を返す（シーク対応）
      const m = /bytes=(\d*)-(\d*)/.exec(range);
      let start = m && m[1] ? parseInt(m[1], 10) : 0;
      let end = m && m[2] ? parseInt(m[2], 10) : total - 1;
      if (isNaN(start) || start < 0) start = 0;
      if (isNaN(end) || end >= total) end = total - 1;
      if (start > end) { res.writeHead(416, { 'Content-Range': `bytes */${total}` }).end(); return; }
      const fd = await open(filePath, 'r');
      res.writeHead(206, {
        'Content-Type': type,
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': end - start + 1,
      });
      fd.createReadStream({ start, end }).pipe(res).on('close', () => fd.close());
    } else {
      const fd = await open(filePath, 'r');
      res.writeHead(200, { 'Content-Type': type, 'Content-Length': total, 'Accept-Ranges': 'bytes' });
      fd.createReadStream().pipe(res).on('close', () => fd.close());
    }
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not Found');
  }
}).listen(PORT, () => console.log(`Lampyris dev server: http://localhost:${PORT}/  (Range対応)`));
